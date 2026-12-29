import { createMockFetch } from "../../helpers/fixtures";

jest.mock("../../../src/_core/metering/api-client", () => ({
  sendToRevenium: jest.fn().mockResolvedValue(undefined),
}));

const originalFetch = global.fetch;
const CHAT_URL = "http://localhost:4000/v1/chat/completions";
const ENV = {
  REVENIUM_METERING_API_KEY: "hak_test_key",
  REVENIUM_METERING_BASE_URL: "https://api.revenium.ai",
  LITELLM_PROXY_URL: "http://localhost:4000",
  AWS_REGION: "us-east-1",
};
const GPT = "openai/gpt-6.1-sol";
const PRICE_PER_MILLION = { input: 2.0, write: 2.5, read: 0.1 };

type Usage = Record<string, unknown>;
type Payload = Record<string, unknown>;

let envSnapshot: NodeJS.ProcessEnv;
let sendToRevenium: jest.Mock;
let reset: typeof import("../../../src/litellm/index").reset;
let resetConfig: typeof import("../../../src/_core/config/manager").resetConfig;
let warnings: string[];

const usageOf = (details: Usage, extra: Usage = {}): Usage => ({
  prompt_tokens: 2000,
  completion_tokens: 10,
  total_tokens: 2010,
  prompt_tokens_details: details,
  ...extra,
});

const written = usageOf({
  cached_tokens: 0,
  cache_write_tokens: 1500,
  cache_creation_tokens: 1500,
});

function sse(events: object[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
}

const CHOICE = { index: 0, finish_reason: "stop" };

const deploymentHeaders = (served?: string): Record<string, string> =>
  served ? { "x-litellm-model-name": served } : {};

function plainProxy(model: string, usage: Usage, served?: string): jest.Mock {
  const choices = [{ ...CHOICE, message: { content: "hi" } }];
  const jsonBody = { id: "c", model, choices, usage };
  return createMockFetch({ jsonBody, headers: deploymentHeaders(served) });
}

function streamingProxy(
  model: string,
  usages: Usage[],
  breaks: boolean,
  served?: string,
): jest.Mock {
  const events = [
    { id: "c", model, choices: [{ index: 0, delta: { content: "hi" } }] },
    { id: "c", model, choices: [{ ...CHOICE, delta: {} }] },
    ...usages.map((usage) => ({ id: "c", model, choices: [], usage })),
  ];
  return jest.fn(() => {
    let delivered = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!delivered) {
          delivered = true;
          controller.enqueue(new TextEncoder().encode(sse(events)));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (breaks) controller.error(new Error("connection reset"));
        else controller.close();
      },
    });
    const headers = deploymentHeaders(served);
    return Promise.resolve(new Response(body, { status: 200, headers }));
  });
}

async function record(
  stream: boolean,
  usages: Usage[],
  model = GPT,
  {
    replyModel = model,
    breaks = false,
    servedDeployment,
  }: { replyModel?: string; breaks?: boolean; servedDeployment?: string } = {},
): Promise<Payload> {
  global.fetch = (stream
    ? streamingProxy(replyModel, usages, breaks, servedDeployment)
    : plainProxy(replyModel, usages[0], servedDeployment)) as unknown as typeof fetch;
  const litellm = await import("../../../src/litellm/index");
  expect(litellm.initialize()).toBe(true);
  const response = await fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "hi" }] }),
  });
  await response.text().catch(() => undefined);
  for (let i = 0; i < 50 && sendToRevenium.mock.calls.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(sendToRevenium).toHaveBeenCalledTimes(1);
  return JSON.parse(JSON.stringify(sendToRevenium.mock.calls[0][0]));
}

function inputSideCost(payload: Payload): number {
  const read = Number(payload.cacheReadTokenCount ?? 0);
  const write = Number(payload.cacheCreationTokenCount ?? 0);
  const { input, write: writePrice, read: readPrice } = PRICE_PER_MILLION;
  const ordinary = Number(payload.inputTokenCount) - read;
  return (ordinary * input + write * writePrice + read * readPrice) / 1_000_000;
}

function expectWriteTakenOut(payload: Payload): void {
  expect(payload.inputTokenCount).toBe(500);
  expect(payload.cacheCreationTokenCount).toBe(1500);
  expect(payload.totalTokenCount).toBe(2010);
}

