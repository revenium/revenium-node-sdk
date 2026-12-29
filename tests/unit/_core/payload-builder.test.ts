import {
  buildPayload,
  buildImagePayload,
  buildAudioPayload,
  buildVideoPayload,
  PayloadParams,
  type VideoPayloadExtra,
} from "../../../src/_core/metering/payload-builder";
import {
  readInferenceGeo,
  readPriorityTier,
  readServiceTier,
  readTemperature,
} from "../../../src/_core/metering/provider-call-fields";
import {
  AUDIO_OPERATION_SUBTYPES,
  IMAGE_OPERATION_SUBTYPES,
  VIDEO_OPERATION_SUBTYPES,
  type ImageOperationSubtype,
  type VideoOperationSubtype,
} from "../../../src/_core/metering/operation-subtype";
import { createMockFetch } from "../../helpers/fixtures";
import { resetRegionCache } from "../../../src/_core/metadata/trace-fields";
import { getErrorStatus } from "../../../src/_core/resilience/error-handler";
import { defaultLogger, setLogger } from "../../../src/_core/config/manager";
import {
  Credential,
  ReveniumPayload,
  Subscriber,
  UsageMetadata,
} from "../../../src/_core/types/index";

const ENV_KEYS = [
  "REVENIUM_ENVIRONMENT",
  "REVENIUM_REGION",
  "REVENIUM_CREDENTIAL_ALIAS",
  "REVENIUM_TRACE_TYPE",
  "REVENIUM_TRACE_NAME",
  "REVENIUM_TICKET_ID",
  "REVENIUM_PARENT_TRANSACTION_ID",
  "REVENIUM_TRANSACTION_NAME",
  "REVENIUM_RETRY_NUMBER",
  "NODE_ENV",
  "DEPLOYMENT_ENV",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AZURE_REGION",
  "GCP_REGION",
  "GOOGLE_CLOUD_REGION",
];

let savedEnv: Record<string, string | undefined>;

function createParams(overrides: Partial<PayloadParams> = {}): PayloadParams {
  return {
    operationType: "CHAT",
    model: "claude-sonnet-4-20250514",
    startTime: Date.now() - 1000,
    duration: 1000,
    provider: "Anthropic",
    modelSource: "ANTHROPIC",
    middlewareSource: "revenium-anthropic-node",
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    stopReason: "end_turn",
    isStreamed: false,
    ...overrides,
  };
}

const buildImage = (
  subtype: ImageOperationSubtype,
  usageMetadata?: UsageMetadata,
  region?: string,
) =>
  buildImagePayload(
    subtype,
    { data: [{ url: "https://example.com/1.png" }] },
    { n: 1, model: "dall-e-3", size: "1024x1024" },
    Date.now() - 1000,
    1000,
    "OpenAI",
    "OPENAI",
    "revenium-openai-node",
    usageMetadata,
    { region },
  );

const buildAudio = (
  subtype: Parameters<typeof buildAudioPayload>[0],
  usageMetadata?: UsageMetadata,
) =>
  buildAudioPayload(
    subtype,
    { duration: 42 },
    { model: "whisper-1", input: "hello", voice: "alloy" },
    Date.now() - 1000,
    1000,
    "OpenAI",
    "OPENAI",
    "revenium-openai-node",
    usageMetadata,
  );

const buildVideo = (
  subtype: VideoOperationSubtype,
  usageMetadata?: UsageMetadata,
  region?: string,
) =>
  buildVideoPayload(
    subtype,
    { model: "veo-001" },
    Date.now() - 1000,
    1000,
    "Google",
    "GOOGLE_VERTEX_AI",
    "revenium-google-node",
    usageMetadata,
    { videoDurationSeconds: 8, region },
  );

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  resetRegionCache();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] !== undefined) {
      process.env[key] = savedEnv[key];
    } else {
      delete process.env[key];
    }
  }
});

