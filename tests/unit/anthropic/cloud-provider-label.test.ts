import type {
  AnthropicClientFactory,
  AnthropicClientSource,
  MeteringResult,
} from "../../helpers/anthropic-metering";
import {
  DIRECT_BASE_URL,
  REQUEST,
  createAnthropicTrackingData,
  differingKeys,
  jsonResponse,
  setupAnthropicMetering,
} from "../../helpers/anthropic-metering";
import type { EnforcementRule } from "../../../src/_core/enforcement/cache";
import type { AnthropicTrackingData } from "../../../src/anthropic/middleware";
import {
  createReveniumConfig,
  installRoutingFetch,
  REVENIUM_BASE_URL,
  settle,
  waitForMetering,
} from "../../helpers/fixtures";

const BEDROCK_BASE_URL = "https://bedrock-runtime.us-east-1.amazonaws.com";
const VERTEX_BASE_URL = "https://us-east5-aiplatform.googleapis.com/v1";
const GOOGLE_CLOUD_BASE_URL =
  "https://claude.googleapis.com/v1/projects/test-project/locations/global/workspaces/test-workspace";

const CLOUD_BASE_URLS: [string, string][] = [
  [BEDROCK_BASE_URL, "AWS"],
  [VERTEX_BASE_URL, "Google"],
  [GOOGLE_CLOUD_BASE_URL, "Google"],
];

const CLOUD_MODEL_HOSTS: [string, string][] = [
  [BEDROCK_BASE_URL, "bedrock"],
  [VERTEX_BASE_URL, "vertex"],
];

const createBedrockClient: AnthropicClientFactory = async () => {
  const { AnthropicBedrock } = await import("@anthropic-ai/bedrock-sdk");
  return new AnthropicBedrock({
    awsRegion: "us-east-1",
    awsAccessKey: "test-access-key",
    awsSecretKey: "test-secret-key",
  }) as never;
};

const createVertexClient =
  (region: string): AnthropicClientFactory =>
  async () => {
    const { AnthropicVertex } = await import("@anthropic-ai/vertex-sdk");
    return new AnthropicVertex({
      region,
      projectId: "test-project",
      authClient: { getRequestHeaders: async () => new Headers() } as never,
    }) as never;
  };

const CLOUD_CLIENTS: [string, string, AnthropicClientFactory][] = [
  ["AnthropicBedrock", "AWS", createBedrockClient],
  ["AnthropicVertex", "Google", createVertexClient("us-east5")],
  ["AnthropicVertex region us", "Google", createVertexClient("us")],
  ["AnthropicVertex region eu", "Google", createVertexClient("eu")],
];

const harness = setupAnthropicMetering();

const VERTEX_CALLS: [string, (client: AnthropicClientSource) => Promise<MeteringResult>][] = [
  ["messages.create with stream", harness.meterStreamingCreate],
  ["messages.stream", harness.meterStreamHelper],
  ["beta.messages.create", harness.meterBetaCall],
];

describe("messages.create", () => {
  it.each(CLOUD_BASE_URLS)("labels %s as %s exactly once", async (baseUrl, provider) => {
    const { body, bodies } = await harness.meterNonStreamingCall(baseUrl);

    expect(body).toMatchObject({ provider, modelSource: "ANTHROPIC" });
    expect(bodies).toHaveLength(1);
  });
});

describe("messages.create with stream", () => {
  it.each(CLOUD_BASE_URLS)("labels %s as %s exactly once", async (baseUrl, provider) => {
    const { body, bodies } = await harness.meterStreamingCreate(baseUrl);

    expect(body).toMatchObject({ provider, modelSource: "ANTHROPIC" });
    expect(bodies).toHaveLength(1);
  });
});

describe("messages.stream", () => {
  it.each(CLOUD_BASE_URLS)("labels %s as %s exactly once", async (baseUrl, provider) => {
    const { body, bodies } = await harness.meterStreamHelper(baseUrl);

    expect(body).toMatchObject({ provider, modelSource: "ANTHROPIC" });
    expect(bodies).toHaveLength(1);
  });
});

