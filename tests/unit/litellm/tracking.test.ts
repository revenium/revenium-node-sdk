import { createReveniumConfig, createLiteLLMConfig, createMockFetch } from "../../helpers/fixtures";

const originalFetch = global.fetch;

let sendReveniumMetrics: typeof import("../../../src/litellm/tracking").sendReveniumMetrics;
let extractUsageFromResponse: typeof import("../../../src/litellm/tracking").extractUsageFromResponse;
let extractMetadataFromHeaders: typeof import("../../../src/litellm/tracking").extractMetadataFromHeaders;
let setLiteLLMConfig: typeof import("../../../src/litellm/http-client").setLiteLLMConfig;
let setConfig: typeof import("../../../src/_core/config/manager").setConfig;
let resetConfig: typeof import("../../../src/_core/config/manager").resetConfig;

const baseMetrics = {
  requestId: "req-001",
  model: "openai/gpt-4",
  promptTokens: 100,
  completionTokens: 50,
  totalTokens: 150,
  duration: 1500,
  finishReason: "stop",
  isStreamed: false,
};

beforeEach(async () => {
  jest.resetModules();
  process.env.AWS_REGION = "us-east-1";
  delete process.env.REVENIUM_CREDENTIAL_ALIAS;

  const manager = await import("../../../src/_core/config/manager");
  const tracking = await import("../../../src/litellm/tracking");
  const httpClient = await import("../../../src/litellm/http-client");

  sendReveniumMetrics = tracking.sendReveniumMetrics;
  extractUsageFromResponse = tracking.extractUsageFromResponse;
  extractMetadataFromHeaders = tracking.extractMetadataFromHeaders;
  setLiteLLMConfig = httpClient.setLiteLLMConfig;
  setConfig = manager.setConfig;
  resetConfig = manager.resetConfig;

  setConfig(createReveniumConfig());
  setLiteLLMConfig(createLiteLLMConfig());
});

afterEach(() => {
  global.fetch = originalFetch;
  delete process.env.AWS_REGION;
  delete process.env.REVENIUM_CREDENTIAL_ALIAS;
  resetConfig();
  jest.restoreAllMocks();
});