describe("buildPayload precedence", () => {
  it("user-set values override env vars", async () => {
    process.env.REVENIUM_ENVIRONMENT = "from-env";
    process.env.REVENIUM_RETRY_NUMBER = "2";
    process.env.REVENIUM_PARENT_TRANSACTION_ID = "env-parent";
    process.env.REVENIUM_TRANSACTION_NAME = "env-name";
    process.env.REVENIUM_CREDENTIAL_ALIAS = "env-alias";
    process.env.REVENIUM_TRACE_TYPE = "env-trace-type";
    process.env.REVENIUM_TRACE_NAME = "env-trace-name";
    process.env.REVENIUM_TICKET_ID = "env-ticket-id";

    const params = createParams({
      usageMetadata: {
        environment: "user-production",
        retryNumber: 5,
        parentTransactionId: "user-parent-txn",
        transactionName: "user-txn-name",
        credentialAlias: "user-alias",
        traceType: "user-trace-type",
        traceName: "user-trace-name",
        ticketId: "FRONT-123",
      },
    });

    const payload = await buildPayload(params);

    expect(payload.environment).toBe("user-production");
    expect(payload.retryNumber).toBe(5);
    expect(payload.parentTransactionId).toBe("user-parent-txn");
    expect(payload.transactionName).toBe("user-txn-name");
    expect(payload.subscriber).toEqual({ credential: { name: "user-alias" } });
    expect(payload).not.toHaveProperty("credentialAlias");
    expect(payload.traceType).toBe("user-trace-type");
    expect(payload.traceName).toBe("user-trace-name");
    expect(payload.ticketId).toBe("FRONT-123");
  });

  it("keeps an unknown EMBED token count as null instead of zero", async () => {
    const params = createParams({
      operationType: "EMBED",
      usage: { prompt_tokens: null, total_tokens: null },
    });

    const payload = await buildPayload(params);

    expect(payload.inputTokenCount).toBeNull();
    expect(payload.totalTokenCount).toBeNull();
    expect(payload.outputTokenCount).toBe(0);
  });

  it("falls back to env vars when user provides no metadata", async () => {
    process.env.REVENIUM_ENVIRONMENT = "staging";
    process.env.REVENIUM_RETRY_NUMBER = "1";
    process.env.REVENIUM_CREDENTIAL_ALIAS = "env-alias";
    process.env.REVENIUM_TICKET_ID = "BACK-456";

    const params = createParams();
    const payload = await buildPayload(params);

    expect(payload.environment).toBe("staging");
    expect(payload.retryNumber).toBe(1);
    expect(payload.subscriber).toEqual({ credential: { name: "env-alias" } });
    expect(payload).not.toHaveProperty("credentialAlias");
    expect(payload.ticketId).toBe("BACK-456");
  });

  it("truncates ticketId env var exceeding 256 characters", async () => {
    process.env.REVENIUM_TICKET_ID = "A".repeat(257);

    const params = createParams();
    const payload = await buildPayload(params);

    expect(payload.ticketId).toHaveLength(256);
  });

  it("preserves retryNumber: 0 from user metadata over env var", async () => {
    process.env.REVENIUM_RETRY_NUMBER = "3";

    const params = createParams({
      usageMetadata: { retryNumber: 0 },
    });

    const payload = await buildPayload(params);

    expect(payload.retryNumber).toBe(0);
  });

  it("carries new fields to the wire payload", async () => {
    const params = createParams({
      usageMetadata: {
        operationSubtype: "function_call",
        errorReason: "schema_validation_failed",
        mediationLatency: 200,
        systemFingerprint: "fp_xyz",
        temperature: 0.3,
      },
    });

    const payload = await buildPayload(params);

    expect(payload.operationSubtype).toBe("function_call");
    expect(payload.environment).toBeUndefined();
    expect(payload.region).toBeUndefined();
  });

  const providerFields = {
    temperature: 0.2,
    systemFingerprint: "fp_p",
    inferenceGeo: "us",
    modelHost: "bedrock",
  };

  it("carries the fields read from the provider call when the caller sets none", async () => {
    const payload = await buildPayload(createParams({ providerFields }));

    expect(payload).toMatchObject(providerFields);
  });

  it("lets the caller's usage metadata win over the fields read from the provider call", async () => {
    const payload = await buildPayload(
      createParams({
        providerFields,
        usageMetadata: { temperature: 0.9, modelHost: "vertex", inferenceGeo: "eu" },
      }),
    );

    expect(payload).toMatchObject({
      temperature: 0.9,
      modelHost: "vertex",
      inferenceGeo: "eu",
      systemFingerprint: "fp_p",
    });
  });

  it("keeps a zero provider temperature over an explicit undefined caller temperature", async () => {
    const payload = await buildPayload(
      createParams({
        providerFields: { temperature: 0 },
        usageMetadata: { temperature: undefined },
      }),
    );

    expect(payload.temperature).toBe(0);
  });

  it("drops a caller inference geography the backend would reject and keeps the provider's", async () => {
    const payload = await buildPayload(
      createParams({ providerFields, usageMetadata: { inferenceGeo: "US East" } }),
    );

    expect(payload.inferenceGeo).toBe("us");
  });

  it("leaves out of the wire payload the provider fields the call did not report", async () => {
    const payload = await buildPayload(createParams({ providerFields: { temperature: 0.5 } }));
    const wirePayload = JSON.parse(JSON.stringify(payload));

    expect(wirePayload.temperature).toBe(0.5);
    expect(wirePayload).not.toHaveProperty("modelHost");
  });

  it("lets the caller's usage metadata served tier win over the tier read from the provider call", async () => {
    const payload = await buildPayload(
      createParams({
        providerFields: { requestedServiceTier: "flex", actualServiceTier: "flex" },
        usageMetadata: { actualServiceTier: "priority" },
      }),
    );

    expect(payload).toMatchObject({ requestedServiceTier: "flex", actualServiceTier: "priority" });
  });

  it.each([[""], [null]])(
    "keeps the tiers read from the provider call when usage metadata sets them to %p",
    async (tier) => {
      const payload = await buildPayload(
        createParams({
          providerFields: { requestedServiceTier: "flex", actualServiceTier: "priority" },
          usageMetadata: { requestedServiceTier: tier as never, actualServiceTier: tier as never },
        }),
      );

      expect(payload).toMatchObject({
        requestedServiceTier: "flex",
        actualServiceTier: "priority",
      });
    },
  );
});

describe("readServiceTier", () => {
  it.each([
    ["flex", "flex"],
    ["", undefined],
    [null, undefined],
    [1, undefined],
  ])("reads %p as %p", (value, expected) => {
    expect(readServiceTier(value)).toBe(expected);
  });
});

describe("readPriorityTier", () => {
  it.each([
    ["best_effort", "best_effort"],
    ["on_demand", "on_demand"],
    ["committed", "committed"],
    ["commited", undefined],
    [undefined, undefined],
  ])("reads %p as %p", (value, expected) => {
    expect(readPriorityTier(value)).toBe(expected);
  });
});

describe("readTemperature", () => {
  it.each([
    [0, 0],
    [1.2, 1.2],
    ["0.5", undefined],
    [Number.NaN, undefined],
    [null, undefined],
    [undefined, undefined],
  ])("reads %p as %p", (value, expected) => {
    expect(readTemperature(value)).toBe(expected);
  });
});

describe("readInferenceGeo", () => {
  it.each([
    ["us", "us"],
    ["us_east-1", "us_east-1"],
    ["", undefined],
    ["US East", undefined],
    ["a".repeat(17), undefined],
    [null, undefined],
    [1, undefined],
  ])("reads %p as %p", (value, expected) => {
    expect(readInferenceGeo(value)).toBe(expected);
  });
});