beforeEach(async () => {
  jest.resetModules();
  envSnapshot = { ...process.env };
  Object.assign(process.env, ENV);
  const manager = await import("../../../src/_core/config/manager");
  const loader = await import("../../../src/_core/config/loader");
  const apiClient = await import("../../../src/_core/metering/api-client");
  reset = (await import("../../../src/litellm/index")).reset;
  resetConfig = manager.resetConfig;
  sendToRevenium = jest.mocked(apiClient.sendToRevenium) as unknown as jest.Mock;
  warnings = [];
  manager.setLogger({
    debug: () => undefined,
    info: () => undefined,
    warn: (message: string) => void warnings.push(message),
    error: () => undefined,
  });
  loader.resetEnvFilesLoaded();
  reset();
  sendToRevenium.mockClear();
});

afterEach(() => {
  reset();
  resetConfig();
  global.fetch = originalFetch;
  process.env = envSnapshot;
  jest.restoreAllMocks();
});

describe.each([
  ["plain", false],
  ["streamed", true],
])("OpenAI cache writes on a %s LiteLLM call", (_label, stream) => {
  it.each([
    ["1,500 written", written, GPT, 500, 1500, 0, 0.00475],
    ["1,500 written on Azure", written, "azure/my-deployment", 500, 1500, 0, 0.00475],
    [
      "1,500 written, LiteLLM before its mirror field",
      usageOf({ cache_write_tokens: 1500 }),
      GPT,
      500,
      1500,
      undefined,
      0.00475,
    ],
    [
      "1,500 written, top-level field only",
      usageOf({}, { cache_creation_input_tokens: 1500 }),
      GPT,
      500,
      1500,
      undefined,
      0.00475,
    ],
    [
      "1,500 written, both fields",
      usageOf({ cache_write_tokens: 1500 }, { cache_creation_input_tokens: 1500 }),
      GPT,
      500,
      1500,
      undefined,
      0.00475,
    ],
    [
      "1,500 read",
      usageOf({ cached_tokens: 1500, cache_write_tokens: 0 }),
      GPT,
      2000,
      undefined,
      1500,
      0.00115,
    ],
    [
      "1,000 read and 500 written",
      usageOf({ cached_tokens: 1000, cache_write_tokens: 500 }),
      GPT,
      1500,
      500,
      1000,
      0.00235,
    ],
    [
      "no cache",
      usageOf({ cached_tokens: 0, cache_write_tokens: 0 }),
      GPT,
      2000,
      undefined,
      0,
      0.004,
    ],
    [
      "1,500 written under a proxy alias",
      written,
      "team-fast",
      500,
      1500,
      0,
      0.00475,
      "openai/gpt-6.1-sol",
    ],
  ])("%s", async (_name, usage, model, input, write, read, cost, servedDeployment = "") => {
    const payload = await record(stream, [usage], model, { servedDeployment });

    expect(payload.inputTokenCount).toBe(input);
    expect(payload.cacheCreationTokenCount).toBe(write);
    expect(payload.cacheReadTokenCount).toBe(read);
    expect(payload.outputTokenCount).toBe(10);
    expect(payload.totalTokenCount).toBe(2010);
    expect(inputSideCost(payload)).toBeCloseTo(cost, 8);
    expect(warnings).toEqual([]);
  });

  it.each([
    ["gpt-6.1-sol", written],
    ["openrouter/openai/gpt-5.6", written],
    ["azure_ai/gpt-5.6", written],
    ["github_copilot/gpt-5.6", { ...written, cache_creation_input_tokens: 1500 }],
    ["bedrock_mantle/openai.gpt-5.6-sol", written],
    ["us.openai.gpt-5.6-sol", written],
    ["perplexity/openai/gpt-5.2", written],
    ["databricks/databricks-gpt-5-6-sol", written],
  ])("takes the write out for %s", async (model, usage) => {
    expectWriteTakenOut(await record(stream, [usage], model));
  });

  it("changes nothing for a Claude request that a GPT model answers", async () => {
    const usage = {
      prompt_tokens: 5120,
      completion_tokens: 10,
      total_tokens: 5130,
      prompt_tokens_details: { cache_write_tokens: 4096 },
    };
    const payload = await record(stream, [usage], "openai/claude-sonnet-4-5", {
      replyModel: "gpt-6.1-sol",
    });

    expect(payload.inputTokenCount).toBe(5120);
    expect(payload).not.toHaveProperty("cacheCreationTokenCount");
  });

  it("leaves the input as reported and warns when the write is larger than the prompt", async () => {
    const payload = await record(stream, [usageOf({ cache_write_tokens: 2500 })]);

    expect(payload.inputTokenCount).toBe(2000);
    expect(payload.cacheCreationTokenCount).toBe(2500);
    expect(warnings).toEqual([
      "OpenAI cache-write tokens exceed input tokens, metering input unchanged",
    ]);
  });

  it.each([[null], [-100], ["1500"]])(
    "sends no write for a reported write of %p",
    async (write) => {
      const payload = await record(stream, [usageOf({ cache_write_tokens: write })]);

      expect(payload.inputTokenCount).toBe(2000);
      expect(payload).not.toHaveProperty("cacheCreationTokenCount");
    },
  );

  it.each([
    ["openai/claude-sonnet-4-5", undefined],
    ["azure_ai/claude-opus-4-6", undefined],
    ["openrouter/anthropic/claude-sonnet-4.5", undefined],
    ["gpt-alias", "claude-sonnet-4-5"],
  ])("takes the read and the write out of %s", async (model, replyModel) => {
    const usage = {
      prompt_tokens: 5120,
      completion_tokens: 10,
      total_tokens: 5130,
      cache_read_input_tokens: 768,
      cache_creation_input_tokens: 4096,
      prompt_tokens_details: { cached_tokens: 768, cache_write_tokens: 4096 },
    };
    const payload = await record(stream, [usage], model, { replyModel });

    expect(payload.inputTokenCount).toBe(256);
    expect(payload.cacheReadTokenCount).toBe(768);
    expect(payload.cacheCreationTokenCount).toBe(4096);
    expect(payload.totalTokenCount).toBe(266);
  });

  it.each([
    ["gemini/gemini-2.5-flash"],
    ["vertex_ai/gemini-2.5-pro"],
    ["xai/grok-4"],
    ["groq/openai/gpt-oss-120b"],
    ["together_ai/openai/gpt-oss-120b"],
    ["mistral/mistral-large-latest"],
    ["deepseek/deepseek-chat"],
    ["bedrock/amazon.nova-pro-v1:0"],
    ["bedrock/us.openai.gpt-5.6-sol"],
  ])("changes nothing for %s, even when the reply names a GPT model", async (model) => {
    const payload = await record(stream, [written], model, { replyModel: "openai/gpt-oss-120b" });

    expect(payload.inputTokenCount).toBe(2000);
    expect(payload).not.toHaveProperty("cacheCreationTokenCount");
  });

  it.each([
    ["team-fast", "azure/team-dep"],
    ["team-fast", "gpt-6.1-sol"],
    ["team-fast", "o3"],
    ["team-fast", "openai/responses/gpt-6.1-sol"],
    ["o3", "o3"],
    ["o3", "openai/o3"],
    ["o4-mini", "o4-mini"],
    ["o4-mini", "openai/o4-mini"],
    ["daybreak-blue-latest", "daybreak-blue-latest"],
    ["daybreak-blue-latest", "openai/daybreak-blue-latest"],
    ["team-fast", "gpt-daybreak-blue-latest"],
    ["team-fast", "openrouter/openai/gpt-6.1-sol"],
    ["team-fast", "azure_ai/gpt-5.6"],
  ])("takes the write out for %s served by %s", async (model, servedDeployment) => {
    expectWriteTakenOut(await record(stream, [written], model, { servedDeployment }));
  });

  it("takes the write out for an alias when the top-level write is zero", async () => {
    const usage = { ...written, cache_creation_input_tokens: 0 };

    expectWriteTakenOut(await record(stream, [usage], "team-fast", { servedDeployment: GPT }));
  });

  it.each([
    ["team-fast", "anthropic/claude-sonnet-5"],
    ["team-fast", "openrouter/anthropic/claude-sonnet-4.5"],
    ["team-fast", "openai/claude-sonnet-4-5"],
    ["team-fast", "bedrock/us.openai.gpt-5.6-sol"],
    ["team-fast", "gemini/gemini-2.5-flash"],
    ["team-fast", "hosted_vllm/my-llama"],
    ["team-fast", "hosted_vllm/gpt-oss-120b"],
    ["team-fast", "hosted_vllm/llama-adapter"],
    ["team-fast", "azure_ai/grok-4"],
    ["team-fast", "xai/grok-4"],
    ["team-fast", "dashscope/qwen4-max"],
    ["team-fast", "moonshot/kimi-k3"],
    ["team-fast", "kimi-k3"],
    ["team-fast", "qwen4-max"],
    ["team-fast", undefined],
    ["acme/team-fast", GPT],
    ["team-gemini", GPT],
  ])("changes nothing for %s served by %s", async (model, servedDeployment) => {
    const payload = await record(stream, [written], model, { servedDeployment });

    expect(countsOf(payload)).toEqual({
      inputTokenCount: 2000,
      outputTokenCount: 10,
      cacheReadTokenCount: 0,
      totalTokenCount: 2010,
    });
  });

  it("changes nothing for an alias when the usage has Claude's shape", async () => {
    const usage = {
      prompt_tokens: 5120,
      completion_tokens: 10,
      total_tokens: 5130,
      cache_read_input_tokens: 768,
      cache_creation_input_tokens: 4096,
      prompt_tokens_details: {
        cached_tokens: 768,
        cache_write_tokens: 4096,
        cache_creation_token_details: {
          ephemeral_5m_input_tokens: 4000,
          ephemeral_1h_input_tokens: 96,
        },
      },
    };
    const payload = await record(stream, [usage], "team-fast", { servedDeployment: GPT });

    expect(countsOf(payload)).toEqual({
      inputTokenCount: 5120,
      outputTokenCount: 10,
      cacheCreationTokenCount: 4096,
      cacheCreation5mTokenCount: 4000,
      cacheCreation1hTokenCount: 96,
      cacheReadTokenCount: 768,
      totalTokenCount: 5130,
    });
  });

  it("sends the 12-hour share for an alias and keeps its names", async () => {
    const payload = await record(stream, [split(1000)], "team-fast", { servedDeployment: GPT });

    expect(countsOf(payload)).toEqual({
      ...COUNTS_1500_WRITTEN,
      cacheCreation12hTokenCount: 1000,
    });
    expect(payload).toMatchObject({
      model: "team-fast",
      provider: "Unknown",
      modelSource: "LITELLM",
    });
  });
});

