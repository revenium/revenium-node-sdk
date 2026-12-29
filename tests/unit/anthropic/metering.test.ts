import {
  DIRECT_BASE_URL,
  REQUEST,
  createAnthropicTrackingData,
  jsonResponse,
  jsonResponseWithUsage,
  setupAnthropicMetering,
  sseResponse,
  sseResponseWithUsage,
  useReveniumConfig,
} from "../../helpers/anthropic-metering";
import {
  REVENIUM_BASE_URL,
  captureUnhandledRejections,
  createJsonResponse,
  drain,
  installRoutingFetch,
  settle,
  waitForMetering,
  type MeteringBody,
} from "../../helpers/fixtures";
import type { Logger } from "../../../src/_core/types";
import { CIRCUIT_BREAKER_CONFIG } from "../../../src/_core/constants";

const harness = setupAnthropicMetering();

const INFERENCE_GEO_USAGE = { inference_geo: "us" };
const BEDROCK_BASE_URL = "https://bedrock-runtime.us-east-1.amazonaws.com";

describe("Anthropic call fields on the metered record", () => {
  it("sends the request temperature and the response inference geography", async () => {
    const bodies = installRoutingFetch(jsonResponseWithUsage(INFERENCE_GEO_USAGE));

    await harness
      .createClient(DIRECT_BASE_URL)
      .messages.create({ ...REQUEST, temperature: 0.3 } as never);

    expect(await waitForMetering(bodies)).toMatchObject({ temperature: 0.3, inferenceGeo: "us" });
  });

  it("sends the inference geography a stream reports in its message start", async () => {
    const bodies = installRoutingFetch(sseResponseWithUsage(INFERENCE_GEO_USAGE));

    await drain(
      (await harness.createClient(DIRECT_BASE_URL).messages.create({
        ...REQUEST,
        temperature: 0,
        stream: true,
      } as never)) as unknown as AsyncIterable<unknown>,
    );

    expect(await waitForMetering(bodies)).toMatchObject({ temperature: 0, inferenceGeo: "us" });
  });

  it.each([null, ""])(
    "sends the request temperature and no geography when the call reports %p as geography",
    async (geo) => {
      const bodies = installRoutingFetch(jsonResponseWithUsage({ inference_geo: geo }));

      await harness
        .createClient(DIRECT_BASE_URL)
        .messages.create({ ...REQUEST, temperature: 0.3 } as never);

      const body = await waitForMetering(bodies);
      expect(body.temperature).toBe(0.3);
      expect(body).not.toHaveProperty("inferenceGeo");
    },
  );

  it.each([
    [
      { temperature: 0.2, inferenceGeo: "eu" },
      { temperature: 0.2, inferenceGeo: "eu" },
    ],
    [{ temperature: Number.NaN, inferenceGeo: "us-east-1-datacenter" }, {}],
    [{ temperature: 0.2, inferenceGeo: "" }, { temperature: 0.2 }],
  ])(
    "sends only the temperature and geography the API accepts from a manually tracked call %p",
    async (callFields, expected) => {
      const bodies = installRoutingFetch(jsonResponseWithUsage({}));

      await harness.trackUsageAsync(createAnthropicTrackingData(callFields));

      const body = await waitForMetering(bodies);
      expect({ temperature: body.temperature, inferenceGeo: body.inferenceGeo }).toEqual(expected);
    },
  );

  it("lets the caller's usage metadata win over the model host and geography read from the call", async () => {
    const bodies = installRoutingFetch(jsonResponseWithUsage(INFERENCE_GEO_USAGE));

    await harness.createClient(BEDROCK_BASE_URL).messages.create({
      ...REQUEST,
      usageMetadata: { modelHost: "self_hosted", inferenceGeo: "eu" },
    } as never);

    expect(await waitForMetering(bodies)).toMatchObject({
      provider: "AWS",
      modelHost: "self_hosted",
      inferenceGeo: "eu",
    });
  });

  it("sends the tier the request asked for and the tier the response was served at", async () => {
    const bodies = installRoutingFetch(jsonResponseWithUsage({ service_tier: "priority" }));

    await harness
      .createClient(DIRECT_BASE_URL)
      .messages.create({ ...REQUEST, service_tier: "auto" } as never);

    expect(await waitForMetering(bodies)).toMatchObject({
      requestedServiceTier: "auto",
      actualServiceTier: "priority",
    });
  });

  it("keeps the tier a stream reports only in its message start", async () => {
    const bodies = installRoutingFetch(sseResponseWithUsage({ service_tier: "priority" }));

    await drain(
      (await harness.createClient(DIRECT_BASE_URL).messages.create({
        ...REQUEST,
        stream: true,
      } as never)) as unknown as AsyncIterable<unknown>,
    );

    const body = await waitForMetering(bodies);
    expect(body.actualServiceTier).toBe("priority");
    expect(body).not.toHaveProperty("requestedServiceTier");
  });

  it("sends the tier a streamed request asked for next to the tier the stream was served at", async () => {
    const bodies = installRoutingFetch(sseResponseWithUsage({ service_tier: "standard" }));

    await drain(
      (await harness.createClient(DIRECT_BASE_URL).messages.create({
        ...REQUEST,
        service_tier: "standard_only",
        stream: true,
      } as never)) as unknown as AsyncIterable<unknown>,
    );

    expect(await waitForMetering(bodies)).toMatchObject({
      requestedServiceTier: "standard_only",
      actualServiceTier: "standard",
      isStreamed: true,
    });
  });

  it("leaves out an empty tier from a manually tracked call and keeps a filled one", async () => {
    const bodies = installRoutingFetch(jsonResponseWithUsage({}));

    await harness.trackUsageAsync(
      createAnthropicTrackingData({
        requestId: "req-anthropic-tier",
        requestedServiceTier: "",
        actualServiceTier: "standard_only",
      }),
    );

    const body = await waitForMetering(bodies);
    expect(body.actualServiceTier).toBe("standard_only");
    expect(body).not.toHaveProperty("requestedServiceTier");
  });
});

