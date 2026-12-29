import {
  captureFailure,
  countWarnings,
  createJsonResponse,
  createRecordingLogger,
  leakedKeyParts,
  MALFORMED_KEY_SHAPES,
  malformedKeyWith,
  ONE_NOT_RECORDED_WARNING,
  REVENIUM_BASE_URL,
  settle,
  useIsolatedReveniumEnvironment,
} from "../../helpers/fixtures";
import { DIRECT_BASE_URL, jsonResponse, REQUEST } from "../../helpers/anthropic-metering";

const TEAM_ID = "Ol3wbl";
const SDK_LOAD_LIMIT_MS = 60000;
const CHAT_REQUEST = { model: "sonar", messages: [{ role: "user" as const, content: "hi" }] };
const CHAT_ANSWER = {
  id: "chatcmpl-malformed-key",
  object: "chat.completion",
  model: "sonar",
  choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
};

jest.mock("@fal-ai/client", () => ({
  createFalClient: () => ({
    run: async () => ({ data: { answer: "hello" }, requestId: "req-malformed-key" }),
  }),
}));

type ProviderCall = (reveniumApiKey: string) => Promise<unknown>;

const PROVIDER_CALLS: Record<string, { answer: () => Response; call: ProviderCall }> = {
  OpenAI: {
    answer: () => createJsonResponse(CHAT_ANSWER),
    call: async (reveniumApiKey) => {
      const { GetClient, Initialize } = await import("../../../src/openai/client");
      Initialize({ reveniumApiKey, reveniumTeamId: TEAM_ID, openaiApiKey: "sk-test" });
      const answer = await GetClient().chat().completions().create(CHAT_REQUEST);
      return answer.choices[0].message.content;
    },
  },
  Perplexity: {
    answer: () => createJsonResponse(CHAT_ANSWER),
    call: async (reveniumApiKey) => {
      const { GetClient, Initialize } = await import("../../../src/perplexity/client");
      Initialize({ reveniumApiKey, reveniumTeamId: TEAM_ID, perplexityApiKey: "pplx-test" });
      const answer = await GetClient().chat().completions().create(CHAT_REQUEST);
      return answer.choices[0].message.content;
    },
  },
  "fal.ai": {
    answer: () => createJsonResponse({}),
    call: async (reveniumApiKey) => {
      const { GetClient, Initialize } = await import("../../../src/fal/index");
      Initialize({ reveniumApiKey, teamId: TEAM_ID, falApiKey: "fal-test" });
      const { data } = await GetClient().run<{ answer: string }>("fal-ai/flux/dev", { input: {} });
      return data.answer;
    },
  },
  Anthropic: {
    answer: jsonResponse,
    call: async (reveniumApiKey) => {
      const { configure } = await import("../../../src/anthropic/index");
      const { default: Anthropic } = await import("@anthropic-ai/sdk");
      configure({
        reveniumApiKey,
        reveniumBaseUrl: REVENIUM_BASE_URL,
        reveniumTeamId: TEAM_ID,
      });
      const client = new Anthropic({ apiKey: "sk-ant-test", baseURL: DIRECT_BASE_URL });
      const message = await client.messages.create(REQUEST as never);
      return (message as { content: { text: string }[] }).content[0].text.toLowerCase();
    },
  },
};

const CASES = Object.keys(PROVIDER_CALLS).flatMap((provider) =>
  MALFORMED_KEY_SHAPES.map((shape) => [provider, shape] as const),
);

describe("a provider call under a malformed key", () => {
  const originalFetch = global.fetch;

  useIsolatedReveniumEnvironment();

  beforeEach(async () => {
    jest.resetModules();
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    const { resetMeteringWarnings } = await import("../../../src/_core/metering/metering-context");
    resetMeteringWarnings();
    await import("../../../src/openai/client");
    await import("../../../src/anthropic/index");
    await import("../../../src/perplexity/client");
    await import("../../../src/fal/index");
  }, SDK_LOAD_LIMIT_MS);

  afterEach(async () => {
    const { stopEnforcementPolling } = await import("../../../src/_core/enforcement/engine");
    const { resetConfig } = await import("../../../src/_core/config/manager");
    const { unpatchAnthropic } = await import("../../../src/anthropic/wrapper");
    stopEnforcementPolling();
    unpatchAnthropic();
    resetConfig();
    global.fetch = originalFetch;
  });

  it.each(CASES)("%s answers, records nothing and warns once: %s", async (provider, shape) => {
    const { setLogger } = await import("../../../src/_core/config/manager");
    const { answer, call } = PROVIDER_CALLS[provider];
    const { logger, entries } = createRecordingLogger();
    const requestedHosts: string[] = [];
    setLogger(logger);
    global.fetch = (async (url: unknown) => {
      requestedHosts.push(new URL(String(url)).host);
      return answer();
    }) as typeof fetch;

    let text: unknown;
    const failure = await captureFailure(async () => {
      text = await call(malformedKeyWith(shape));
    });
    await settle();

    expect(failure?.name).toBeUndefined();
    expect(text === "hello").toBe(true);
    expect(leakedKeyParts(entries)).toEqual([]);
    expect(countWarnings(entries)).toEqual(ONE_NOT_RECORDED_WARNING);
    expect(requestedHosts.filter((host) => host === new URL(REVENIUM_BASE_URL).host)).toEqual([]);
  });
});