describe("multimodal operationSubtype", () => {
  function subtypeCases<T extends string>(
    operationType: string,
    accepted: readonly T[],
    build: (subtype: T, usageMetadata?: UsageMetadata) => ReveniumPayload,
  ) {
    return accepted.map((subtype, index) => ({
      operationType,
      subtype,
      override: accepted[(index + 1) % accepted.length],
      build: (usageMetadata?: UsageMetadata) => build(subtype, usageMetadata),
    }));
  }

  const cases = [
    ...subtypeCases("IMAGE", IMAGE_OPERATION_SUBTYPES, buildImage),
    ...subtypeCases("AUDIO", AUDIO_OPERATION_SUBTYPES, buildAudio),
    ...subtypeCases("VIDEO", VIDEO_OPERATION_SUBTYPES, buildVideo),
  ];

  it.each(cases)(
    "promotes the detected $subtype subtype to the top level of the $operationType payload",
    ({ subtype, build }) => {
      const payload = build();

      expect(payload.operationSubtype).toBe(subtype);
      expect(payload.attributes?.operationSubtype).toBeUndefined();
    },
  );

  it.each(cases)(
    "lets caller metadata override the detected $subtype subtype on $operationType",
    ({ build, override }) => {
      expect(build({ operationSubtype: override }).operationSubtype).toBe(override);
    },
  );

  it.each(cases)(
    "normalizes a caller override on $operationType for $subtype",
    ({ build, override }) => {
      expect(build({ operationSubtype: `  ${override.toUpperCase()} ` }).operationSubtype).toBe(
        override,
      );
    },
  );

  it.each(cases)(
    "keeps the detected $subtype subtype on $operationType when the override is not accepted",
    ({ subtype, build }) => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

      expect(build({ operationSubtype: "" }).operationSubtype).toBe(subtype);
      expect(build({ operationSubtype: "   " }).operationSubtype).toBe(subtype);
      expect(build({ operationSubtype: "speach" }).operationSubtype).toBe(subtype);
      expect(build({ operationSubtype: 123 as unknown as string }).operationSubtype).toBe(subtype);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain("operationSubtype");
      warn.mockRestore();
    },
  );

  it("maps the legacy audio literals to the vocabulary the metering API accepts", () => {
    expect(buildAudio("speech_synthesis").operationSubtype).toBe("tts");
    expect(buildAudio("audio_generation").operationSubtype).toBe("synthesis");
  });

  it("maps a legacy caller override the same way", () => {
    const payload = buildAudio("transcription", { operationSubtype: "speech_synthesis" });

    expect(payload.operationSubtype).toBe("tts");
    expect(payload.billingUnit).toBe("PER_CHARACTER");
  });

  it("bills a caller-corrected audio subtype by the unit that subtype implies", () => {
    const payload = buildAudio("transcription", { operationSubtype: "tts" });

    expect(payload.operationSubtype).toBe("tts");
    expect(payload.characterCount).toBe(5);
    expect(payload.durationSeconds).toBeUndefined();
    expect(payload.billingUnit).toBe("PER_CHARACTER");
  });

  it("bills a synthesis subtype per second instead of inheriting transcription billing", () => {
    const payload = buildAudio("synthesis");

    expect(payload.billingUnit).toBe("PER_SECOND");
    expect(payload.durationSeconds).toBe(42);
    expect(payload.characterCount).toBeUndefined();
  });

  it("keeps duration billing when a caller overrides an audio call without text to tts", () => {
    const payload = buildAudioPayload(
      "transcription",
      { duration: 42 },
      { model: "whisper-1" },
      Date.now() - 1000,
      1000,
      "OpenAI",
      "OPENAI",
      "revenium-openai-node",
      { operationSubtype: "tts" },
    );

    expect(payload.operationSubtype).toBe("tts");
    expect(payload.billingUnit).toBe("PER_SECOND");
    expect(payload.durationSeconds).toBe(42);
    expect(payload.characterCount).toBeUndefined();
  });

  const buildTranscription = (
    response: unknown,
    request: Record<string, unknown> = {},
    usageMetadata?: UsageMetadata,
  ) =>
    buildAudioPayload(
      "transcription",
      response,
      { model: "whisper-1", ...request },
      Date.now() - 1000,
      1000,
      "OpenAI",
      "OPENAI",
      "revenium-openai-node",
      usageMetadata,
    );

  it("bills a transcription by the seconds the provider reports in its usage object", () => {
    const payload = buildTranscription({ text: "hello", usage: { type: "duration", seconds: 2 } });

    expect(payload.billingUnit).toBe("PER_SECOND");
    expect(payload.durationSeconds).toBe(2);
    expect(payload.attributes?.actual_duration_seconds).toBe(2);
  });

  it("bills a translation by the seconds the provider reports", () => {
    const payload = buildAudioPayload(
      "translation",
      { text: "hello", usage: { type: "duration", seconds: 3 } },
      { model: "whisper-1" },
      Date.now() - 1000,
      1000,
      "OpenAI",
      "OPENAI",
      "revenium-openai-node",
    );

    expect(payload.operationSubtype).toBe("translation");
    expect(payload.billingUnit).toBe("PER_SECOND");
    expect(payload.durationSeconds).toBe(3);
  });

  it("bills a token-metered transcription by its audio input tokens", () => {
    const payload = buildTranscription({
      text: "hello",
      usage: {
        type: "tokens",
        total_tokens: 26,
        input_tokens: 19,
        input_token_details: { text_tokens: 0, audio_tokens: 19 },
        output_tokens: 7,
      },
    });

    expect(payload.billingUnit).toBe("PER_TOKEN");
    expect(payload.inputAudioTokenCount).toBe(19);
    expect(payload.inputTokenCount).toBe(19);
    expect(payload.outputTokenCount).toBe(7);
    expect(payload.totalTokenCount).toBe(26);
    expect(payload.outputAudioTokenCount).toBeUndefined();
    expect(payload.durationSeconds).toBeUndefined();
    expect(payload.attributes?.audio_token_count).toBe(19);
  });

  it.each(["tts", "speech"] as const)(
    "bills a token-metered transcription labeled %s by its audio input tokens, priced as a transcription",
    (label) => {
      const payload = buildTranscription(
        {
          text: "hello",
          usage: { type: "tokens", input_tokens: 19, input_token_details: { audio_tokens: 19 } },
        },
        {},
        { operationSubtype: label },
      );

      expect(payload.operationSubtype).toBe("transcription");
      expect(payload.billingUnit).toBe("PER_TOKEN");
      expect(payload.inputAudioTokenCount).toBe(19);
      expect(payload.characterCount).toBeUndefined();
    },
  );

  it.each([
    ["without an input token breakdown", { type: "tokens", input_tokens: 19, output_tokens: 7 }],
    [
      "reporting no audio tokens",
      {
        type: "tokens",
        input_tokens: 19,
        input_token_details: { text_tokens: 19, audio_tokens: 0 },
        output_tokens: 7,
      },
    ],
  ])("never bills text tokens at the audio token rate when usage arrives %s", (_case, usage) => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    const payload = buildTranscription({ text: "hello", usage });

    expect(payload.billingUnit).toBe("PER_SECOND");
    expect(payload.inputAudioTokenCount).toBeUndefined();
    expect(payload.inputTokenCount).toBe(19);
    expect(payload.outputTokenCount).toBe(7);
    expect(payload.totalTokenCount).toBe(26);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("warns and falls back to the response duration when the usage shape is unrecognized", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    const payload = buildTranscription({ text: "hello", duration: 9, usage: { type: "credits" } });

    expect(payload.billingUnit).toBe("PER_SECOND");
    expect(payload.durationSeconds).toBe(9);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("keeps billing a verbose_json transcription by its top-level duration", () => {
    const payload = buildTranscription(
      { text: "hello", duration: 42 },
      {
        response_format: "verbose_json",
      },
    );

    expect(payload.billingUnit).toBe("PER_SECOND");
    expect(payload.durationSeconds).toBe(42);
    expect(payload.inputTokenCount).toBeNull();
    expect(payload.inputAudioTokenCount).toBeUndefined();
  });

  it("bills a verbose_json transcription by the provider usage seconds over the response duration", () => {
    const payload = buildTranscription(
      { text: "hello", duration: 2.4, usage: { type: "duration", seconds: 3 } },
      { response_format: "verbose_json" },
    );

    expect(payload.billingUnit).toBe("PER_SECOND");
    expect(payload.durationSeconds).toBe(3);
    expect(payload.attributes?.actual_duration_seconds).toBe(3);
  });

  it("meters a plain-text transcription response without throwing", () => {
    const payload = buildTranscription("hello", { response_format: "text" });

    expect(payload.billingUnit).toBe("PER_SECOND");
    expect(payload.durationSeconds).toBe(0);
    expect(payload.inputAudioTokenCount).toBeUndefined();
    expect(payload.inputTokenCount).toBeNull();
    expect(payload.outputTokenCount).toBeNull();
  });

  it("bills a speech call by the characters the caller sent", () => {
    const payload = buildAudioPayload(
      "tts",
      {},
      { model: "gpt-4o-mini-tts", input: "twenty one characters", voice: "alloy" },
      Date.now() - 1000,
      1000,
      "OpenAI",
      "OPENAI",
      "revenium-openai-node",
    );

    expect(payload.billingUnit).toBe("PER_CHARACTER");
    expect(payload.characterCount).toBe(21);
    expect(payload.durationSeconds).toBeUndefined();
  });

  it.each([
    ["tts", "realtime"],
    ["tts", "synthesis"],
    ["speech_synthesis", "realtime"],
  ] as const)(
    "bills a %s speech call labeled %s by the characters the caller sent, priced as tts",
    (detected, label) => {
      const payload = buildAudioPayload(
        detected,
        {},
        { model: "gpt-4o-mini-tts", input: "twenty one characters", voice: "alloy" },
        Date.now() - 1000,
        1000,
        "OpenAI",
        "OPENAI",
        "revenium-openai-node",
        { operationSubtype: label },
      );

      expect(payload.operationSubtype).toBe("tts");
      expect(payload.billingUnit).toBe("PER_CHARACTER");
      expect(payload.characterCount).toBe(21);
      expect(payload.attributes?.requested_character_count).toBe(21);
      expect(payload.durationSeconds).toBeUndefined();
      expect(payload.attributes).not.toHaveProperty("actual_duration_seconds");
      expect(payload.isRealtime).toBe(label === "realtime");
    },
  );

  it("bills no seconds for a failed video and marks it as an error", () => {
    const payload = buildVideoPayload(
      "generation",
      { model: "veo-001" },
      Date.now() - 1000,
      1000,
      "Google",
      "GOOGLE_VERTEX_AI",
      "revenium-google-node",
      undefined,
      { videoDurationSeconds: 8, failure: "FAILED" },
    );

    expect(payload.stopReason).toBe("ERROR");
    expect(payload.durationSeconds).toBe(0);
    expect(payload.attributes?.video_duration_seconds).toBe(0);
  });

  it("bills the requested seconds for a successful video", () => {
    const payload = buildVideo("generation");

    expect(payload.stopReason).toBe("END");
    expect(payload.durationSeconds).toBe(8);
    expect(payload.attributes?.video_duration_seconds).toBe(8);
  });

  it("produces no image for a failed image call and marks it as an error", () => {
    const payload = buildImagePayload(
      "generation",
      { data: [{ url: "https://example.com/1.png" }] },
      { n: 1, model: "dall-e-3", size: "1024x1024" },
      Date.now() - 1000,
      1000,
      "OpenAI",
      "OPENAI",
      "revenium-openai-node",
      undefined,
      { failed: true },
    );

    expect(payload.stopReason).toBe("ERROR");
    expect(payload.actualImageCount).toBe(0);
    expect(payload.attributes?.actual_image_count).toBe(0);
  });

  it("counts the produced images for a successful image call", () => {
    const payload = buildImage("generation");

    expect(payload.stopReason).toBe("END");
    expect(payload.actualImageCount).toBe(1);
    expect(payload.attributes?.actual_image_count).toBe(1);
  });
});

describe("pricing fields at the top level", () => {
  it("prefers the size and quality the response reports over an auto request", () => {
    const payload = buildImagePayload(
      "generation",
      { data: [{ url: "https://example.com/1.png" }], size: "1536x1024", quality: "high" },
      { n: 1, model: "gpt-image-1", size: "auto", quality: "auto" },
      Date.now() - 1000,
      1000,
      "OpenAI",
      "OPENAI",
      "revenium-openai-node",
    );

    expect(payload.resolution).toBe("1536x1024");
    expect(payload.quality).toBe("high");
    expect(payload.attributes?.resolution).toBe("1536x1024");
    expect(payload.attributes?.quality).toBe("high");
  });

  it("reports resolution, quality and style top-level and in attributes for a generation", () => {
    const payload = buildImagePayload(
      "generation",
      { data: [{ url: "https://example.com/1.png" }] },
      { n: 1, model: "dall-e-3", size: "1792x1024", quality: "hd", style: "vivid" },
      Date.now() - 1000,
      1000,
      "OpenAI",
      "OPENAI",
      "revenium-openai-node",
    );

    expect(payload.resolution).toBe("1792x1024");
    expect(payload.quality).toBe("hd");
    expect(payload.style).toBe("vivid");
    expect(payload.attributes?.resolution).toBe("1792x1024");
    expect(payload.attributes?.quality).toBe("hd");
    expect(payload.attributes?.style).toBe("vivid");
  });

  it("keeps the default resolution in attributes only when the request has no size", () => {
    const payload = buildImagePayload(
      "upscale",
      { data: [{ url: "https://example.com/1.png" }] },
      { n: 1, model: "imagen-3.0-generate-002", quality: "standard" },
      Date.now() - 1000,
      1000,
      "Google",
      "GOOGLE_VERTEX_AI",
      "revenium-google-node",
    );

    expect(payload.resolution).toBeUndefined();
    expect(payload.attributes?.resolution).toBe("1024x1024");
    expect(JSON.parse(JSON.stringify(payload))).not.toHaveProperty("resolution");
  });

  it("reports resolution and quality for a failed image call", () => {
    const payload = buildImagePayload(
      "generation",
      { data: [] },
      { n: 1, model: "dall-e-3", size: "1792x1024", quality: "hd" },
      Date.now() - 1000,
      1000,
      "OpenAI",
      "OPENAI",
      "revenium-openai-node",
      undefined,
      { failed: true },
    );

    expect(payload.actualImageCount).toBe(0);
    expect(payload.resolution).toBe("1792x1024");
    expect(payload.quality).toBe("hd");
  });

  it("omits quality from the serialized body of an edit without quality", () => {
    const payload = buildImagePayload(
      "edit",
      { data: [{ url: "https://example.com/1.png" }] },
      { n: 1, model: "dall-e-2", size: "1024x1024" },
      Date.now() - 1000,
      1000,
      "OpenAI",
      "OPENAI",
      "revenium-openai-node",
    );

    expect(JSON.parse(JSON.stringify(payload))).not.toHaveProperty("quality");
  });

  it("reports video resolution top-level and leaves quality to attributes only", () => {
    const payload = buildVideoPayload(
      "generation",
      { model: "veo-001" },
      Date.now() - 1000,
      1000,
      "Google",
      "GOOGLE_VERTEX_AI",
      "revenium-google-node",
      undefined,
      { videoDurationSeconds: 8, resolution: "1080p", quality: "high" },
    );

    expect(payload.resolution).toBe("1080p");
    expect(payload.quality).toBeUndefined();
    expect(payload.attributes?.resolution).toBe("1080p");
    expect(payload.attributes?.quality).toBe("high");
  });
});

describe("video record top-level fields", () => {
  const buildVideoWith = (extra: VideoPayloadExtra) =>
    buildVideoPayload(
      "generation",
      { model: "veo-001" },
      Date.now() - 1000,
      1000,
      "Google",
      "GOOGLE_VERTEX_AI",
      "revenium-google-node",
      undefined,
      extra,
    );

  it("sends the requested length, job id, async flag and completion status at the top level of a video record", () => {
    const payload = buildVideoWith({
      videoDurationSeconds: 8,
      requestedDurationSeconds: 8,
      frameRate: 24,
      asyncJobId: "operations/op-1",
    });

    expect(payload.requestedDurationSeconds).toBe(8);
    expect(payload.videoJobId).toBe("operations/op-1");
    expect(payload.asyncOperation).toBe(true);
    expect(payload.completionStatus).toBe("SUCCESS");
    expect(payload.stopReason).toBe("END");
    expect(payload.durationSeconds).toBe(8);
  });

  it("keeps the requested length on a failed video while billing zero seconds", () => {
    const payload = buildVideoWith({
      videoDurationSeconds: 8,
      requestedDurationSeconds: 8,
      asyncJobId: "operations/op-1",
      failure: "FAILED",
    });

    expect(payload.durationSeconds).toBe(0);
    expect(payload.requestedDurationSeconds).toBe(8);
    expect(payload.completionStatus).toBe("FAILED");
    expect(payload.stopReason).toBe("ERROR");
  });

  it("marks a video whose polling timed out as a partial timeout while billing zero seconds", () => {
    const payload = buildVideoWith({
      videoDurationSeconds: 8,
      requestedDurationSeconds: 8,
      asyncJobId: "operations/op-1",
      failure: "PARTIAL_TIMEOUT",
    });

    expect(payload.durationSeconds).toBe(0);
    expect(payload.completionStatus).toBe("PARTIAL_TIMEOUT");
    expect(payload.stopReason).toBe("ERROR");
  });

  it("omits the completion status of a video whose outcome was never observed while billing zero seconds", () => {
    const payload = buildVideoWith({
      videoDurationSeconds: 8,
      requestedDurationSeconds: 8,
      asyncJobId: "operations/op-1",
      failure: "UNCONFIRMED",
    });

    expect(payload.durationSeconds).toBe(0);
    expect(payload.stopReason).toBe("ERROR");
    expect(payload.videoJobId).toBe("operations/op-1");
    expect(payload.completionStatus).toBeUndefined();
  });

  it("keeps the requested frame rate only in the attributes", () => {
    const payload = buildVideoWith({ videoDurationSeconds: 8, frameRate: 24 });

    expect(payload.attributes?.frame_rate).toBe(24);
    expect(payload).not.toHaveProperty("fps");
  });

  it("sends the priority tier at the top level of a video record and not in its attributes", () => {
    const payload = buildVideoWith({ videoDurationSeconds: 8, priorityTier: "committed" });

    expect(payload.priorityTier).toBe("committed");
    expect(payload.attributes?.service_tier).toBeUndefined();
  });

  it("sends no job id or async flag when the operation never started", () => {
    const payload = buildVideoWith({ videoDurationSeconds: 8 });

    expect(payload.videoJobId).toBeUndefined();
    expect(payload.asyncOperation).toBeUndefined();
    expect(payload.completionStatus).toBe("SUCCESS");
  });
});

describe("media payloads pick up environment defaults", () => {
  const ENV_DEFAULTS = {
    REVENIUM_ENVIRONMENT: "staging",
    REVENIUM_REGION: "us-east-1",
    REVENIUM_CREDENTIAL_ALIAS: "env-alias",
    REVENIUM_TRACE_TYPE: "env-trace-type",
    REVENIUM_TRACE_NAME: "env-trace-name",
    REVENIUM_TICKET_ID: "ENG-123",
    REVENIUM_PARENT_TRANSACTION_ID: "env-parent",
    REVENIUM_TRANSACTION_NAME: "env-name",
    REVENIUM_RETRY_NUMBER: "2",
  };

  const EXPECTED_ENV_FIELDS: Partial<ReveniumPayload> = {
    environment: "staging",
    traceType: "env-trace-type",
    traceName: "env-trace-name",
    ticketId: "ENG-123",
    parentTransactionId: "env-parent",
    transactionName: "env-name",
    retryNumber: 2,
  };

  const ENV_FIELDS = Object.keys(EXPECTED_ENV_FIELDS) as Array<keyof ReveniumPayload>;

  const pickEnvFields = (payload: ReveniumPayload) =>
    Object.fromEntries(ENV_FIELDS.map((field) => [field, payload[field]]));

  interface MediaCase {
    record: string;
    build: (usageMetadata?: UsageMetadata, region?: string) => ReveniumPayload;
  }

  const modelRegionCases: MediaCase[] = [
    {
      record: "image generation",
      build: (usageMetadata, region) => buildImage("generation", usageMetadata, region),
    },
    {
      record: "video generation",
      build: (usageMetadata, region) => buildVideo("generation", usageMetadata, region),
    },
  ];

  const mediaCases: MediaCase[] = [
    ...modelRegionCases,
    { record: "speech", build: (usageMetadata) => buildAudio("tts", usageMetadata) },
    {
      record: "transcription",
      build: (usageMetadata) => buildAudio("transcription", usageMetadata),
    },
    { record: "translation", build: (usageMetadata) => buildAudio("translation", usageMetadata) },
  ];

  beforeEach(() => {
    Object.assign(process.env, ENV_DEFAULTS);
  });

  it.each(mediaCases)(
    "fills the $record record from the environment like a chat record, without the server region",
    async ({ build }) => {
      const payload = build();
      const chatPayload = await buildPayload(createParams());

      expect(pickEnvFields(payload)).toEqual(EXPECTED_ENV_FIELDS);
      expect(pickEnvFields(payload)).toEqual(pickEnvFields(chatPayload));
      expect(payload.subscriber).toEqual({ credential: { name: "env-alias" } });
      expect(payload.subscriber).toEqual(chatPayload.subscriber);
      expect(payload).not.toHaveProperty("credentialAlias");
      expect(payload.region).toBeUndefined();
    },
  );

  it.each(mediaCases)(
    "keeps the caller's values and region on the $record record and fills the rest from the environment",
    ({ build }) => {
      const payload = build(
        { ticketId: "FRONT-1", environment: "", retryNumber: 0, region: "asia-east1" },
        "europe-west4",
      );

      expect(payload).toMatchObject({
        ticketId: "FRONT-1",
        environment: "",
        retryNumber: 0,
        region: "asia-east1",
        traceName: "env-trace-name",
      });
    },
  );

  it.each(modelRegionCases)(
    "reports the region the $record model ran in instead of the server region",
    ({ build }) => {
      expect(build(undefined, "europe-west4").region).toBe("europe-west4");
    },
  );
});

describe("audio fields at the top level", () => {
  const buildOpenAiAudio = (
    subtype: Parameters<typeof buildAudioPayload>[0],
    response: unknown,
    request: Record<string, unknown>,
  ) =>
    buildAudioPayload(
      subtype,
      response,
      request,
      Date.now() - 1000,
      1000,
      "OpenAI",
      "OPENAI",
      "revenium-openai-node",
    );

  it("reports the voice and the audio format of a speech call", () => {
    const payload = buildOpenAiAudio(
      "tts",
      {},
      { model: "gpt-4o-mini-tts", input: "hello", voice: "alloy", response_format: "opus" },
    );

    expect(payload.voice).toBe("alloy");
    expect(payload.responseFormat).toBe("opus");
    expect(payload.audioFormat).toBe("opus");
    expect(payload.isRealtime).toBe(false);
  });

  it("reports the languages of a translation without an audio format", () => {
    const payload = buildOpenAiAudio(
      "translation",
      { text: "hello", language: "pt", usage: { type: "duration", seconds: 3 } },
      { model: "whisper-1" },
    );

    expect(payload.targetLanguage).toBe("en");
    expect(payload.language).toBe("pt");
    expect(payload.responseFormat).toBe("json");
    expect(payload.audioFormat).toBeUndefined();
    expect(payload.isRealtime).toBe(false);
  });

  it("leaves out a language longer than the backend accepts and still meters the call", () => {
    const payload = buildOpenAiAudio(
      "transcription",
      { text: "bonjou", language: "haitian creole", usage: { type: "duration", seconds: 4 } },
      { model: "whisper-1", response_format: "verbose_json" },
    );

    expect(payload.language).toBeUndefined();
    expect(payload.attributes?.language).toBe("haitian creole");
    expect(payload.responseFormat).toBe("verbose_json");
    expect(payload.billingUnit).toBe("PER_SECOND");
    expect(payload.durationSeconds).toBe(4);
  });

  it("marks a call the caller declares realtime as realtime", () => {
    const payload = buildAudio("transcription", { operationSubtype: "realtime" });

    expect(payload.operationSubtype).toBe("realtime");
    expect(payload.isRealtime).toBe(true);
  });
});

describe("image fields at the top level", () => {
  const buildOpenAiImage = (
    subtype: ImageOperationSubtype,
    request: Record<string, unknown>,
    response: unknown = { data: [{ url: "https://example.com/1.png" }] },
    extra?: Parameters<typeof buildImagePayload>[9],
  ) =>
    buildImagePayload(
      subtype,
      response,
      { n: 1, model: "dall-e-3", ...request },
      Date.now() - 1000,
      1000,
      "OpenAI",
      "OPENAI",
      "revenium-openai-node",
      undefined,
      extra,
    );

  it("reports a rewritten prompt and no source image for a generation", () => {
    const payload = buildOpenAiImage(
      "generation",
      {},
      { data: [{ url: "https://example.com/1.png", revised_prompt: "a red fox at dusk" }] },
    );

    expect(payload.revisedPromptProvided).toBe(true);
    expect(payload.sourceImageProvided).toBe(false);
    expect(payload.attributes?.revised_prompt_provided).toBe(true);
  });

  it("reports a source image for an edit and keeps the mask attribute", () => {
    const payload = buildOpenAiImage("edit", { mask: "mask.png" });

    expect(payload.sourceImageProvided).toBe(true);
    expect(payload.attributes?.has_mask).toBe(true);
    expect(payload).not.toHaveProperty("revisedPromptProvided");
  });

  it("reports a source image for an edit the provider refused", () => {
    const payload = buildOpenAiImage("edit", {}, undefined, { failed: true });

    expect(payload.sourceImageProvided).toBe(true);
    expect(payload.actualImageCount).toBe(0);
  });

  it("reports no rewritten prompt for a generation that failed", () => {
    const payload = buildOpenAiImage("generation", {}, undefined, { failed: true });

    expect(payload.revisedPromptProvided).toBe(false);
    expect(payload.attributes?.revised_prompt_provided).toBe(false);
  });

  it("reports no rewritten prompt when the provider sends a null revised prompt", () => {
    const payload = buildOpenAiImage(
      "generation",
      {},
      { data: [{ url: "https://example.com/1.png", revised_prompt: null }] },
    );

    expect(payload.revisedPromptProvided).toBe(false);
    expect(payload.attributes?.revised_prompt_provided).toBe(false);
  });

  it.each(["variation", "upscale", "inpainting"] as const)(
    "reports a source image for %s",
    (subtype) => {
      expect(buildOpenAiImage(subtype, {}).sourceImageProvided).toBe(true);
    },
  );

  it("reports a source image when the caller declares a generation an edit", () => {
    const payload = buildImage("generation", { operationSubtype: "edit" });

    expect(payload.sourceImageProvided).toBe(true);
  });

  it("reports the delivery format the caller asked for and none when it asked for none", () => {
    const withoutFormat = buildOpenAiImage("generation", {});

    expect(buildOpenAiImage("generation", { response_format: "b64_json" }).format).toBe("b64_json");
    expect(withoutFormat).not.toHaveProperty("format");
    expect(withoutFormat.attributes?.response_format).toBe("url");
  });

  it("sends a 20-character format and leaves out a longer one or one that is not a string", () => {
    const whole = "b".repeat(20);

    expect(buildOpenAiImage("generation", { response_format: whole }).format).toBe(whole);
    expect(buildOpenAiImage("generation", { response_format: "b".repeat(21) })).not.toHaveProperty(
      "format",
    );
    expect(
      buildOpenAiImage("generation", { response_format: { type: "b64_json" } }),
    ).not.toHaveProperty("format");
  });

  it("sends a 100-character source transaction whole and leaves out a longer one", () => {
    const whole = "s".repeat(100);

    expect(buildImage("edit", { sourceTransactionId: whole }).sourceTransactionId).toBe(whole);
    expect(buildImage("edit", { sourceTransactionId: "s".repeat(101) })).not.toHaveProperty(
      "sourceTransactionId",
    );
  });

  it("sends the source transaction on image and video records only", async () => {
    const metadata: UsageMetadata = { sourceTransactionId: "src-1" };

    expect(buildImage("edit", metadata).sourceTransactionId).toBe("src-1");
    expect(buildVideo("extend", metadata).sourceTransactionId).toBe("src-1");
    for (const record of [
      await buildPayload(createParams({ usageMetadata: metadata })),
      buildAudio("transcription", metadata),
    ]) {
      expect(record).not.toHaveProperty("sourceTransactionId");
    }
  });

  it("sends a 255-character source transaction whole on the video record and leaves out a longer one", () => {
    const whole = "s".repeat(255);

    expect(buildVideo("upscale", { sourceTransactionId: whole }).sourceTransactionId).toBe(whole);
    expect(buildVideo("upscale", { sourceTransactionId: "s".repeat(256) })).not.toHaveProperty(
      "sourceTransactionId",
    );
  });
});

describe("credential alias as the subscriber credential name", () => {
  const ENV_ALIAS = "env-alias";

  beforeEach(() => {
    process.env.REVENIUM_CREDENTIAL_ALIAS = ENV_ALIAS;
  });

  it.each<{ scenario: string; usageMetadata: UsageMetadata; expected: Subscriber }>([
    {
      scenario: "leaves a subscriber with an id untouched",
      usageMetadata: { subscriber: { id: "user-1" } },
      expected: { id: "user-1" },
    },
    {
      scenario: "leaves a subscriber with an email untouched",
      usageMetadata: { subscriber: { email: "a@b.co" } },
      expected: { email: "a@b.co" },
    },
    {
      scenario: "leaves a subscriber with an id and an empty credential name untouched",
      usageMetadata: { subscriber: { id: "user-1", credential: { name: "" } } },
      expected: { id: "user-1", credential: { name: "" } },
    },
    {
      scenario: "leaves a subscriber with an id that is not a string untouched",
      usageMetadata: { subscriber: { id: 42 } as unknown as Subscriber },
      expected: { id: 42 } as unknown as Subscriber,
    },
    {
      scenario: "keeps the caller's credential name",
      usageMetadata: { subscriber: { credential: { name: "own" } } },
      expected: { credential: { name: "own" } },
    },
    {
      scenario: "keeps the caller's credential name over both the per-call and environment aliases",
      usageMetadata: {
        credentialAlias: "call-alias",
        subscriber: { credential: { name: "team-a" } },
      },
      expected: { credential: { name: "team-a" } },
    },
    {
      scenario: "names the credential after the per-call alias over the environment alias",
      usageMetadata: { credentialAlias: "call-alias", subscriber: {} },
      expected: { credential: { name: "call-alias" } },
    },
    {
      scenario: "keeps a credential value without a name",
      usageMetadata: { subscriber: { credential: { value: "sk-1" } as Credential } },
      expected: { credential: { value: "sk-1" } as Credential },
    },
    {
      scenario: "trims the per-call alias",
      usageMetadata: { credentialAlias: "  spaced  " },
      expected: { credential: { name: "spaced" } },
    },
    {
      scenario: "names an empty caller credential",
      usageMetadata: { subscriber: { credential: { name: "", value: "" } } },
      expected: { credential: { name: ENV_ALIAS, value: "" } },
    },
    {
      scenario: "applies the alias to a subscriber whose id is only spaces",
      usageMetadata: { subscriber: { id: "   " } },
      expected: { id: "   ", credential: { name: ENV_ALIAS } },
    },
    {
      scenario: "applies the alias to an empty subscriber",
      usageMetadata: { subscriber: {} },
      expected: { credential: { name: ENV_ALIAS } },
    },
  ])("$scenario", async ({ usageMetadata, expected }) => {
    const payload = await buildPayload(createParams({ usageMetadata }));
    const withoutConflict = await buildPayload(createParams());

    expect(payload.subscriber).toEqual(expected);
    expect(payload).not.toHaveProperty("credentialAlias");
    expect(withoutConflict.subscriber).toEqual({ credential: { name: ENV_ALIAS } });
  });

  it.each(["", "   "])(
    "drops the environment alias when the call sets the blank alias %j",
    async (credentialAlias) => {
      const payload = await buildPayload(createParams({ usageMetadata: { credentialAlias } }));
      const withoutOverride = await buildPayload(createParams());

      expect(payload).not.toHaveProperty("subscriber");
      expect(withoutOverride.subscriber).toEqual({ credential: { name: ENV_ALIAS } });
    },
  );

  it("drops an alias that is not a string with a warning naming credentialAlias", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    const payload = await buildPayload(
      createParams({ usageMetadata: { credentialAlias: 123 as unknown as string } }),
    );

    expect(payload).not.toHaveProperty("subscriber");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("credentialAlias"), {
      field: "credentialAlias",
    });
  });

  it("does not warn about a long alias for a subscriber the alias would never name", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    process.env.REVENIUM_CREDENTIAL_ALIAS = "a".repeat(256);

    const identified = await buildPayload(
      createParams({ usageMetadata: { subscriber: { id: "user-1" } } }),
    );
    expect(identified.subscriber).toEqual({ id: "user-1" });
    expect(warn).not.toHaveBeenCalled();

    await buildPayload(createParams());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("credentialAlias"), {
      field: "credentialAlias",
    });
  });

  it("does not change the caller's subscriber object", async () => {
    const subscriber = { credential: { name: "" } };

    const payload = await buildPayload(createParams({ usageMetadata: { subscriber } }));

    expect(payload.subscriber).toEqual({ credential: { name: ENV_ALIAS } });
    expect(subscriber).toEqual({ credential: { name: "" } });
  });

  it("sends a 255-character alias and drops a longer one with a warning", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const whole = "a".repeat(255);

    const accepted = await buildPayload(
      createParams({ usageMetadata: { credentialAlias: whole } }),
    );
    expect(accepted.subscriber).toEqual({ credential: { name: whole } });
    expect(warn).not.toHaveBeenCalled();

    const dropped = await buildPayload(
      createParams({ usageMetadata: { credentialAlias: "a".repeat(256), traceId: "trace-1" } }),
    );

    expect(dropped).not.toHaveProperty("subscriber");
    expect(dropped.traceId).toBe("trace-1");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("credentialAlias"), {
      field: "credentialAlias",
    });
  });
});