function rateLimited(): Response {
  const response = createJsonResponse(
    {
      type: "error",
      error: { type: "rate_limit_error", message: "Number of request tokens exceeded" },
    },
    429,
  );
  response.headers.set("x-should-retry", "false");
  return response;
}

describe("Anthropic messages the provider refuses", () => {
  it("sends the status code and the provider's reason when a message is rate limited", async () => {
    const bodies = installRoutingFetch(rateLimited);

    await expect(
      harness.createClient(DIRECT_BASE_URL).messages.create(REQUEST as never),
    ).rejects.toMatchObject({ status: 429 });

    const body = await waitForMetering(bodies);
    expect(body).toMatchObject({
      stopReason: "ERROR",
      errorCode: 429,
      errorReason: expect.stringContaining("Number of request tokens exceeded"),
    });
    expect(body).not.toHaveProperty("billingSkipped");
  });

  it("sends neither an error code nor an error reason for a successful message", async () => {
    const bodies = installRoutingFetch(jsonResponseWithUsage({}));

    await harness.createClient(DIRECT_BASE_URL).messages.create(REQUEST as never);

    const body = await waitForMetering(bodies);
    expect(body).toMatchObject({ stopReason: "END", inputTokenCount: 10 });
    expect(body).not.toHaveProperty("errorCode");
    expect(body).not.toHaveProperty("errorReason");
  });
});

const SCHEMA_ENFORCEMENT_FAILED = "schema_enforcement_failed";

const REPORTED_USAGE = {
  cache_creation_input_tokens: 25,
  cache_read_input_tokens: 15,
  output_tokens_details: { thinking_tokens: 3 },
};

const REPORTED_TOKEN_COUNTS = {
  inputTokenCount: 10,
  outputTokenCount: 5,
  cacheCreationTokenCount: 25,
  cacheReadTokenCount: 15,
  reasoningTokenCount: 3,
};

type AnthropicClient = ReturnType<typeof harness.createClient>;

async function installSpyLogger(): Promise<jest.Mocked<Logger>> {
  const { setLogger } = await import("../../../src/_core/config/manager");
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  setLogger(logger);
  return logger;
}

