import type { Logger } from "../../../src/_core/types/index";

jest.mock("../../../src/_core/metering/api-client", () => ({
  sendToRevenium: jest.fn().mockResolvedValue(undefined),
}));

const originalFetch = global.fetch;

const PROXY_URL = "http://localhost:4000";
const CHAT_URL = `${PROXY_URL}/v1/chat/completions`;
const MODEL = "gpt-4.1-nano";

const ENV = {
  REVENIUM_METERING_API_KEY: "hak_test_key",
  REVENIUM_METERING_BASE_URL: "https://api.revenium.ai",
  LITELLM_PROXY_URL: PROXY_URL,
  AWS_REGION: "us-east-1",
};

const USAGE = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 };

const CONTENT_EVENTS = [
  { id: "chatcmpl-usage", model: MODEL, choices: [{ index: 0, delta: { content: "hi" } }] },
  { id: "chatcmpl-usage", model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
];

const USAGE_EVENT = { id: "chatcmpl-usage", model: MODEL, choices: [], usage: USAGE };

let envSnapshot: NodeJS.ProcessEnv;
let sendToRevenium: jest.Mock;
let initialize: typeof import("../../../src/litellm/index").initialize;
let reset: typeof import("../../../src/litellm/index").reset;
let setLogger: typeof import("../../../src/_core/config/manager").setLogger;
let resetConfig: typeof import("../../../src/_core/config/manager").resetConfig;

function sse(events: object[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
}

function createProxyFetch(
  reportsUsage = true,
  responseFields: Record<string, unknown> = {},
): jest.Mock {
  return jest.fn((_input: unknown, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));

    if (!request.stream) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: "chatcmpl-usage",
            object: "chat.completion",
            model: MODEL,
            choices: [
              { index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" },
            ],
            usage: USAGE,
            ...responseFields,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }

    const sendsUsage = reportsUsage && request.stream_options?.include_usage === true;
    const events = sendsUsage ? [...CONTENT_EVENTS, USAGE_EVENT] : CONTENT_EVENTS;
    const streamedEvents = events.map((event) => ({ ...event, ...responseFields }));
    return Promise.resolve(
      new Response(sse(streamedEvents), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );
  });
}

function createBrokenStreamFetch(events: object[]): jest.Mock {
  const encoder = new TextEncoder();
  return jest.fn(() => {
    let delivered = false;
    return Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (delivered) {
              await new Promise((resolve) => setTimeout(resolve, 10));
              controller.error(new Error("connection reset"));
              return;
            }
            delivered = true;
            controller.enqueue(encoder.encode(sse(events)));
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    );
  });
}

function recordWarnings(): string[] {
  const warnings: string[] = [];
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (message: string) => {
      warnings.push(message);
    },
    error: () => undefined,
  };
  setLogger(logger);
  return warnings;
}