describe("sendReveniumMetrics token field names", () => {
  it("sends inputTokenCount not inputTokens", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics(baseMetrics);

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toHaveProperty("inputTokenCount", 100);
    expect(body).not.toHaveProperty("inputTokens");
  });

  it("sends outputTokenCount not outputTokens", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics(baseMetrics);

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toHaveProperty("outputTokenCount", 50);
    expect(body).not.toHaveProperty("outputTokens");
  });

  it("sends totalTokenCount not totalTokens", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics(baseMetrics);

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toHaveProperty("totalTokenCount", 150);
    expect(body).not.toHaveProperty("totalTokens");
  });

  it("preserves zero token counts without dropping fields", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toHaveProperty("inputTokenCount", 0);
    expect(body).toHaveProperty("outputTokenCount", 0);
    expect(body).toHaveProperty("totalTokenCount", 0);
  });

  it("sends all three token count fields with correct values", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      promptTokens: 200,
      completionTokens: 75,
      totalTokens: 275,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toMatchObject({
      inputTokenCount: 200,
      outputTokenCount: 75,
      totalTokenCount: 275,
    });
    expect(body).not.toHaveProperty("inputTokens");
    expect(body).not.toHaveProperty("outputTokens");
    expect(body).not.toHaveProperty("totalTokens");
  });

  it("sets outputTokenCount to 0 for embedding operations", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({ ...baseMetrics, operationType: "EMBED" });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toHaveProperty("outputTokenCount", 0);
    expect(body).toHaveProperty("operationType", "EMBED");
  });

  it("sends cached prompt tokens as cache read tokens, and omits cache creation when unknown", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({ ...baseMetrics, cachedTokens: 42 });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    // cacheCreationTokens wasn't provided -- must stay unknown (undefined), not assert 0.
    expect(body).not.toHaveProperty("cacheCreationTokenCount");
    expect(body).toHaveProperty("cacheReadTokenCount", 42);
  });

  it("sends cache creation tokens when provided", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({ ...baseMetrics, cachedTokens: 15, cacheCreationTokens: 7880 });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toHaveProperty("cacheCreationTokenCount", 7880);
    expect(body).toHaveProperty("cacheReadTokenCount", 15);
  });

  it("omits both cache fields when neither is known", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({ ...baseMetrics });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).not.toHaveProperty("cacheCreationTokenCount");
    expect(body).not.toHaveProperty("cacheReadTokenCount");
  });

  it("extracts OpenAI-compatible cached prompt tokens from response usage", () => {
    const usage = extractUsageFromResponse(
      {
        id: "chatcmpl-001",
        object: "chat.completion",
        created: 1,
        model: "openai/gpt-4o-mini",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "hello" },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
          prompt_tokens_details: { cached_tokens: 33 },
        },
      },
      "openai/gpt-4o-mini",
    );

    expect(usage).toMatchObject({
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      cachedTokens: 33,
      finishReason: "stop",
    });
    expect(usage.cacheCreationTokens).toBeUndefined();
  });

  it("extracts Anthropic-native cache fields when LiteLLM surfaces them unnormalized", () => {
    const usage = extractUsageFromResponse(
      {
        id: "chatcmpl-002",
        object: "chat.completion",
        created: 1,
        model: "anthropic/claude-sonnet-4-5",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "hello" },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: 29698,
          completion_tokens: 20,
          total_tokens: 29718,
          cache_read_input_tokens: 21808,
          cache_creation_input_tokens: 7880,
        } as any,
      },
      "anthropic/claude-sonnet-4-5",
    );

    expect(usage).toMatchObject({
      promptTokens: 10,
      completionTokens: 20,
      totalTokens: 30,
      cachedTokens: 21808,
      cacheCreationTokens: 7880,
      finishReason: "stop",
    });
  });

  it("returns undefined cache fields when usage is missing entirely", () => {
    const usage = extractUsageFromResponse(
      {
        id: "chatcmpl-003",
        object: "chat.completion",
        created: 1,
        model: "openai/gpt-4o-mini",
        choices: [
          { index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" },
        ],
      },
      "openai/gpt-4o-mini",
    );

    expect(usage.cachedTokens).toBeUndefined();
    expect(usage.cacheCreationTokens).toBeUndefined();
  });

  it("tolerates null cache fields on the usage object", () => {
    const usage = extractUsageFromResponse(
      {
        id: "chatcmpl-004",
        object: "chat.completion",
        created: 1,
        model: "anthropic/claude-sonnet-4-5",
        choices: [
          { index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" },
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
          cache_read_input_tokens: null as any,
          cache_creation_input_tokens: null as any,
          prompt_tokens_details: null as any,
        },
      },
      "anthropic/claude-sonnet-4-5",
    );

    expect(usage.cachedTokens).toBeUndefined();
    expect(usage.cacheCreationTokens).toBeUndefined();
  });
});

describe("sendReveniumMetrics skill attribution", () => {
  it("sends the skill fields as camelCase when set in usageMetadata", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: {
        skillName: "quarterly-report",
        skillSource: "projectSettings",
        skill_kind: "workflow",
      },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toHaveProperty("skillName", "quarterly-report");
    expect(body).toHaveProperty("skillSource", "projectSettings");
    expect(body).toHaveProperty("skillKind", "workflow");
    expect(body).not.toHaveProperty("skill_kind");
  });

  it("omits the skill fields when the caller sets none", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({ ...baseMetrics, usageMetadata: { taskType: "synthesis" } });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).not.toHaveProperty("skillName");
    expect(body).not.toHaveProperty("skillSource");
    expect(body).not.toHaveProperty("skillKind");
    expect(body).not.toHaveProperty("skillPluginName");
    expect(body).not.toHaveProperty("skillMarketplaceName");
    expect(body).not.toHaveProperty("skillInvocationTrigger");
  });
});