describe("Anthropic calls stopped because the output broke the requested schema", () => {
  let logger: jest.Mocked<Logger>;

  beforeEach(async () => {
    logger = await installSpyLogger();
  });

  it.each<[string, () => Response, (client: AnthropicClient) => Promise<unknown>]>([
    [
      "messages.create",
      jsonResponseWithUsage(REPORTED_USAGE, SCHEMA_ENFORCEMENT_FAILED),
      (client) => client.messages.create(REQUEST as never),
    ],
    [
      "messages.create with stream: true",
      sseResponseWithUsage(REPORTED_USAGE, SCHEMA_ENFORCEMENT_FAILED),
      async (client) =>
        drain(
          (await client.messages.create({
            ...REQUEST,
            stream: true,
          } as never)) as unknown as AsyncIterable<unknown>,
        ),
    ],
    [
      "messages.stream",
      sseResponseWithUsage(REPORTED_USAGE, SCHEMA_ENFORCEMENT_FAILED),
      (client) =>
        drain(client.messages.stream(REQUEST as never) as unknown as AsyncIterable<unknown>),
    ],
    [
      "beta.messages.create",
      jsonResponseWithUsage(REPORTED_USAGE, SCHEMA_ENFORCEMENT_FAILED),
      (client) => client.beta.messages.create(REQUEST as never),
    ],
  ])(
    "records %s as ERROR with the reported tokens and no unknown stop reason warning",
    async (_path, providerResponse, call) => {
      const bodies = installRoutingFetch(providerResponse);

      await call(harness.createClient(DIRECT_BASE_URL));

      expect(await waitForMetering(bodies)).toMatchObject({
        stopReason: "ERROR",
        ...REPORTED_TOKEN_COUNTS,
      });
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("Unknown stop reason"));
    },
  );
});

const SERVER_TIMEOUT = "server_timeout";

describe("Anthropic beta calls stopped at the server timeout", () => {
  let logger: jest.Mocked<Logger>;

  beforeEach(async () => {
    logger = await installSpyLogger();
  });

  it.each<[string, boolean, () => Response, (client: AnthropicClient) => Promise<unknown>]>([
    [
      "beta.messages.create",
      false,
      jsonResponseWithUsage(REPORTED_USAGE, SERVER_TIMEOUT),
      (client) => client.beta.messages.create(REQUEST as never),
    ],
    [
      "beta.messages.create with stream: true",
      true,
      sseResponseWithUsage(REPORTED_USAGE, SERVER_TIMEOUT),
      async (client) =>
        drain(
          (await client.beta.messages.create({
            ...REQUEST,
            stream: true,
          } as never)) as unknown as AsyncIterable<unknown>,
        ),
    ],
    [
      "beta.messages.stream",
      true,
      sseResponseWithUsage(REPORTED_USAGE, SERVER_TIMEOUT),
      (client) =>
        drain(client.beta.messages.stream(REQUEST as never) as unknown as AsyncIterable<unknown>),
    ],
  ])(
    "records %s once as TIMEOUT with the reported tokens and no unknown stop reason warning",
    async (_path, isStreamed, providerResponse, call) => {
      const bodies = installRoutingFetch(providerResponse);

      await call(harness.createClient(DIRECT_BASE_URL));

      expect(await waitForMetering(bodies)).toMatchObject({
        stopReason: "TIMEOUT",
        isStreamed,
        ...REPORTED_TOKEN_COUNTS,
      });
      await settle();
      expect(bodies).toHaveLength(1);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("Unknown stop reason"));
    },
  );
});

interface MeteredCallPath {
  providerResponse: () => Response;
  call(messages: any): Promise<void>;
}

const NON_STREAMING_CREATE: MeteredCallPath = {
  providerResponse: jsonResponse,
  call: async (messages) => {
    await expect(messages.create(REQUEST)).resolves.toMatchObject({ id: "msg_01" });
  },
};

const METERED_CALL_PATHS: [string, MeteredCallPath][] = [
  ["a non-streaming create", NON_STREAMING_CREATE],
  [
    "a drained streaming create",
    {
      providerResponse: sseResponse,
      call: async (messages) => {
        await drain(await messages.create({ ...REQUEST, stream: true }));
      },
    },
  ],
  [
    "a create the provider rate limits",
    {
      providerResponse: rateLimited,
      call: async (messages) => {
        await expect(messages.create(REQUEST)).rejects.toMatchObject({ status: 429 });
      },
    },
  ],
];

function unreachableRevenium(): Response {
  throw new TypeError("fetch failed");
}

function refusedRecord(): Response {
  return createJsonResponse({ message: "invalid record" }, 400);
}

function unavailableRevenium(): Response {
  return createJsonResponse({ message: "service unavailable" }, 503);
}