describe("OpenAI cache writes across the usage chunks of a stream", () => {
  const noDetails = { prompt_tokens: 2000, completion_tokens: 10, total_tokens: 2010 };
  const zeroed = usageOf({ cached_tokens: 0, cache_write_tokens: 0 });
  const writeBeforePrompt = { ...written, prompt_tokens: 0, total_tokens: 0 };

  it.each([
    ["the same usage twice", [written, written]],
    ["the write on a chunk without the prompt", [writeBeforePrompt, noDetails]],
    ["a later chunk that omits the write", [written, noDetails]],
    ["a later chunk that zeroes the write", [written, zeroed]],
    ["the write on the last chunk only", [zeroed, written]],
  ])("takes the write out once: %s", async (_name, usages) => {
    expectWriteTakenOut(await record(true, usages));
  });

  it("takes the write out once when the stream breaks after the usage", async () => {
    const payload = await record(true, [written], GPT, { breaks: true });

    expect(payload.stopReason).toBe("ERROR");
    expectWriteTakenOut(payload);
  });

  it.each([
    ["a later chunk that omits the write", [written, noDetails], false],
    ["a later chunk that zeroes the write", [written, zeroed], false],
    ["a stream that breaks after the usage", [written], true],
  ])("takes the write out once under an alias: %s", async (_name, usages, breaks) => {
    const payload = await record(true, usages, "team-fast", { breaks, servedDeployment: GPT });

    expectWriteTakenOut(payload);
  });

  const claudeShaped = usageOf({}, { cache_creation_input_tokens: 1500 });

  it.each([
    ["OpenAI's shape, then Claude's", [written, claudeShaped]],
    ["Claude's shape, then OpenAI's", [claudeShaped, written]],
  ])("keeps the prompt whole under an alias: %s", async (_name, usages) => {
    const payload = await record(true, usages, "team-fast", { servedDeployment: GPT });

    expect(payload.inputTokenCount).toBe(2000);
  });
});