describe("sendReveniumMetrics call outcome fields", () => {
  it("sends the caller's billing skip, error code and error reason", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: {
        billingSkipped: true,
        skipReason: "QUOTA_EXCEEDED",
        errorCode: 429,
        errorReason: "x".repeat(300),
      },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toMatchObject({
      billingSkipped: true,
      skipReason: "QUOTA_EXCEEDED",
      errorCode: 429,
      errorReason: "x".repeat(255),
    });
  });

  it("drops an invalid skip reason with a warning and still sends the record", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: { skipReason: "quota" as never, billingSkipped: true },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toMatchObject({ billingSkipped: true, inputTokenCount: 100 });
    expect(body).not.toHaveProperty("skipReason");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("skipReason"), {
      field: "skipReason",
    });
  });
});

describe("sendReveniumMetrics multi-agent fields", () => {
  it("sends the multi-agent fields set in usageMetadata", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: {
        squadId: "research-squad",
        squadName: "Research Squad",
        squadRole: "planner",
        agentVersion: "2.1.238",
      },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toMatchObject({
      squadId: "research-squad",
      squadName: "Research Squad",
      squadRole: "planner",
      agentVersion: "2.1.238",
    });
  });

  it("drops an over-long squadName and agentVersion with a warning and still sends the record", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: {
        squadId: "research-squad",
        squadName: "s".repeat(257),
        agentVersion: "v".repeat(65),
      },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toMatchObject({ squadId: "research-squad", inputTokenCount: 100 });
    expect(body).not.toHaveProperty("squadName");
    expect(body).not.toHaveProperty("agentVersion");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("squadName"), {
      field: "squadName",
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("agentVersion"), {
      field: "agentVersion",
    });
  });
});

describe("sendReveniumMetrics stop reason", () => {
  async function meteredStopReason(finishReason: string): Promise<string> {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({ ...baseMetrics, finishReason });

    return JSON.parse(mockFetch.mock.calls[0][1].body).stopReason;
  }

  it("meters a content-filter stop as CONTENT_FILTER", async () => {
    await expect(meteredStopReason("content_filter")).resolves.toBe("CONTENT_FILTER");
  });

  it("meters a token-limit stop as TOKEN_LIMIT", async () => {
    await expect(meteredStopReason("length")).resolves.toBe("TOKEN_LIMIT");
  });
});

describe("sendReveniumMetrics failure handling", () => {
  it("surfaces a failed metering send instead of swallowing it", async () => {
    setConfig(createReveniumConfig({ maxRetries: 0 }));
    global.fetch = createMockFetch({ ok: false, status: 503, statusText: "Service Unavailable" });

    await expect(sendReveniumMetrics(baseMetrics)).rejects.toThrow("Revenium API error: 503");
  });
});

describe("extractMetadataFromHeaders skill headers", () => {
  it("extracts all six skill headers into camelCase metadata", () => {
    const metadata = extractMetadataFromHeaders({
      "x-revenium-skill-name": "quarterly-report",
      "x-revenium-skill-source": "projectSettings",
      "x-revenium-skill-kind": "workflow",
      "x-revenium-skill-plugin-name": "reporting-tools",
      "x-revenium-skill-marketplace-name": "acme-marketplace",
      "x-revenium-skill-invocation-trigger": "user-slash",
    });

    expect(metadata).toMatchObject({
      skillName: "quarterly-report",
      skillSource: "projectSettings",
      skillKind: "workflow",
      skillPluginName: "reporting-tools",
      skillMarketplaceName: "acme-marketplace",
      skillInvocationTrigger: "user-slash",
    });
  });

  it("leaves the skill fields unset when the headers are absent", () => {
    const metadata = extractMetadataFromHeaders({ "x-revenium-task-type": "synthesis" });

    expect(metadata.taskType).toBe("synthesis");
    expect(metadata.skillName).toBeUndefined();
    expect(metadata.skillSource).toBeUndefined();
    expect(metadata.skillKind).toBeUndefined();
    expect(metadata.skillPluginName).toBeUndefined();
    expect(metadata.skillMarketplaceName).toBeUndefined();
    expect(metadata.skillInvocationTrigger).toBeUndefined();
  });

  it("sends header-supplied skill attribution on the metering body", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: extractMetadataFromHeaders({
        "x-revenium-skill-name": "quarterly-report",
        "x-revenium-skill-invocation-trigger": "user-slash",
      }),
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toHaveProperty("skillName", "quarterly-report");
    expect(body).toHaveProperty("skillInvocationTrigger", "user-slash");
    expect(body).not.toHaveProperty("skillKind");
  });
});