describe("beta.messages.create", () => {
  it.each(CLOUD_BASE_URLS)("labels %s as %s exactly once", async (baseUrl, provider) => {
    const { body, bodies } = await harness.meterBetaCall(baseUrl);

    expect(body).toMatchObject({ provider, modelSource: "ANTHROPIC" });
    expect(bodies).toHaveLength(1);
  });
});

describe("cloud SDK clients", () => {
  it.each(CLOUD_CLIENTS)("meters %s calls as %s exactly once", async (_name, provider, factory) => {
    const { body, bodies } = await harness.meterNonStreamingCall(factory);

    expect(body).toMatchObject({ provider, modelSource: "ANTHROPIC" });
    expect(bodies).toHaveLength(1);
  });

  it.each(VERTEX_CALLS)(
    "meters AnthropicVertex %s as Google exactly once",
    async (_surface, meter) => {
      const { body, bodies } = await meter(createVertexClient("us-east5"));

      expect(body).toMatchObject({ provider: "Google", modelSource: "ANTHROPIC" });
      expect(bodies).toHaveLength(1);
    },
  );

  it.each(CLOUD_CLIENTS)(
    "resolves withResponse on %s and meters it as %s exactly once",
    async (_name, provider, factory) => {
      const bodies = installRoutingFetch(jsonResponse);
      const client = await factory();

      const { data, response } = await client.messages.create(REQUEST as never).withResponse();

      expect(data.id).toBe("msg_01");
      expect(response.status).toBe(200);
      expect(await waitForMetering(bodies)).toMatchObject({ provider, modelSource: "ANTHROPIC" });
      await settle();
      expect(bodies).toHaveLength(1);
    },
  );

  it("meters an AnthropicBedrock call the caller already aborted once as cancelled", async () => {
    const bodies = installRoutingFetch(jsonResponse);
    const client = await createBedrockClient();
    const controller = new AbortController();
    controller.abort();

    await expect(
      client.messages.create(REQUEST as never, { signal: controller.signal }),
    ).rejects.toThrow();

    expect(await waitForMetering(bodies)).toMatchObject({
      provider: "AWS",
      stopReason: "CANCELLED",
    });
    await settle();
    expect(bodies).toHaveLength(1);
  });
});

describe("model host", () => {
  it.each(CLOUD_MODEL_HOSTS)("sends %s calls with model host %s", async (baseUrl, modelHost) => {
    const { body } = await harness.meterNonStreamingCall(baseUrl);

    expect(body.modelHost).toBe(modelHost);
  });

  it("sends Google Cloud (Anthropic managed) calls with no model host", async () => {
    const { body } = await harness.meterNonStreamingCall(GOOGLE_CLOUD_BASE_URL);

    expect(body.provider).toBe("Google");
    expect(body).not.toHaveProperty("modelHost");
  });

  it("sends the model host a manually tracked call is given, never one derived from its provider", async () => {
    const trackedCalls: Partial<AnthropicTrackingData>[] = [
      { provider: "Google", modelHost: "vertex" },
      { provider: "AWS" },
    ];
    const bodies = installRoutingFetch(jsonResponse);

    for (const callFields of trackedCalls) {
      await harness.trackUsageAsync(createAnthropicTrackingData(callFields));
    }

    await settle();
    expect(bodies.map(({ provider, modelHost }) => ({ provider, modelHost }))).toEqual([
      { provider: "Google", modelHost: "vertex" },
      { provider: "AWS", modelHost: undefined },
    ]);
  });

  it("sends AnthropicBedrock client calls with the Bedrock model host", async () => {
    const { body } = await harness.meterNonStreamingCall(createBedrockClient);

    expect(body).toMatchObject({ provider: "AWS", modelHost: "bedrock" });
  });
});

