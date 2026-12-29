import {
  captureFailure,
  countWarnings,
  createLiteLLMConfig,
  createMockFetch,
  createRecordingLogger,
  createReveniumConfig,
  leakedKeyParts,
  MALFORMED_KEY_SHAPES,
  malformedKeyWith,
  type MalformedKeyShape,
  ONE_NOT_RECORDED_WARNING,
  settle,
  useIsolatedReveniumEnvironment,
} from "../../helpers/fixtures";
import { createAnthropicTrackingData } from "../../helpers/anthropic-metering";

const USAGE = {
  requestId: "req-direct",
  model: "gpt-4o",
  promptTokens: 1,
  completionTokens: 1,
  totalTokens: 2,
  duration: 5,
  finishReason: "stop",
};

const SDK_LOAD_LIMIT_MS = 60000;
const originalFetch = global.fetch;
let fetchMock: jest.Mock;
let entries: unknown[][];

useIsolatedReveniumEnvironment();

beforeEach(async () => {
  jest.resetModules();
  process.env.AWS_REGION = "us-east-1";
  const { resetMeteringWarnings } = await import("../../../src/_core/metering/metering-context");
  resetMeteringWarnings();
  const { setLogger } = await import("../../../src/_core/config/manager");
  const recording = createRecordingLogger();
  entries = recording.entries;
  setLogger(recording.logger);
  fetchMock = createMockFetch();
  global.fetch = fetchMock;
  await import("../../../src/openai/middleware");
  await import("../../../src/litellm/tracking");
  await import("../../../src/litellm/http-client");
  await import("../../../src/anthropic/middleware");
}, SDK_LOAD_LIMIT_MS);

afterEach(async () => {
  const { resetConfig } = await import("../../../src/_core/config/manager");
  resetConfig();
  global.fetch = originalFetch;
});

async function useKey(shape: MalformedKeyShape, failSilent = true): Promise<void> {
  const { setConfig } = await import("../../../src/_core/config/manager");
  setConfig(createReveniumConfig({ reveniumApiKey: malformedKeyWith(shape), failSilent }));
}

function entriesSaying(level: string, text: string): number {
  return entries.filter(([at, message]) => at === level && String(message).includes(text)).length;
}

function expectDroppedWithoutTheKey(): void {
  expect(leakedKeyParts(entries)).toEqual([]);
  expect(countWarnings(entries)).toEqual(ONE_NOT_RECORDED_WARNING);
  expect(fetchMock.mock.calls.length).toBe(0);
}

describe("OpenAI trackUsageAsync with a malformed key", () => {
  it.each(MALFORMED_KEY_SHAPES)("tells the caller once that delivery failed: %s", async (shape) => {
    const { trackUsageAsync } = await import("../../../src/openai/middleware");
    const onDeliveryFailure = jest.fn();
    await useKey(shape);

    trackUsageAsync({ ...USAGE, onDeliveryFailure });
    await settle();

    expect(onDeliveryFailure.mock.calls.length).toBe(1);
    expect(leakedKeyParts(onDeliveryFailure.mock.calls)).toEqual([]);
    expectDroppedWithoutTheKey();
  });
});

type LiteLLMTracker = "trackUsageAsync" | "trackEmbeddingsUsageAsync";

const LITELLM_TRACKERS: LiteLLMTracker[] = ["trackUsageAsync", "trackEmbeddingsUsageAsync"];

describe.each(LITELLM_TRACKERS)("LiteLLM %s with a malformed key", (tracker) => {
  async function track(failSilent: boolean, shape: MalformedKeyShape): Promise<void> {
    const tracking = await import("../../../src/litellm/tracking");
    const { setLiteLLMConfig } = await import("../../../src/litellm/http-client");
    setLiteLLMConfig(createLiteLLMConfig());
    await useKey(shape, failSilent);

    tracking[tracker](USAGE);
    await settle();
  }

  it.each(MALFORMED_KEY_SHAPES)("logs no success for the dropped record: %s", async (shape) => {
    await track(true, shape);

    expect(entriesSaying("debug", "completed successfully")).toBe(0);
    expect(entriesSaying("error", "Revenium tracking failed")).toBe(0);
    expectDroppedWithoutTheKey();
  });

  it.each(MALFORMED_KEY_SHAPES)(
    "logs the failure as an error when failSilent is off: %s",
    async (shape) => {
      await track(false, shape);

      expect(entriesSaying("debug", "completed successfully")).toBe(0);
      expect(entriesSaying("error", "Revenium tracking failed")).toBe(1);
      expectDroppedWithoutTheKey();
    },
  );
});

describe("Anthropic trackUsageAsync with a malformed key", () => {
  async function trackedFailure(shape: MalformedKeyShape, failSilent: boolean) {
    const { trackUsageAsync } = await import("../../../src/anthropic/middleware");
    await useKey(shape, failSilent);

    return captureFailure(() => trackUsageAsync(createAnthropicTrackingData()));
  }

  it.each<MalformedKeyShape>(["a space inside", "an accented letter inside"])(
    "rejects without the key when failSilent is off: %s",
    async (shape) => {
      const failure = await trackedFailure(shape, false);

      expect(failure?.name).toBe("ConfigurationError");
      expect(leakedKeyParts(failure?.message, failure?.stack)).toEqual([]);
      expectDroppedWithoutTheKey();
    },
  );

  it.each<MalformedKeyShape>([
    "a line feed inside",
    "a line feed inside and too short",
    "a line feed inside and a placeholder word",
  ])("resolves for a key no request could carry: %s", async (shape) => {
    const failure = await trackedFailure(shape, false);

    expect(failure?.name).toBeUndefined();
    expectDroppedWithoutTheKey();
  });

  it.each(MALFORMED_KEY_SHAPES)("resolves when failSilent is on: %s", async (shape) => {
    const failure = await trackedFailure(shape, true);

    expect(failure?.name).toBeUndefined();
    expectDroppedWithoutTheKey();
  });
});