describe("extractMetadataFromHeaders multi-agent headers", () => {
  it("extracts the squad and agent version headers", () => {
    const metadata = extractMetadataFromHeaders({
      "x-revenium-squad-id": "research-squad",
      "x-revenium-squad-name": "Research Squad",
      "x-revenium-squad-role": "planner",
      "x-revenium-agent-version": "2.1.238",
    });

    expect(metadata).toMatchObject({
      squadId: "research-squad",
      squadName: "Research Squad",
      squadRole: "planner",
      agentVersion: "2.1.238",
    });
  });

  it("sends a header-supplied squad id on the metering body and omits the unset fields", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: extractMetadataFromHeaders({ "x-revenium-squad-id": "research-squad" }),
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toHaveProperty("squadId", "research-squad");
    expect(body).not.toHaveProperty("squadName");
    expect(body).not.toHaveProperty("squadRole");
    expect(body).not.toHaveProperty("agentVersion");
  });
});

describe("extractMetadataFromHeaders prompt context headers", () => {
  const promptContextHeaders = {
    "x-revenium-effort": "high",
    "x-revenium-prompt-id": "prompt-01",
    "x-revenium-prompt-length": "412",
    "x-revenium-query-source": "repl_main_thread:sdk",
    "x-revenium-speed": "fast",
    "x-revenium-subagent-type": "general-purpose",
  };

  const expectedPromptContext = {
    effort: "high",
    promptId: "prompt-01",
    promptLength: 412,
    querySource: "repl_main_thread:sdk",
    speed: "fast",
    subagentType: "general-purpose",
  };

  it("extracts all six prompt context headers with a numeric promptLength", () => {
    expect(extractMetadataFromHeaders(promptContextHeaders)).toMatchObject(expectedPromptContext);
  });

  it.each(["long", "412.9", "123abc", "1e6"])(
    "drops a malformed promptLength header %p with a warning",
    async (promptLength) => {
      const mockFetch = createMockFetch();
      global.fetch = mockFetch;
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

      await sendReveniumMetrics({
        ...baseMetrics,
        usageMetadata: extractMetadataFromHeaders({
          "x-revenium-prompt-length": promptLength,
          "x-revenium-effort": "high",
        }),
      });

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body).not.toHaveProperty("promptLength");
      expect(body).toHaveProperty("effort", "high");
      expect(warn).toHaveBeenCalledWith(expect.any(String), { field: "promptLength" });
    },
  );

  it("sends header-supplied prompt context on the metering body", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: extractMetadataFromHeaders(promptContextHeaders),
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toMatchObject(expectedPromptContext);
  });
});