describe("chat record region precedence", () => {
  it.each<{ env: Record<string, string>; expected: string }>([
    { env: { REVENIUM_REGION: "eu-west-1", AWS_REGION: "us-east-1" }, expected: "eu-west-1" },
    { env: { REVENIUM_REGION: "eu-west-1", AZURE_REGION: "eastus" }, expected: "eu-west-1" },
    { env: { REVENIUM_REGION: "eu-west-1", GCP_REGION: "us-central1" }, expected: "eu-west-1" },
    { env: { AWS_DEFAULT_REGION: "us-west-2" }, expected: "us-west-2" },
    { env: { GOOGLE_CLOUD_REGION: "europe-west1" }, expected: "europe-west1" },
    { env: { AWS_DEFAULT_REGION: "us-west-2", AZURE_REGION: "eastus" }, expected: "us-west-2" },
    { env: { REVENIUM_REGION: " ", AWS_DEFAULT_REGION: "us-west-2" }, expected: "us-west-2" },
  ])(
    "sends $expected for $env without calling the instance metadata service",
    async ({ env, expected }) => {
      Object.assign(process.env, env);
      const fetchSpy = jest.spyOn(global, "fetch").mockRejectedValue(new Error("unreachable"));

      const payload = await buildPayload(createParams());

      expect(payload.region).toBe(expected);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it("falls back from REVENIUM_REGION through each cloud region variable in order as each one is removed", async () => {
    const regionsInPrecedence = [
      ["REVENIUM_REGION", "eu-west-1"],
      ["AWS_REGION", "us-east-1"],
      ["AWS_DEFAULT_REGION", "us-west-2"],
      ["AZURE_REGION", "eastus"],
      ["GCP_REGION", "us-central1"],
      ["GOOGLE_CLOUD_REGION", "europe-west1"],
    ] as const;
    Object.assign(process.env, Object.fromEntries(regionsInPrecedence));
    const fetchSpy = jest.spyOn(global, "fetch").mockRejectedValue(new Error("unreachable"));
    const sentRegions: Array<string | undefined> = [];

    for (const [key] of regionsInPrecedence) {
      resetRegionCache();
      sentRegions.push((await buildPayload(createParams())).region);
      delete process.env[key];
    }

    expect(sentRegions).toEqual(regionsInPrecedence.map(([, region]) => region));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("sends usageMetadata.region over the REVENIUM_REGION the same environment otherwise sends", async () => {
    Object.assign(process.env, { REVENIUM_REGION: "eu-west-1", AWS_REGION: "us-east-1" });

    const withoutOverride = await buildPayload(createParams());
    const withOverride = await buildPayload(
      createParams({ usageMetadata: { region: "asia-east1" } }),
    );

    expect([withoutOverride.region, withOverride.region]).toEqual(["eu-west-1", "asia-east1"]);
  });
});

describe("caller billing skip on every record type", () => {
  const SKIPPED: UsageMetadata = { billingSkipped: true, skipReason: "RATE_LIMITED" };

  it.each([
    { record: "chat", build: () => buildPayload(createParams({ usageMetadata: SKIPPED })) },
    { record: "image", build: async () => buildImage("generation", SKIPPED) },
    { record: "audio", build: async () => buildAudio("transcription", SKIPPED) },
    { record: "video", build: async () => buildVideo("generation", SKIPPED) },
  ])("sends billingSkipped and skipReason on the $record record", async ({ build }) => {
    expect(await build()).toMatchObject({ billingSkipped: true, skipReason: "RATE_LIMITED" });
  });
});

describe("caller service tiers on every record type", () => {
  const TIERS: UsageMetadata = { requestedServiceTier: "flex", actualServiceTier: "flex" };

  it.each([
    { record: "chat", build: () => buildPayload(createParams({ usageMetadata: TIERS })) },
    { record: "image", build: async () => buildImage("generation", TIERS) },
    { record: "audio", build: async () => buildAudio("transcription", TIERS) },
    { record: "video", build: async () => buildVideo("generation", TIERS) },
  ])("sends the declared tiers on the $record record", async ({ build }) => {
    expect(await build()).toMatchObject({
      requestedServiceTier: "flex",
      actualServiceTier: "flex",
    });
  });
});

describe("multi-agent fields on every record type", () => {
  const SQUAD: UsageMetadata = { squadId: "research-squad", agentVersion: "2.1.238" };

  it.each([
    { record: "chat", build: () => buildPayload(createParams({ usageMetadata: SQUAD })) },
    { record: "image", build: async () => buildImage("generation", SQUAD) },
    { record: "audio", build: async () => buildAudio("transcription", SQUAD) },
    { record: "video", build: async () => buildVideo("generation", SQUAD) },
  ])("sends squadId and agentVersion on the $record record", async ({ build }) => {
    expect(await build()).toMatchObject({ squadId: "research-squad", agentVersion: "2.1.238" });
  });
});

describe("getErrorStatus", () => {
  it("reads the HTTP status a provider error carries", () => {
    expect(getErrorStatus({ status: 429 })).toBe(429);
  });

  it.each([
    { label: "a string status", error: { status: "429" } },
    { label: "no status", error: {} },
    { label: "a plain Error", error: new Error("boom") },
    { label: "a status outside the HTTP range", error: { status: 42 } },
    { label: "a non-object", error: "boom" },
  ])("returns nothing for $label", ({ error }) => {
    expect(getErrorStatus(error)).toBeUndefined();
  });
});

describe("chat record region from the instance metadata service", () => {
  const REGION_URL = "http://169.254.169.254/latest/meta-data/placement/region";
  const TOKEN_URL = "http://169.254.169.254/latest/api/token";
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    setLogger(defaultLogger);
    jest.useRealTimers();
  });

  it.each([
    { reply: "a 404 page", status: 404, body: "<html><title>Error 404 (Not Found)</title></html>" },
    { reply: "a 403 with a region-shaped body", status: 403, body: "Forbidden" },
    { reply: "a 200 page", status: 200, body: "<html><body>Sign in</body></html>" },
    { reply: "a 200 body of 64 characters", status: 200, body: "a".repeat(64) },
  ])("sends no region when the service answers with $reply", async ({ status, body }) => {
    global.fetch = createMockFetch().mockImplementation(async () => new Response(body, { status }));

    expect((await buildPayload(createParams())).region).toBeUndefined();
  });

  it("sends the region the service answers without a token", async () => {
    global.fetch = createMockFetch().mockImplementation(
      async () => new Response("us-gov-west-1\n"),
    );

    expect((await buildPayload(createParams())).region).toBe("us-gov-west-1");
  });

  it("sends the region of a server that refuses requests without a token", async () => {
    global.fetch = createMockFetch().mockImplementation(async (url, init) => {
      const headers = new Headers(init?.headers);
      if (url === TOKEN_URL && init?.method === "PUT") {
        return headers.has("X-aws-ec2-metadata-token-ttl-seconds")
          ? new Response("session-token")
          : new Response("Bad Request", { status: 400 });
      }
      return url === REGION_URL && headers.get("X-aws-ec2-metadata-token") === "session-token"
        ? new Response("eu-central-1")
        : new Response("Unauthorized", { status: 401 });
    });

    expect((await buildPayload(createParams())).region).toBe("eu-central-1");
  });

  it("sends no region when the token request is refused", async () => {
    global.fetch = createMockFetch().mockImplementation(
      async (url) => new Response("Forbidden", { status: url === TOKEN_URL ? 403 : 401 }),
    );

    expect((await buildPayload(createParams())).region).toBeUndefined();
  });

  it.each([200, 404])(
    "sends no region and releases a stalled body of a %i reply",
    async (status) => {
      let released = false;
      global.fetch = createMockFetch().mockImplementation(async (_url, init) => {
        const body = new ReadableStream({
          start(stream) {
            init?.signal?.addEventListener("abort", () => {
              released = true;
              stream.error(new Error("aborted"));
            });
          },
        });
        return new Response(body, { status });
      });

      expect((await buildPayload(createParams())).region).toBeUndefined();
      expect(released).toBe(true);
    },
  );

  it("sends no region and logs why when the lookup fails", async () => {
    const debug = jest.fn();
    setLogger({ ...defaultLogger, debug });
    global.fetch = createMockFetch().mockRejectedValue(new Error("connect EHOSTUNREACH"));

    expect((await buildPayload(createParams())).region).toBeUndefined();
    expect(debug).toHaveBeenCalledWith("Region lookup from the instance metadata service failed", {
      error: "connect EHOSTUNREACH",
    });
  });

  it("finishes the record 1 second after the lookup starts when the token never arrives", async () => {
    jest.useFakeTimers();
    global.fetch = createMockFetch().mockImplementation(
      (url, init) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          if (url === REGION_URL) {
            setTimeout(() => resolve(new Response("Unauthorized", { status: 401 })), 900);
          }
        }),
    );
    let payload: ReveniumPayload | undefined;
    void buildPayload(createParams()).then((built) => {
      payload = built;
    });

    await jest.advanceTimersByTimeAsync(999);
    expect(payload).toBeUndefined();

    await jest.advanceTimersByTimeAsync(1);
    expect(payload).toBeDefined();
    expect(payload?.region).toBeUndefined();
    expect(global.fetch).toHaveBeenCalledWith(TOKEN_URL, expect.anything());
  });
});