function countsOf(payload: Payload): Payload {
  return Object.fromEntries(Object.entries(payload).filter(([key]) => key.endsWith("TokenCount")));
}

const COUNTS_1500_WRITTEN = {
  inputTokenCount: 500,
  outputTokenCount: 10,
  cacheCreationTokenCount: 1500,
  cacheReadTokenCount: 0,
  totalTokenCount: 2010,
};

const split = (share: unknown): Usage =>
  usageOf({
    cached_tokens: 0,
    cache_write_tokens: 1500,
    cache_creation_tokens: 1500,
    cache_creation_token_details: { ephemeral_12h_input_tokens: share },
  });

describe.each([
  ["plain", false],
  ["streamed", true],
])("12-hour cache writes on a %s LiteLLM call", (_label, stream) => {
  it.each([[1000], [0], [1500]])("reports a 12-hour share of %p", async (share) => {
    const payload = await record(stream, [split(share)]);

    expect(countsOf(payload)).toEqual({
      ...COUNTS_1500_WRITTEN,
      cacheCreation12hTokenCount: share,
    });
  });

  it.each([[1600], [-1], [1000.5], ["1000"], [null]])(
    "leaves out a 12-hour share of %p",
    async (share) => {
      const payload = await record(stream, [split(share)]);

      expect(countsOf(payload)).toEqual(COUNTS_1500_WRITTEN);
    },
  );

  it("sends no 12-hour count without a TTL split", async () => {
    const payload = await record(stream, [written]);

    expect(countsOf(payload)).toEqual(COUNTS_1500_WRITTEN);
  });

  it("sends no 12-hour count when nothing was written", async () => {
    const usage = usageOf({
      cached_tokens: 0,
      cache_write_tokens: 0,
      cache_creation_token_details: { ephemeral_12h_input_tokens: 0 },
    });
    const payload = await record(stream, [usage]);

    expect(countsOf(payload)).toEqual({
      inputTokenCount: 2000,
      outputTokenCount: 10,
      cacheReadTokenCount: 0,
      totalTokenCount: 2010,
    });
  });

  it("keeps the Claude 5-minute and 1-hour split and adds no 12-hour count", async () => {
    const usage = {
      prompt_tokens: 5120,
      completion_tokens: 10,
      total_tokens: 5130,
      cache_read_input_tokens: 768,
      cache_creation_input_tokens: 4096,
      prompt_tokens_details: {
        cached_tokens: 768,
        cache_write_tokens: 4096,
        cache_creation_token_details: {
          ephemeral_5m_input_tokens: 4000,
          ephemeral_1h_input_tokens: 96,
          ephemeral_12h_input_tokens: 50,
        },
      },
    };
    const payload = await record(stream, [usage], "openai/claude-sonnet-4-5");

    expect(countsOf(payload)).toEqual({
      inputTokenCount: 256,
      outputTokenCount: 10,
      cacheCreationTokenCount: 4096,
      cacheCreation5mTokenCount: 4000,
      cacheCreation1hTokenCount: 96,
      cacheReadTokenCount: 768,
      totalTokenCount: 266,
    });
  });
});

describe("12-hour cache writes across the usage chunks of a stream", () => {
  const noDetails = { prompt_tokens: 2000, completion_tokens: 10, total_tokens: 2010 };

  it.each([
    ["the same usage twice", [split(1000), split(1000)]],
    ["a later chunk without the usage details", [split(1000), noDetails]],
    ["a later chunk without the split", [split(1000), written]],
    ["a later chunk that zeroes the split", [split(1000), split(0)]],
    ["the split on the last chunk only", [written, split(1000)]],
    ["a later chunk with a different count", [split(400), split(1000)]],
  ])("keeps the share: %s", async (_name, usages) => {
    const payload = await record(true, usages);

    expect(countsOf(payload)).toEqual({
      ...COUNTS_1500_WRITTEN,
      cacheCreation12hTokenCount: 1000,
    });
  });
});