describe("sendReveniumMetrics subscriber attribution", () => {
  it("emits a subscriber from the id alone", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: extractMetadataFromHeaders({ "x-revenium-subscriber-id": "user-42" }),
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.subscriber).toEqual({ id: "user-42" });
  });

  it("emits a subscriber from the email alone", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: extractMetadataFromHeaders({
        "x-revenium-subscriber-email": "user42@example.com",
      }),
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.subscriber).toEqual({ email: "user42@example.com" });
  });

  it("names the credential from a credential name with no value, over the credential alias", async () => {
    process.env.REVENIUM_CREDENTIAL_ALIAS = "env-alias";
    const { buildLiteLLMEnforcementCriteria } = await import("../../../src/litellm/tracking");
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;
    const usageMetadata = extractMetadataFromHeaders({
      "x-revenium-subscriber-credential-name": "team-a",
      "x-revenium-credential-alias": "gw-key",
    });

    await sendReveniumMetrics({ ...baseMetrics, usageMetadata });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.subscriber).toEqual({ credential: { name: "team-a" } });
    expect(buildLiteLLMEnforcementCriteria(usageMetadata, baseMetrics.model).credential).toBe(
      "team-a",
    );
  });

  it("keeps a structured credential over a flat credential name with no value", async () => {
    const { buildLiteLLMEnforcementCriteria } = await import("../../../src/litellm/tracking");
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;
    const structured = { subscriber: { credential: { name: "team-a", value: "key-a" } } };
    const nameOnly = { ...structured, subscriberCredentialName: "gateway" };
    const nameAndValue = { ...nameOnly, subscriberCredential: "key-g" };

    await sendReveniumMetrics({ ...baseMetrics, usageMetadata: nameOnly });
    await sendReveniumMetrics({ ...baseMetrics, usageMetadata: nameAndValue });

    const [nameOnlyBody, nameAndValueBody] = mockFetch.mock.calls.map(([, init]) =>
      JSON.parse(init.body),
    );
    expect(nameOnlyBody.subscriber).toEqual({ credential: { name: "team-a", value: "key-a" } });
    expect(buildLiteLLMEnforcementCriteria(nameOnly, baseMetrics.model).credential).toBe("team-a");
    expect(nameAndValueBody.subscriber).toEqual({
      credential: { name: "gateway", value: "key-g" },
    });
    expect(buildLiteLLMEnforcementCriteria(nameAndValue, baseMetrics.model).credential).toBe(
      "gateway",
    );
  });

  it("merges flat subscriber fields onto a structured subscriber", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: {
        subscriber: { email: "nested@example.com" },
        subscriberId: "user-42",
      },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.subscriber).toEqual({ id: "user-42", email: "nested@example.com" });
  });

  it("emits no subscriber for an empty structured subscriber", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({ ...baseMetrics, usageMetadata: { subscriber: {} } });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).not.toHaveProperty("subscriber");
  });

  it("emits a partial subscriber from id and email alone", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: extractMetadataFromHeaders({
        "x-revenium-subscriber-id": "user-42",
        "x-revenium-subscriber-email": "user42@example.com",
      }),
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.subscriber).toEqual({ id: "user-42", email: "user42@example.com" });
    expect(body.subscriber).not.toHaveProperty("credential");
  });

  it("keeps a credential name with no value next to the subscriber id", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: extractMetadataFromHeaders({
        "x-revenium-subscriber-id": "user-42",
        "x-revenium-subscriber-credential-name": "api-key",
      }),
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.subscriber).toEqual({ id: "user-42", credential: { name: "api-key" } });
  });

  it("emits no subscriber when no identity is supplied", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: extractMetadataFromHeaders({ "x-revenium-task-type": "synthesis" }),
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).not.toHaveProperty("subscriber");
  });

  it("emits the structured subscriber supplied as metadata", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: { subscriber: { email: "nested@example.com" } },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.subscriber).toEqual({ email: "nested@example.com" });
  });

  it("names the subscriber credential from the credential alias header", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: extractMetadataFromHeaders({ "x-revenium-credential-alias": "gw-key" }),
    });
    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: extractMetadataFromHeaders({
        "x-revenium-credential-alias": "gw-key",
        "x-revenium-subscriber-email": "user42@example.com",
      }),
    });

    const aliasBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    const emailBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(aliasBody.subscriber).toEqual({ credential: { name: "gw-key" } });
    expect(aliasBody).not.toHaveProperty("credentialAlias");
    expect(emailBody.subscriber).toEqual({ email: "user42@example.com" });
  });

  it("lets an empty credential alias header override the environment alias", async () => {
    process.env.REVENIUM_CREDENTIAL_ALIAS = "env-alias";
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: extractMetadataFromHeaders({ "x-revenium-credential-alias": "" }),
    });
    await sendReveniumMetrics({ ...baseMetrics, usageMetadata: extractMetadataFromHeaders({}) });

    const emptyHeaderBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    const noHeaderBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(emptyHeaderBody).not.toHaveProperty("subscriber");
    expect(noHeaderBody.subscriber).toEqual({ credential: { name: "env-alias" } });
  });
});