async function flushMetering(): Promise<void> {
  for (let attempt = 0; attempt < 50 && sendToRevenium.mock.calls.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
}

function meteredPayloads(): Array<Record<string, unknown>> {
  return sendToRevenium.mock.calls.map(([payload]) => payload as Record<string, unknown>);
}

function sentBody(proxyFetch: jest.Mock, call = 0): string {
  return String(proxyFetch.mock.calls[call][1].body);
}

async function chat(request: Record<string, unknown>): Promise<string> {
  const response = await fetch(CHAT_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  const text = await response.text();
  await flushMetering();
  return text;
}

function streamedChat(streamOptions?: Record<string, unknown>): Record<string, unknown> {
  return {
    model: MODEL,
    messages: [{ role: "user", content: "hi" }],
    stream: true,
    ...(streamOptions && { stream_options: streamOptions }),
  };
}

beforeEach(async () => {
  jest.resetModules();
  envSnapshot = { ...process.env };
  Object.assign(process.env, ENV);

  const manager = await import("../../../src/_core/config/manager");
  const loader = await import("../../../src/_core/config/loader");
  const apiClient = await import("../../../src/_core/metering/api-client");
  const litellm = await import("../../../src/litellm/index");

  setLogger = manager.setLogger;
  resetConfig = manager.resetConfig;
  sendToRevenium = jest.mocked(apiClient.sendToRevenium) as unknown as jest.Mock;
  initialize = litellm.initialize;
  reset = litellm.reset;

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

function initializeWithProxy(reportsUsage = true): jest.Mock {
  const proxyFetch = createProxyFetch(reportsUsage);
  global.fetch = proxyFetch;
  expect(initialize()).toBe(true);
  return proxyFetch;
}

describe("LiteLLM streamed chat usage", () => {
  it("records the proxy token counts on a stream that did not ask for usage", async () => {
    initializeWithProxy();

    await chat(streamedChat());

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(meteredPayloads()[0]).toMatchObject({
      inputTokenCount: 11,
      outputTokenCount: 7,
      totalTokenCount: 18,
      isStreamed: true,
    });
  });

  it("hands the caller the stream without the usage-only chunk the proxy sent", async () => {
    const proxyFetch = initializeWithProxy();

    const text = await chat(streamedChat());

    expect(JSON.parse(sentBody(proxyFetch)).stream_options).toEqual({ include_usage: true });
    expect(text).toBe(sse(CONTENT_EVENTS));
  });

  it("asks the proxy for usage and keeps the caller's other stream options", async () => {
    const proxyFetch = initializeWithProxy();

    await chat(streamedChat({ continuous_usage_stats: false }));

    expect(JSON.parse(sentBody(proxyFetch)).stream_options).toEqual({
      continuous_usage_stats: false,
      include_usage: true,
    });
  });

  it("forwards a caller that asked for usage untouched and changes only one that did not", async () => {
    const proxyFetch = initializeWithProxy();
    const request = streamedChat({ include_usage: true });

    const text = await chat(request);
    await chat(streamedChat());

    expect(sentBody(proxyFetch)).toBe(JSON.stringify(request));
    expect(text).toBe(sse([...CONTENT_EVENTS, USAGE_EVENT]));
    expect(sentBody(proxyFetch, 1)).not.toBe(JSON.stringify(streamedChat()));
    expect(sendToRevenium).toHaveBeenCalledTimes(2);
    meteredPayloads().forEach((payload) =>
      expect(payload).toMatchObject({
        inputTokenCount: 11,
        outputTokenCount: 7,
        totalTokenCount: 18,
      }),
    );
  });

  it("asks for usage when the caller turned include_usage off and hides the usage chunk", async () => {
    const proxyFetch = initializeWithProxy();

    const text = await chat(streamedChat({ include_usage: false }));

    expect(JSON.parse(sentBody(proxyFetch)).stream_options).toEqual({ include_usage: true });
    expect(text).toBe(sse(CONTENT_EVENTS));
    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(meteredPayloads()[0]).toMatchObject({ totalTokenCount: 18 });
  });

  it("asks for usage only when stream_options is absent or an object", async () => {
    const proxyFetch = initializeWithProxy();
    const request = streamedChat();
    request.stream_options = "abc";

    await chat(request);
    await chat(streamedChat());

    expect(sentBody(proxyFetch)).toBe(JSON.stringify(request));
    expect(JSON.parse(sentBody(proxyFetch, 1)).stream_options).toEqual({ include_usage: true });
  });

  it("asks for usage when stream_options is null and records the proxy token counts", async () => {
    const proxyFetch = initializeWithProxy();
    const request = streamedChat();
    request.stream_options = null;

    const text = await chat(request);

    expect(JSON.parse(sentBody(proxyFetch)).stream_options).toEqual({ include_usage: true });
    expect(text).toBe(sse(CONTENT_EVENTS));
    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(meteredPayloads()[0]).toMatchObject({
      inputTokenCount: 11,
      outputTokenCount: 7,
      totalTokenCount: 18,
    });
  });

  it("keeps the url, redirected and type of the proxy response on the filtered stream", async () => {
    const proxyFetch = createProxyFetch();
    proxyFetch.mockImplementationOnce(async (input: unknown, init?: RequestInit) => {
      const response: Response = await createProxyFetch()(input, init);
      return Object.defineProperties(response, {
        url: { value: `${PROXY_URL}/redirected/chat/completions` },
        redirected: { value: true },
        type: { value: "cors" },
      });
    });
    global.fetch = proxyFetch;
    expect(initialize()).toBe(true);

    const response = await fetch(CHAT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(streamedChat()),
    });

    expect(await response.text()).toBe(sse(CONTENT_EVENTS));
    expect(response.url).toBe(`${PROXY_URL}/redirected/chat/completions`);
    expect(response.redirected).toBe(true);
    expect(response.type).toBe("cors");
  });

  it("sends no record when the proxy reports no usage, warning once", async () => {
    initializeWithProxy(false);
    const warnings = recordWarnings();

    await chat(streamedChat());
    await chat(streamedChat());

    expect(sendToRevenium).not.toHaveBeenCalled();
    expect(
      warnings.filter((message) => message.includes("without reporting token usage")),
    ).toHaveLength(1);
  });

  it("sends no record when a caller that asked for usage gets none from the proxy", async () => {
    initializeWithProxy(false);
    const warnings = recordWarnings();

    await chat(streamedChat({ include_usage: true }));

    expect(sendToRevenium).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
  });

  it("sends no record for a streamed chat answered without a body", async () => {
    global.fetch = jest.fn(() => Promise.resolve(new Response(null, { status: 200 })));
    expect(initialize()).toBe(true);
    const warnings = recordWarnings();

    expect(await chat(streamedChat())).toBe("");

    expect(sendToRevenium).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });

  it("records a stream that breaks mid-read as an error", async () => {
    global.fetch = createBrokenStreamFetch(CONTENT_EVENTS.slice(0, 1));
    expect(initialize()).toBe(true);
    const warnings = recordWarnings();

    await expect(chat(streamedChat())).rejects.toThrow("connection reset");
    await flushMetering();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(meteredPayloads()[0]).toMatchObject({ stopReason: "ERROR", isStreamed: true });
    expect(warnings).toEqual([]);
  });

  it("records the reported token counts once when the stream breaks after the usage chunk", async () => {
    global.fetch = createBrokenStreamFetch([...CONTENT_EVENTS, USAGE_EVENT]);
    expect(initialize()).toBe(true);

    await expect(chat(streamedChat())).rejects.toThrow("connection reset");
    await flushMetering();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(meteredPayloads()[0]).toMatchObject({
      stopReason: "ERROR",
      inputTokenCount: 11,
      outputTokenCount: 7,
      totalTokenCount: 18,
    });
  });

  it("forwards a non-streamed chat unchanged and asks for usage on a streamed one", async () => {
    const proxyFetch = initializeWithProxy();
    const request = { model: MODEL, messages: [{ role: "user", content: "hi" }] };

    await chat(request);
    await chat(streamedChat());

    expect(sentBody(proxyFetch)).toBe(JSON.stringify(request));
    expect(JSON.parse(sentBody(proxyFetch, 1)).stream_options).toEqual({ include_usage: true });
    expect(meteredPayloads().map((payload) => payload.isStreamed)).toEqual([false, true]);
    meteredPayloads().forEach((payload) =>
      expect(payload).toMatchObject({
        inputTokenCount: 11,
        outputTokenCount: 7,
        totalTokenCount: 18,
      }),
    );
  });
});

describe("LiteLLM call fields on the metered record", () => {
  const BEDROCK_MODEL = "bedrock/anthropic.claude-3-5-sonnet-20241022-v2:0";

  function initializeWithFingerprint(systemFingerprint: string): void {
    global.fetch = createProxyFetch(true, { system_fingerprint: systemFingerprint });
    expect(initialize()).toBe(true);
  }

  it("sends the request temperature, the response fingerprint and the Bedrock model host", async () => {
    initializeWithFingerprint("fp_lite");

    await chat({
      model: BEDROCK_MODEL,
      temperature: 0,
      messages: [{ role: "user", content: "hi" }],
    });

    expect(meteredPayloads()[0]).toMatchObject({
      temperature: 0,
      systemFingerprint: "fp_lite",
      modelHost: "bedrock",
    });
  });

  it("sends the fingerprint the stream chunks report", async () => {
    initializeWithFingerprint("fp_stream");

    await chat({ ...streamedChat(), model: BEDROCK_MODEL, temperature: 0.7 });

    expect(meteredPayloads()[0]).toMatchObject({
      temperature: 0.7,
      systemFingerprint: "fp_stream",
      modelHost: "bedrock",
      isStreamed: true,
    });
  });
});

describe("LiteLLM service tiers on the metered record", () => {
  function initializeServedAt(serviceTier: string): void {
    global.fetch = createProxyFetch(true, { service_tier: serviceTier });
    expect(initialize()).toBe(true);
  }

  it("sends the tier the request asked for and the tier the response was served at", async () => {
    initializeServedAt("default");

    await chat({
      model: MODEL,
      service_tier: "priority",
      messages: [{ role: "user", content: "hi" }],
    });

    expect(meteredPayloads()[0]).toMatchObject({
      requestedServiceTier: "priority",
      actualServiceTier: "default",
    });
  });

  it("sends the tier the stream chunks report", async () => {
    initializeServedAt("flex");

    await chat({ ...streamedChat(), service_tier: "flex" });

    expect(meteredPayloads()[0]).toMatchObject({
      requestedServiceTier: "flex",
      actualServiceTier: "flex",
      isStreamed: true,
    });
  });
});