describe("payload parity", () => {
  it("differs from a direct call only by provider and model host", async () => {
    jest.useFakeTimers({
      doNotFake: ["setImmediate", "nextTick", "queueMicrotask"],
      now: new Date("2026-01-01T00:00:00.000Z"),
    });

    try {
      const { transactionId: bedrockTransactionId, ...bedrockBody } = (
        await harness.meterNonStreamingCall(BEDROCK_BASE_URL)
      ).body;
      const { transactionId: directTransactionId, ...directBody } = (
        await harness.meterNonStreamingCall(DIRECT_BASE_URL)
      ).body;

      expect(bedrockTransactionId).not.toEqual(directTransactionId);
      expect(differingKeys(bedrockBody, directBody)).toEqual(["modelHost", "provider"]);
      expect(bedrockBody).toMatchObject({ provider: "AWS", modelHost: "bedrock" });
      expect(directBody.provider).toBe("Anthropic");
      expect(directBody).not.toHaveProperty("modelHost");
    } finally {
      jest.useRealTimers();
    }
  });

  it("differs from a direct call only by provider on Google Cloud (Anthropic managed)", async () => {
    jest.useFakeTimers({
      doNotFake: ["setImmediate", "nextTick", "queueMicrotask"],
      now: new Date("2026-01-01T00:00:00.000Z"),
    });

    try {
      const { transactionId: googleCloudTransactionId, ...googleCloudBody } = (
        await harness.meterNonStreamingCall(GOOGLE_CLOUD_BASE_URL)
      ).body;
      const { transactionId: directTransactionId, ...directBody } = (
        await harness.meterNonStreamingCall(DIRECT_BASE_URL)
      ).body;

      expect(googleCloudTransactionId).not.toEqual(directTransactionId);
      expect(differingKeys(googleCloudBody, directBody)).toEqual(["provider"]);
      expect(googleCloudBody.provider).toBe("Google");
      expect(directBody.provider).toBe("Anthropic");
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("cost control filtered by the Google provider", () => {
  const breachedGoogleRule: EnforcementRule = {
    ruleId: 401,
    threshold: 10,
    currentValue: 42.5,
    periodType: "DAILY",
    action: "BLOCK",
    breached: true,
    shadowMode: false,
    filters: [{ dimension: "PROVIDER", operator: "IS", value: "google", values: [] }],
  };

  async function seedBreachedGoogleRule(): Promise<void> {
    const manager = await import("../../../src/_core/config/manager");
    const { setRules, emptyEnforcementSnapshot } =
      await import("../../../src/_core/enforcement/cache");
    const { ruleScopeOf } = await import("../../../src/_core/enforcement/engine");
    manager.setConfig(
      createReveniumConfig({ reveniumBaseUrl: REVENIUM_BASE_URL, reveniumTeamId: "team-1" }),
    );
    setRules(ruleScopeOf(manager.getConfig())!.key, {
      ...emptyEnforcementSnapshot(),
      rules: [breachedGoogleRule],
    });
  }

  it("refuses a Google Cloud (Anthropic managed) call before the provider is called and lets the same call through on the direct Anthropic API", async () => {
    await seedBreachedGoogleRule();
    const { CostLimitExceeded } = await import("../../../src/_core/resilience/error-handler");
    const providerResponse = jest.fn((_url: string, _init?: RequestInit) => jsonResponse());
    const bodies = installRoutingFetch(providerResponse);

    await expect(
      harness.createClient(GOOGLE_CLOUD_BASE_URL).messages.create(REQUEST as never),
    ).rejects.toBeInstanceOf(CostLimitExceeded);

    await settle();
    expect(providerResponse).not.toHaveBeenCalled();
    expect(bodies).toHaveLength(0);

    const message = await harness.createClient(DIRECT_BASE_URL).messages.create(REQUEST as never);

    expect(message.id).toBe("msg_01");
    expect(providerResponse).toHaveBeenCalledWith(
      `${DIRECT_BASE_URL}/v1/messages`,
      expect.anything(),
    );
    expect(await waitForMetering(bodies)).toMatchObject({ provider: "Anthropic" });
    await settle();
  });
});