describe("sendReveniumMetrics job and ticket attribution", () => {
  const JOB_ENV_VARS = [
    "REVENIUM_AGENTIC_JOB_ID",
    "REVENIUM_AGENTIC_JOB_NAME",
    "REVENIUM_AGENTIC_JOB_TYPE",
    "REVENIUM_AGENTIC_JOB_VERSION",
  ];

  afterEach(() => {
    for (const name of JOB_ENV_VARS) delete process.env[name];
  });

  it("tags a LiteLLM call made inside a job context", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    const { runWithJobContext } = await import("../../../src/_core/jobs/job-context");

    await runWithJobContext(
      {
        agenticJobId: "job-wiring-1",
        agenticJobName: "nightly-summary",
        agenticJobType: "batch",
        agenticJobVersion: "2.1.0",
      },
      () => sendReveniumMetrics(baseMetrics),
    );

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toMatchObject({
      agenticJobId: "job-wiring-1",
      agenticJobName: "nightly-summary",
      agenticJobType: "batch",
      agenticJobVersion: "2.1.0",
    });
  });

  it("tags a LiteLLM call from the job environment variables", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    process.env.REVENIUM_AGENTIC_JOB_ID = "env-job-1";
    process.env.REVENIUM_AGENTIC_JOB_NAME = "env-job-name";
    process.env.REVENIUM_AGENTIC_JOB_TYPE = "scheduled";
    process.env.REVENIUM_AGENTIC_JOB_VERSION = "1.0.0";

    await sendReveniumMetrics(baseMetrics);

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toMatchObject({
      agenticJobId: "env-job-1",
      agenticJobName: "env-job-name",
      agenticJobType: "scheduled",
      agenticJobVersion: "1.0.0",
    });
  });

  it("lets per-request job headers override the job context", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    const { runWithJobContext } = await import("../../../src/_core/jobs/job-context");

    await runWithJobContext({ agenticJobId: "context-job", agenticJobType: "batch" }, () =>
      sendReveniumMetrics({
        ...baseMetrics,
        usageMetadata: extractMetadataFromHeaders({ "x-revenium-agentic-job-id": "job-1" }),
      }),
    );

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toMatchObject({ agenticJobId: "job-1", agenticJobType: "batch" });
  });

  it("carries the ticket and job headers", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: extractMetadataFromHeaders({
        "x-revenium-ticket-id": "ENG-123",
        "x-revenium-agentic-job-id": "job-1",
      }),
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toMatchObject({ ticketId: "ENG-123", agenticJobId: "job-1" });
  });

  it("drops a job id header the metering API would reject and keeps the job context", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    const { runWithJobContext } = await import("../../../src/_core/jobs/job-context");

    await runWithJobContext({ agenticJobId: "context-job" }, () =>
      sendReveniumMetrics({
        ...baseMetrics,
        usageMetadata: extractMetadataFromHeaders({ "x-revenium-agentic-job-id": "run 77" }),
      }),
    );

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.agenticJobId).toBe("context-job");
  });

  it("keeps the job context descriptors when a rejected job id header carries its own", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    const { runWithJobContext } = await import("../../../src/_core/jobs/job-context");

    await runWithJobContext({ agenticJobId: "context-job", agenticJobName: "context-name" }, () =>
      sendReveniumMetrics({
        ...baseMetrics,
        usageMetadata: extractMetadataFromHeaders({
          "x-revenium-agentic-job-id": "run 77",
          "x-revenium-agentic-job-name": "header-name",
        }),
      }),
    );

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.agenticJobId).toBe("context-job");
    expect(body.agenticJobName).toBe("context-name");
  });

  it("truncates an oversized ticket id header", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: extractMetadataFromHeaders({ "x-revenium-ticket-id": "T".repeat(300) }),
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.ticketId).toBe("T".repeat(256));
  });

  it("ignores a non-numeric retry number header", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendReveniumMetrics({
      ...baseMetrics,
      usageMetadata: extractMetadataFromHeaders({ "x-revenium-retry-number": "second" }),
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.retryNumber).toBe(0);
  });

  it("attributes an embeddings call to the subscriber and job in its headers", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    const { trackEmbeddingsUsageAsync } = await import("../../../src/litellm/tracking");

    trackEmbeddingsUsageAsync({
      requestId: "req-embed",
      model: "openai/text-embedding-3-small",
      promptTokens: 20,
      totalTokens: 20,
      duration: 100,
      usageMetadata: extractMetadataFromHeaders({
        "x-revenium-subscriber-id": "user-42",
        "x-revenium-agentic-job-id": "job-1",
      }),
    });

    await new Promise((resolve) => setImmediate(resolve));

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toMatchObject({
      operationType: "EMBED",
      agenticJobId: "job-1",
      subscriber: { id: "user-42" },
    });
  });
});