function installFailingMeteringFetch(
  providerResponse: () => Response,
  meteringResponse: () => Response,
): MeteringBody[] {
  const meteringBodies: MeteringBody[] = [];
  global.fetch = jest.fn(async (url: unknown, init?: RequestInit) => {
    if (!String(url).startsWith(REVENIUM_BASE_URL)) return providerResponse();
    meteringBodies.push(JSON.parse(String(init?.body)));
    return meteringResponse();
  }) as unknown as typeof fetch;
  return meteringBodies;
}

describe("Anthropic metering failures", () => {
  let logger: jest.Mocked<Logger>;

  async function useFailSilent(failSilent: boolean): Promise<void> {
    await useReveniumConfig({ failSilent, maxRetries: 0 });
  }

  async function bufferedRecordCount(): Promise<number> {
    const { getBufferStats } = await import("../../../src/_core/metering/buffer");
    return getBufferStats().size;
  }

  async function meterThroughFailingRevenium(
    { providerResponse, call }: MeteredCallPath,
    meteringResponse: () => Response,
  ): Promise<unknown[]> {
    const bodies = installFailingMeteringFetch(providerResponse, meteringResponse);
    return captureUnhandledRejections(async () => {
      await call(harness.createClient(DIRECT_BASE_URL).messages);
      await waitForMetering(bodies);
    });
  }

  beforeEach(async () => {
    const { setLogger } = await import("../../../src/_core/config/manager");
    logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    setLogger(logger);
  });

  afterEach(async () => {
    const { resetMeteringBuffer } = await import("../../../src/_core/metering/buffer");
    resetMeteringBuffer();
  });

  it("buffers the record with a warning and leaves no unhandled rejection when Revenium is unreachable after a create", async () => {
    await useFailSilent(false);

    const unhandled = await meterThroughFailingRevenium(NON_STREAMING_CREATE, unreachableRevenium);

    expect(unhandled).toEqual([]);
    expect(await bufferedRecordCount()).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "Anthropic tracking record buffered for retry",
      expect.objectContaining({ error: "fetch failed" }),
    );
    expect(logger.error).not.toHaveBeenCalledWith("Anthropic tracking failed", expect.anything());
  });

  it.each(METERED_CALL_PATHS)(
    "logs an error and leaves no unhandled rejection when Revenium refuses the record of %s",
    async (_path, callPath) => {
      await useFailSilent(false);

      const unhandled = await meterThroughFailingRevenium(callPath, refusedRecord);

      expect(unhandled).toEqual([]);
      expect(logger.error).toHaveBeenCalledWith(
        "Anthropic tracking failed",
        expect.objectContaining({ error: expect.stringContaining("400") }),
      );
    },
  );

  it("warns on a refused record with failSilent on and logs the same refusal as an error with failSilent off, leaving no unhandled rejection either way", async () => {
    await useFailSilent(true);

    const unhandledWhenSilent = await meterThroughFailingRevenium(
      NON_STREAMING_CREATE,
      refusedRecord,
    );

    expect(unhandledWhenSilent).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      "Anthropic tracking failed",
      expect.objectContaining({ error: expect.stringContaining("400") }),
    );
    expect(logger.error).not.toHaveBeenCalledWith("Anthropic tracking failed", expect.anything());

    await useFailSilent(false);

    const unhandledWhenReported = await meterThroughFailingRevenium(
      NON_STREAMING_CREATE,
      refusedRecord,
    );

    expect(unhandledWhenReported).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith(
      "Anthropic tracking failed",
      expect.objectContaining({ error: expect.stringContaining("400") }),
    );
  });

  it("logs an error and leaves no unhandled rejection when Revenium refuses a trackAnthropicCall record", async () => {
    const { trackAnthropicCall } = await import("../../../src/anthropic/index");
    await useFailSilent(false);
    const bodies = installFailingMeteringFetch(jsonResponse, refusedRecord);

    const unhandled = await captureUnhandledRejections(async () => {
      trackAnthropicCall(createAnthropicTrackingData());
      await waitForMetering(bodies);
    });

    expect(unhandled).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith(
      "Anthropic tracking failed",
      expect.objectContaining({ requestId: "req-anthropic-manual" }),
    );
  });

  it("logs an error and returns normally from trackAnthropicCall when the response prompts cannot be read, while a readable response still records its prompts", async () => {
    const { trackAnthropicCall } = await import("../../../src/anthropic/index");
    await useFailSilent(false);
    const bodies = installFailingMeteringFetch(jsonResponse, jsonResponse);
    const withPrompts = (response: unknown) =>
      createAnthropicTrackingData({
        metadata: { capturePrompts: true },
        requestBody: REQUEST,
        response,
      });

    const unhandled = await captureUnhandledRejections(async () => {
      expect(() => trackAnthropicCall(withPrompts({ content: "not a block list" }))).not.toThrow();
      trackAnthropicCall(withPrompts({ content: [{ type: "text", text: "Hello" }] }));
      await waitForMetering(bodies);
    });

    expect(unhandled).toEqual([]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ outputResponse: "Hello" });
    expect(logger.error).toHaveBeenCalledWith(
      "Anthropic tracking failed",
      expect.objectContaining({ error: expect.stringContaining("map") }),
    );
  });

  it.each([
    ["Revenium is unreachable", unreachableRevenium, "fetch failed"],
    ["Revenium answers 503", unavailableRevenium, expect.stringContaining("503")],
  ])(
    "resolves a direct trackUsageAsync once the record is buffered after %s",
    async (_failure, meteringResponse, expectedError) => {
      await useFailSilent(false);
      installFailingMeteringFetch(jsonResponse, meteringResponse);

      await expect(harness.trackUsageAsync(createAnthropicTrackingData())).resolves.toBeUndefined();

      expect(await bufferedRecordCount()).toBe(1);
      expect(logger.warn).toHaveBeenCalledWith(
        "Anthropic tracking record buffered for retry",
        expect.objectContaining({ error: expectedError }),
      );
      expect(logger.error).not.toHaveBeenCalledWith("Anthropic tracking failed", expect.anything());
    },
  );

  it("resolves a direct trackUsageAsync once the record is buffered while the metering circuit breaker is open", async () => {
    const { executeWithMeteringCircuitBreaker } =
      await import("../../../src/_core/resilience/circuit-breaker");
    await useFailSilent(false);
    await Promise.allSettled(
      Array.from({ length: CIRCUIT_BREAKER_CONFIG.FAILURE_THRESHOLD }, () =>
        executeWithMeteringCircuitBreaker(async () => unreachableRevenium()),
      ),
    );
    const meteringBodies = installFailingMeteringFetch(jsonResponse, unreachableRevenium);

    await expect(harness.trackUsageAsync(createAnthropicTrackingData())).resolves.toBeUndefined();

    expect(meteringBodies).toEqual([]);
    expect(await bufferedRecordCount()).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "Anthropic tracking record buffered for retry",
      expect.objectContaining({ error: expect.stringContaining("Circuit breaker is OPEN") }),
    );
    expect(logger.error).not.toHaveBeenCalledWith("Anthropic tracking failed", expect.anything());
  });

  it("rejects a direct trackUsageAsync with the HTTP error and logs an error when Revenium refuses the record", async () => {
    await useFailSilent(false);
    installFailingMeteringFetch(jsonResponse, refusedRecord);

    await expect(harness.trackUsageAsync(createAnthropicTrackingData())).rejects.toMatchObject({
      status: 400,
    });

    expect(logger.error).toHaveBeenCalledWith("Anthropic tracking failed", {
      error: expect.stringContaining("400"),
      requestId: "req-anthropic-manual",
    });
  });

  it("rejects a direct trackUsageAsync and logs an error, without claiming a buffered record, when the record cannot be serialized", async () => {
    await useFailSilent(false);
    installFailingMeteringFetch(jsonResponse, jsonResponse);
    const unserializable = createAnthropicTrackingData({
      metadata: { retryNumber: BigInt(1) as unknown as number },
    });

    await expect(harness.trackUsageAsync(unserializable)).rejects.toBeInstanceOf(TypeError);

    expect(await bufferedRecordCount()).toBe(0);
    expect(logger.warn).not.toHaveBeenCalledWith(
      "Anthropic tracking record buffered for retry",
      expect.anything(),
    );
    expect(logger.error).toHaveBeenCalledWith(
      "Anthropic tracking failed",
      expect.objectContaining({ error: expect.stringContaining("BigInt") }),
    );
  });
});