describe("buildLiteLLMEnforcementCriteria job type", () => {
  it("reads the job type the LiteLLM record carries, keeping it when a rejected job id has no fallback", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;
    const { buildLiteLLMEnforcementCriteria } = await import("../../../src/litellm/tracking");
    const accepted = { agenticJobId: "run-42", agenticJobType: "batch" };
    const rejected = { agenticJobId: "run/42", agenticJobType: "batch" };

    await sendReveniumMetrics({ ...baseMetrics, usageMetadata: accepted });
    await sendReveniumMetrics({ ...baseMetrics, usageMetadata: rejected });

    const acceptedBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    const rejectedBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(acceptedBody.agenticJobType).toBe("batch");
    expect(buildLiteLLMEnforcementCriteria(accepted, baseMetrics.model).agenticJobType).toBe(
      "batch",
    );
    expect(rejectedBody).not.toHaveProperty("agenticJobId");
    expect(rejectedBody.agenticJobType).toBe("batch");
    expect(buildLiteLLMEnforcementCriteria(rejected, baseMetrics.model).agenticJobType).toBe(
      "batch",
    );
  });
});

describe("sendReveniumMetrics call fields", () => {
  const callFields = {
    ...baseMetrics,
    model: "vertex_ai/gemini-2.5-flash",
    request: { model: "vertex_ai/gemini-2.5-flash", messages: [], temperature: 0.2 },
    systemFingerprint: "fp_call",
  };

  async function sentBody(metrics: Parameters<typeof sendReveniumMetrics>[0]) {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;
    await sendReveniumMetrics(metrics);
    return JSON.parse(mockFetch.mock.calls[0][1].body);
  }

  it("sends the call temperature, fingerprint and the Vertex model host", async () => {
    expect(await sentBody(callFields)).toMatchObject({
      temperature: 0.2,
      systemFingerprint: "fp_call",
      modelHost: "vertex",
    });
  });

  it("lets the caller's usage metadata win over every value read from the call", async () => {
    const body = await sentBody({
      ...callFields,
      usageMetadata: {
        temperature: 0,
        systemFingerprint: "fp_caller",
        modelHost: "self_hosted",
        inferenceGeo: "eu",
        mediationLatency: 12,
      },
    });

    expect(body).toMatchObject({
      temperature: 0,
      systemFingerprint: "fp_caller",
      modelHost: "self_hosted",
      inferenceGeo: "eu",
      mediationLatency: 12,
    });
  });

  it.each([
    ["bedrock/anthropic.claude-3-5-sonnet", "bedrock"],
    ["azure/gpt-4o", "azure"],
    ["azure_ai/claude-sonnet-4-5", "foundry"],
  ])("sends the model host of the %s prefix", async (model, modelHost) => {
    expect(await sentBody({ ...baseMetrics, model })).toMatchObject({ modelHost });
  });

  it("drops a caller inference geography the backend would reject and keeps the call fields", async () => {
    const body = await sentBody({ ...callFields, usageMetadata: { inferenceGeo: "US East" } });

    expect(body).toMatchObject({
      temperature: 0.2,
      systemFingerprint: "fp_call",
      modelHost: "vertex",
    });
    expect(body).not.toHaveProperty("inferenceGeo");
  });

  it("sends the request temperature and no model host for a model without a cloud host prefix", async () => {
    const body = await sentBody({
      ...baseMetrics,
      request: { model: baseMetrics.model, messages: [], temperature: 0.1 },
    });

    expect(body.temperature).toBe(0.1);
    expect(body).not.toHaveProperty("modelHost");
  });

  it("sends the tier the request asked for and the tier the call was served at", async () => {
    const body = await sentBody({
      ...callFields,
      request: { ...callFields.request, service_tier: "priority" },
      actualServiceTier: "default",
    });

    expect(body).toMatchObject({ requestedServiceTier: "priority", actualServiceTier: "default" });
  });

  it("lets the caller's usage metadata tiers win over the tiers read from the call", async () => {
    const body = await sentBody({
      ...callFields,
      request: { ...callFields.request, service_tier: "auto" },
      actualServiceTier: "default",
      usageMetadata: { requestedServiceTier: "flex", actualServiceTier: "priority" },
    });

    expect(body).toMatchObject({ requestedServiceTier: "flex", actualServiceTier: "priority" });
  });

  it.each([[""], [null]])(
    "keeps the tiers read from the call when usage metadata sets them to %p",
    async (tier) => {
      const body = await sentBody({
        ...callFields,
        request: { ...callFields.request, service_tier: "auto" },
        actualServiceTier: "default",
        usageMetadata: { requestedServiceTier: tier as never, actualServiceTier: tier as never },
      });

      expect(body).toMatchObject({ requestedServiceTier: "auto", actualServiceTier: "default" });
    },
  );

  it("sends no requested tier when the request sets it to null and keeps the served tier", async () => {
    const body = await sentBody({
      ...callFields,
      request: { ...callFields.request, service_tier: null },
      actualServiceTier: "flex",
    });

    expect(body.actualServiceTier).toBe("flex");
    expect(body).not.toHaveProperty("requestedServiceTier");
  });
});

describe("buildLiteLLMEnforcementCriteria provider", () => {
  const providerIs = (value: string) => [
    { dimension: "PROVIDER", operator: "IS", value, values: [] },
  ];

  it.each([
    ["gemini/gemini-2.5-flash", "Google", true],
    ["vertex_ai/gemini-2.5-flash", "Google", true],
    ["azure/gpt-4o", "Azure", true],
    ["mistral-large-latest", "Mistral", true],
    ["mistral-large-latest", "Together AI", false],
    ["bedrock/anthropic.claude-3-5-sonnet-20241022-v2:0", "AWS", true],
    ["bedrock/anthropic.claude-3-5-sonnet-20241022-v2:0", "Anthropic", false],
  ])("a PROVIDER IS rule on %s with %s covers it: %s", async (model, provider, covered) => {
    const { buildLiteLLMEnforcementCriteria } = await import("../../../src/litellm/tracking");
    const { ruleCovers } = await import("../../../src/_core/enforcement/filters");

    expect(
      ruleCovers(providerIs(provider), buildLiteLLMEnforcementCriteria(undefined, model)),
    ).toBe(covered);
  });

  it.each([
    ["gemini/gemini-2.5-flash", "Google", "GOOGLE"],
    ["vertex_ai/gemini-2.5-flash", "Google", "GOOGLE_VERTEX_AI"],
    ["azure/gpt-4o", "Azure", "AZURE"],
    ["mistral-large-latest", "Mistral", "MISTRAL"],
    ["bedrock/anthropic.claude-3-5-sonnet-20241022-v2:0", "AWS", "ANTHROPIC"],
  ])(
    "records %s with the provider %s the enforcement gate resolves and source %s",
    async (model, provider, source) => {
      const mockFetch = createMockFetch();
      global.fetch = mockFetch;
      const { buildLiteLLMEnforcementCriteria } = await import("../../../src/litellm/tracking");

      await sendReveniumMetrics({ ...baseMetrics, model });

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.provider).toBe(provider);
      expect(body.modelSource).toBe(source);
      expect(buildLiteLLMEnforcementCriteria(undefined, model).provider).toBe(body.provider);
    },
  );
});
