import {
  createHeaderCheckingFetch,
  createMockFetch,
  createRecordingLogger,
  createReveniumConfig,
  keyWithInside,
  leakedKeyParts,
} from "../../helpers/fixtures";

const originalFetch = global.fetch;

let sendFalMetrics: typeof import("../../../src/fal/tracking").sendFalMetrics;
let retainMeteredInput: typeof import("../../../src/fal/tracking").retainMeteredInput;
let setConfig: typeof import("../../../src/_core/config/manager").setConfig;
let resetConfig: typeof import("../../../src/_core/config/manager").resetConfig;

beforeEach(async () => {
  jest.resetModules();
  process.env.AWS_REGION = "us-east-1";
  delete process.env.REVENIUM_CREDENTIAL_ALIAS;

  const manager = await import("../../../src/_core/config/manager");
  const tracking = await import("../../../src/fal/tracking");

  sendFalMetrics = tracking.sendFalMetrics;
  retainMeteredInput = tracking.retainMeteredInput;
  setConfig = manager.setConfig;
  resetConfig = manager.resetConfig;

  setConfig(createReveniumConfig());
});

afterEach(() => {
  global.fetch = originalFetch;
  delete process.env.AWS_REGION;
  delete process.env.REVENIUM_CREDENTIAL_ALIAS;
  resetConfig();
  jest.restoreAllMocks();
});

describe("sendFalMetrics IMAGE tracking", () => {
  it("sends IMAGE payload with correct fields", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/flux/dev",
      operationType: "IMAGE",
      startTime: Date.now() - 2000,
      duration: 2000,
      input: { prompt: "a cat", num_images: 2 },
      result: {
        images: [
          { url: "https://example.com/1.png", width: 1024, height: 1024 },
          { url: "https://example.com/2.png", width: 1024, height: 1024 },
        ],
      },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationType).toBe("IMAGE");
    expect(body.provider).toBe("fal_ai");
    expect(body.modelSource).toBe("FAL_AI");
    expect(body.model).toBe("fal-ai/flux/dev");
    expect(body.middlewareSource).toBe("revenium-fal-node");
    expect(body.inputTokenCount).toBeNull();
    expect(body.outputTokenCount).toBeNull();
    expect(body.totalTokenCount).toBeNull();
    expect(body.actualImageCount).toBe(2);
    expect(body.requestedImageCount).toBe(2);
    expect(body.resolution).toBe("1024x1024");
    expect(body.attributes.resolution).toBe("1024x1024");
    expect(body.operationSubtype).toBe("generation");
    expect(body.attributes.operationSubtype).toBeUndefined();
  });

  it("derives the resolution from an object image_size when the result has no dimensions", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/flux/dev",
      operationType: "IMAGE",
      startTime: Date.now() - 2000,
      duration: 2000,
      input: { prompt: "a cat", image_size: { width: 1280, height: 720 } },
      result: { images: [{ url: "https://example.com/1.png" }] },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.resolution).toBe("1280x720");
    expect(body.attributes.resolution).toBe("1280x720");
  });

  it("omits the resolution when no dimensions are derivable", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/flux/dev",
      operationType: "IMAGE",
      startTime: Date.now() - 2000,
      duration: 2000,
      input: { prompt: "a cat" },
      result: { images: [{ url: "https://example.com/1.png" }] },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.resolution).toBeUndefined();
    expect(body.attributes.resolution).toBe("unknown");
  });

  it("keeps a named image_size preset out of the top-level resolution", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/flux/dev",
      operationType: "IMAGE",
      startTime: Date.now() - 2000,
      duration: 2000,
      input: { prompt: "a cat", image_size: "landscape_16_9" },
      result: { images: [{ url: "https://example.com/1.png" }] },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.resolution).toBeUndefined();
    expect(body.attributes.resolution).toBe("landscape_16_9");
  });

  it("counts and sizes the single image an upscaler returns", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/clarity-upscaler",
      operationType: "IMAGE",
      startTime: Date.now() - 2000,
      duration: 2000,
      input: { image_url: "https://example.com/in.png" },
      result: { image: { url: "https://example.com/out.png", width: 2048, height: 2048 } },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.actualImageCount).toBe(1);
    expect(body.attributes.actual_image_count).toBe(1);
    expect(body.resolution).toBe("2048x2048");
  });

  it.each([
    ["fal-ai/clarity-upscaler", "upscale"],
    ["fal-ai/flux-pro/kontext", "edit"],
    ["fal-ai/flux-pro/v1/fill", "inpainting"],
  ])("sends the subtype detected from %s as %s", async (endpointId, expected) => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId,
      operationType: "IMAGE",
      startTime: Date.now() - 2000,
      duration: 2000,
      input: { image_url: "https://example.com/in.png" },
      result: { images: [{ url: "https://example.com/out.png" }] },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationSubtype).toBe(expected);
  });

  it("lets caller metadata override a detected IMAGE subtype that differs from it", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;
    const call = {
      endpointId: "fal-ai/clarity-upscaler",
      operationType: "IMAGE" as const,
      startTime: Date.now() - 2000,
      duration: 2000,
      input: { image_url: "https://example.com/in.png" },
      result: { images: [{ url: "https://example.com/out.png" }] },
      isStreamed: false,
    };

    await sendFalMetrics(call);
    await sendFalMetrics({ ...call, usageMetadata: { operationSubtype: "edit" } });

    const [detected, overridden] = mockFetch.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(detected.operationSubtype).toBe("upscale");
    expect(overridden.operationSubtype).toBe("edit");
  });
});

describe("sendFalMetrics image fields at the top level", () => {
  async function sendAndReadBody(call: Parameters<typeof sendFalMetrics>[0]) {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;
    await sendFalMetrics(call);
    return JSON.parse(mockFetch.mock.calls[0][1].body);
  }

  it.each([
    {
      endpointId: "fal-ai/clarity-upscaler",
      input: { image_url: "https://example.com/in.png" },
      sourceImageProvided: true,
    },
    {
      endpointId: "fal-ai/qwen-image-edit",
      input: { image_url: "https://example.com/in.png" },
      sourceImageProvided: true,
    },
    {
      endpointId: "fal-ai/flux-pro/v1/redux",
      input: { image_urls: ["https://example.com/in.png"] },
      sourceImageProvided: true,
    },
    {
      endpointId: "fal-ai/ideogram/v3/remix",
      input: { mask_url: "https://example.com/mask.png" },
      sourceImageProvided: true,
    },
    { endpointId: "fal-ai/flux/dev", input: { prompt: "a cat" }, sourceImageProvided: false },
    {
      endpointId: "fal-ai/flux/dev",
      input: { prompt: "a cat", image_url: " ", image_urls: [], mask_url: null },
      sourceImageProvided: false,
    },
    {
      endpointId: "fal-ai/flux/dev",
      input: { prompt: "a cat", image_urls: ["", "https://example.com/in.png"] },
      sourceImageProvided: true,
    },
  ])(
    "reports sourceImageProvided $sourceImageProvided for $endpointId",
    async ({ endpointId, input, sourceImageProvided }) => {
      const body = await sendAndReadBody({
        endpointId,
        operationType: "IMAGE",
        startTime: Date.now() - 2000,
        duration: 2000,
        input,
        result: { images: [{ url: "https://example.com/out.png" }] },
        isStreamed: false,
      });

      expect(body.sourceImageProvided).toBe(sourceImageProvided);
      expect(body).not.toHaveProperty("format");
      expect(body).not.toHaveProperty("revisedPromptProvided");
    },
  );

  it("reports the source image of a queued call from its retained input", async () => {
    const body = await sendAndReadBody({
      endpointId: "fal-ai/flux/dev",
      operationType: "IMAGE",
      startTime: Date.now() - 2000,
      duration: 2000,
      input: retainMeteredInput({ image_url: "data:image/png;base64,AAAA" }),
      result: { images: [{ url: "https://example.com/out.png" }] },
      isStreamed: false,
    });

    expect(body.sourceImageProvided).toBe(true);
  });

  it("sends the source transaction on image and video records only", async () => {
    const common = {
      startTime: Date.now() - 2000,
      duration: 2000,
      input: { prompt: "hello", image_url: "https://example.com/in.png" },
      isStreamed: false,
      usageMetadata: { sourceTransactionId: "src-1" },
    };
    const videoSourceTransactionId = "s".repeat(200);

    const image = await sendAndReadBody({
      ...common,
      endpointId: "fal-ai/flux-pro/kontext",
      operationType: "IMAGE",
      result: { images: [{ url: "https://example.com/out.png" }] },
    });
    const video = await sendAndReadBody({
      ...common,
      endpointId: "fal-ai/ltx-video/extend",
      operationType: "VIDEO",
      usageMetadata: { sourceTransactionId: videoSourceTransactionId },
      result: { video: { url: "https://example.com/video.mp4" } },
    });
    const audio = await sendAndReadBody({
      ...common,
      endpointId: "fal-ai/chatterbox/text-to-speech",
      operationType: "AUDIO",
      result: { audio_url: "https://example.com/audio.mp3" },
    });

    expect(image.sourceTransactionId).toBe("src-1");
    expect(video.sourceTransactionId).toBe(videoSourceTransactionId);
    expect(audio).not.toHaveProperty("sourceTransactionId");
    for (const body of [video, audio]) {
      expect(body).not.toHaveProperty("sourceImageProvided");
    }
  });
});

describe("sendFalMetrics call outcome fields", () => {
  it("sends the caller's billing skip and no error fields on a successful image", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/flux/dev",
      operationType: "IMAGE",
      startTime: Date.now() - 2000,
      duration: 2000,
      input: { prompt: "a cat" },
      result: { images: [{ url: "https://example.com/1.png" }] },
      isStreamed: false,
      usageMetadata: { billingSkipped: true, skipReason: "FREE_TIER" },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toMatchObject({
      billingSkipped: true,
      skipReason: "FREE_TIER",
      stopReason: "END",
    });
    expect(body).not.toHaveProperty("errorCode");
    expect(body).not.toHaveProperty("errorReason");
  });
});

describe("sendFalMetrics VIDEO tracking", () => {
  it("sends the extend subtype detected from the endpoint", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/ltx-video/extend",
      operationType: "VIDEO",
      startTime: Date.now() - 5000,
      duration: 5000,
      input: { prompt: "keep the horse running" },
      result: { video: { url: "https://example.com/video.mp4" } },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationSubtype).toBe("extend");
  });

  it("lets caller metadata override a detected VIDEO subtype that differs from it", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;
    const call = {
      endpointId: "fal-ai/ltx-video/extend",
      operationType: "VIDEO" as const,
      startTime: Date.now() - 5000,
      duration: 5000,
      input: { prompt: "keep the horse running" },
      result: { video: { url: "https://example.com/video.mp4" } },
      isStreamed: false,
    };

    await sendFalMetrics(call);
    await sendFalMetrics({ ...call, usageMetadata: { operationSubtype: "edit" } });

    const [detected, overridden] = mockFetch.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(detected.operationSubtype).toBe("extend");
    expect(overridden.operationSubtype).toBe("edit");
  });

  it("sends VIDEO payload with duration", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/kling-video/v2/master/text-to-video",
      operationType: "VIDEO",
      startTime: Date.now() - 5000,
      duration: 5000,
      input: { prompt: "a running horse", duration: 10, aspect_ratio: "16:9", resolution: "720p" },
      result: { video: { url: "https://example.com/video.mp4" } },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationType).toBe("VIDEO");
    expect(body.provider).toBe("fal_ai");
    expect(body.inputTokenCount).toBeNull();
    expect(body.durationSeconds).toBe(10);
    expect(body.attributes.video_duration_seconds).toBe(10);
    expect(body.attributes.aspect_ratio).toBe("16:9");
    expect(body.resolution).toBe("720p");
    expect(body.attributes.resolution).toBe("720p");
    expect(body.operationSubtype).toBe("generation");
    expect(body.attributes.operationSubtype).toBeUndefined();
  });

  it("sends the model default length when the caller states none, without a requested length", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/kling-video/v2/master/text-to-video",
      operationType: "VIDEO",
      startTime: Date.now() - 5000,
      duration: 5000,
      input: { prompt: "a running horse" },
      result: { video: { url: "https://example.com/video.mp4" } },
      requestId: "req-default-length",
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.durationSeconds).toBe(5);
    expect(body.attributes.video_duration_seconds).toBe(5);
    expect(body.videoJobId).toBe("req-default-length");
    expect(body).not.toHaveProperty("requestedDurationSeconds");
  });

  it("sends the stated input length as requestedDurationSeconds and the fal request id as videoJobId", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/veo3",
      operationType: "VIDEO",
      startTime: Date.now() - 5000,
      duration: 5000,
      input: { prompt: "a running horse", duration: "8s" },
      result: { video: { url: "https://example.com/video.mp4" } },
      requestId: "req-123",
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.requestedDurationSeconds).toBe(8);
    expect(body.videoJobId).toBe("req-123");
    expect(body).not.toHaveProperty("asyncOperation");
    expect(body).not.toHaveProperty("completionStatus");
  });

  it("sends no videoJobId when fal returned an empty request id", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/veo3",
      operationType: "VIDEO",
      startTime: Date.now() - 5000,
      duration: 5000,
      input: { prompt: "a running horse", duration: "8s" },
      result: { video: { url: "https://example.com/video.mp4" } },
      requestId: "",
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.requestedDurationSeconds).toBe(8);
    expect(body).not.toHaveProperty("videoJobId");
  });

  it("parses a string video duration", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/veo3",
      operationType: "VIDEO",
      startTime: Date.now() - 5000,
      duration: 5000,
      input: { prompt: "a running horse", duration: "6s" },
      result: { video: { url: "https://example.com/video.mp4" } },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.durationSeconds).toBe(6);
    expect(typeof body.durationSeconds).toBe("number");
    expect(body.attributes.video_duration_seconds).toBe(6);
  });

  it("prefers the requested length over an unattested result duration", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/veo3",
      operationType: "VIDEO",
      startTime: Date.now() - 5000,
      duration: 5000,
      input: { prompt: "a running horse", duration: "8s" },
      result: { video: { url: "https://example.com/video.mp4" }, duration: 143.7 },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.durationSeconds).toBe(8);
  });

  it("falls back to the result duration when the caller requested none", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/some-unlisted-video-model",
      operationType: "VIDEO",
      startTime: Date.now() - 5000,
      duration: 5000,
      input: { prompt: "a running horse" },
      result: { video: { url: "https://example.com/video.mp4" }, duration: "6s" },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.durationSeconds).toBe(6);
    expect(typeof body.durationSeconds).toBe("number");
  });

  it("applies the veo3 default when no source states a length", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/veo3/fast",
      operationType: "VIDEO",
      startTime: Date.now() - 5000,
      duration: 5000,
      input: { prompt: "a running horse" },
      result: { video: { url: "https://example.com/video.mp4" } },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.durationSeconds).toBe(8);
    expect(body.attributes.video_duration_seconds).toBe(8);
  });

  it("omits the duration only for endpoints without a verified default", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    for (const endpointId of ["fal-ai/some-unlisted-video-model", "fal-ai/veo3"]) {
      await sendFalMetrics({
        endpointId,
        operationType: "VIDEO",
        startTime: Date.now() - 5000,
        duration: 5000,
        input: { prompt: "a running horse", resolution: "720p" },
        result: { video: { url: "https://example.com/video.mp4" } },
        isStreamed: false,
      });
    }

    const unlisted = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(unlisted).not.toHaveProperty("durationSeconds");
    expect(unlisted.attributes).not.toHaveProperty("video_duration_seconds");
    expect(unlisted.resolution).toBe("720p");
    expect(unlisted.operationSubtype).toBe("generation");

    const defaulted = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(defaulted.durationSeconds).toBe(8);
    expect(defaulted.attributes.video_duration_seconds).toBe(8);
  });

  it.each([["auto"], ["2m"], ["500ms"], [""], [{ unit: "s", value: 8 }]])(
    "never sends a length the metering API cannot read for input duration %p",
    async (requestedDuration) => {
      const mockFetch = createMockFetch();
      global.fetch = mockFetch;

      await sendFalMetrics({
        endpointId: "fal-ai/some-unlisted-video-model",
        operationType: "VIDEO",
        startTime: Date.now() - 5000,
        duration: 5000,
        input: { prompt: "a running horse", duration: requestedDuration },
        result: { video: { url: "https://example.com/video.mp4" }, duration: requestedDuration },
        isStreamed: false,
      });

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body).not.toHaveProperty("durationSeconds");
      expect(body.attributes).not.toHaveProperty("video_duration_seconds");
    },
  );

  it("replaces an unreadable length with the model default", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/veo3",
      operationType: "VIDEO",
      startTime: Date.now() - 5000,
      duration: 5000,
      input: { prompt: "a running horse", duration: "auto" },
      result: { video: { url: "https://example.com/video.mp4" } },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.durationSeconds).toBe(8);
    expect(typeof body.durationSeconds).toBe("number");
  });
});

describe("sendFalMetrics AUDIO tracking", () => {
  it("sends AUDIO payload for text-to-speech", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/chatterbox/text-to-speech",
      operationType: "AUDIO",
      startTime: Date.now() - 1000,
      duration: 1000,
      input: { text: "Hello world from fal.ai" },
      result: { audio_url: "https://example.com/audio.mp3" },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationType).toBe("AUDIO");
    expect(body.provider).toBe("fal_ai");
    expect(body.inputTokenCount).toBeNull();
    expect(body.characterCount).toBe(23);
    expect(body.operationSubtype).toBe("tts");
    expect(body.attributes.operationSubtype).toBeUndefined();
  });

  it("sends AUDIO payload for TTS via prompt field (kokoro)", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/kokoro/american-english",
      operationType: "AUDIO",
      startTime: Date.now() - 1500,
      duration: 1500,
      input: { prompt: "Hello from Revenium!", voice: "af_heart" },
      result: { audio: { url: "https://example.com/audio.wav" } },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationType).toBe("AUDIO");
    expect(body.characterCount).toBe(20);
    expect(body.operationSubtype).toBe("tts");
    expect(body.billingUnit).toBe("PER_CHARACTER");
  });

  it("bills a TTS call (kokoro) labeled realtime by input characters, priced as tts", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/kokoro/american-english",
      operationType: "AUDIO",
      startTime: Date.now() - 1500,
      duration: 1500,
      input: { prompt: "Hello from Revenium!", voice: "af_heart" },
      result: { audio: { url: "https://example.com/audio.wav" } },
      isStreamed: false,
      usageMetadata: { operationSubtype: "realtime" },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.characterCount).toBe(20);
    expect(body.operationSubtype).toBe("tts");
    expect(body.isRealtime).toBe(true);
    expect(body.billingUnit).toBe("PER_CHARACTER");
  });

  it("sends AUDIO payload for audio generation (music/sfx)", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/stable-audio",
      operationType: "AUDIO",
      startTime: Date.now() - 2000,
      duration: 2000,
      input: { prompt: "epic orchestral soundtrack", duration: 30 },
      result: { audio_url: "https://example.com/music.mp3" },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationType).toBe("AUDIO");
    expect(body.durationSeconds).toBe(30);
    expect(body.operationSubtype).toBe("synthesis");
    expect(body.billingUnit).toBe("PER_SECOND");
    expect(body.characterCount).toBeUndefined();
  });

  it.each([
    ["fal-ai/elevenlabs/sound-effects", { duration_seconds: 12 }, 12],
    ["fal-ai/stable-audio", { seconds_total: 30 }, 30],
    ["fal-ai/stable-audio-25", { total_seconds: 47.5 }, 47.5],
  ])("reads the synthesis length from %s input", async (endpointId, durationInput, expected) => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId,
      operationType: "AUDIO",
      startTime: Date.now() - 2000,
      duration: 2000,
      input: { prompt: "epic orchestral soundtrack", ...durationInput },
      result: { audio_url: "https://example.com/music.mp3" },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationSubtype).toBe("synthesis");
    expect(body.billingUnit).toBe("PER_SECOND");
    expect(body.durationSeconds).toBe(expected);
    expect(body.attributes.duration_seconds).toBe(expected);
  });

  it("prefers the rendered synthesis length over the requested one", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/stable-audio",
      operationType: "AUDIO",
      startTime: Date.now() - 2000,
      duration: 2000,
      input: { prompt: "epic orchestral soundtrack", seconds_total: 30 },
      result: { audio_url: "https://example.com/music.mp3", duration: 18.5 },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationSubtype).toBe("synthesis");
    expect(body.durationSeconds).toBe(18.5);
    expect(body.attributes.duration_seconds).toBe(18.5);
  });

  it("omits the duration when a synthesis endpoint states none", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/minimax/voice-clone",
      operationType: "AUDIO",
      startTime: Date.now() - 2000,
      duration: 2000,
      input: { prompt: "epic orchestral soundtrack" },
      result: { audio_url: "https://example.com/music.mp3" },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationSubtype).toBe("synthesis");
    expect(body.billingUnit).toBe("PER_SECOND");
    expect(body).not.toHaveProperty("durationSeconds");
    expect(body.attributes).not.toHaveProperty("duration_seconds");
  });

  it("sends AUDIO payload for transcription", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/whisper",
      operationType: "AUDIO",
      startTime: Date.now() - 3000,
      duration: 3000,
      input: { audio_url: "https://example.com/input.mp3" },
      result: { text: "Transcribed text", duration: 45.5 },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationType).toBe("AUDIO");
    expect(body.durationSeconds).toBe(45.5);
    expect(body.operationSubtype).toBe("transcription");
    expect(body.billingUnit).toBe("PER_SECOND");
  });

  it("parses a string transcription result duration", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/whisper",
      operationType: "AUDIO",
      startTime: Date.now() - 3000,
      duration: 3000,
      input: { audio_url: "https://example.com/input.mp3" },
      result: { text: "Transcribed text", duration: "45.5s" },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.durationSeconds).toBe(45.5);
    expect(typeof body.durationSeconds).toBe("number");
  });

  it("ignores the requested duration when a transcription result has none", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/whisper",
      operationType: "AUDIO",
      startTime: Date.now() - 3000,
      duration: 3000,
      input: { audio_url: "https://example.com/input.mp3", duration: 120 },
      result: { text: "Transcribed text" },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationSubtype).toBe("transcription");
    expect(body.billingUnit).toBe("PER_SECOND");
    expect(body).not.toHaveProperty("durationSeconds");
    expect(body.attributes).not.toHaveProperty("duration_seconds");
  });

  it("measures a transcription from the last chunk timestamp", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/whisper",
      operationType: "AUDIO",
      startTime: Date.now() - 3000,
      duration: 3000,
      input: { audio_url: "https://example.com/input.mp3" },
      result: {
        text: "Transcribed text",
        chunks: [
          { timestamp: [0.03, 1.95], text: "Transcribed" },
          { timestamp: [1.95, 2.41], text: "text" },
        ],
      },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.durationSeconds).toBe(2.41);
    expect(body.attributes.duration_seconds).toBe(2.41);
    expect(body.billingUnit).toBe("PER_SECOND");
  });

  it("ignores chunks whose end timestamp is missing", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/whisper",
      operationType: "AUDIO",
      startTime: Date.now() - 3000,
      duration: 3000,
      input: { audio_url: "https://example.com/input.mp3" },
      result: {
        text: "Transcribed text",
        chunks: [{ timestamp: [0.03, 1.95] }, { timestamp: [1.95, null] }, {}],
      },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.durationSeconds).toBe(1.95);
  });

  it("omits the duration when a transcription has no usable chunks", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/whisper",
      operationType: "AUDIO",
      startTime: Date.now() - 3000,
      duration: 3000,
      input: { audio_url: "https://example.com/input.mp3" },
      result: { text: "Transcribed text", chunks: [] },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).not.toHaveProperty("durationSeconds");
    expect(body.attributes).not.toHaveProperty("duration_seconds");
  });

  it("measures a transcription forced by a caller subtype override", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/kokoro/american-english",
      operationType: "AUDIO",
      startTime: Date.now() - 1000,
      duration: 1000,
      input: { prompt: "Hello", duration: 120 },
      result: { text: "Hello", chunks: [{ timestamp: [0, 1.2] }] },
      isStreamed: false,
      usageMetadata: { operationSubtype: "transcription" },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationSubtype).toBe("transcription");
    expect(body.durationSeconds).toBe(1.2);
  });

  it("never bills the stated duration of a call labeled transcription whose transcript has no timing", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/kokoro/american-english",
      operationType: "AUDIO",
      startTime: Date.now() - 1000,
      duration: 1000,
      input: { prompt: "Hello", duration: 30 },
      result: { text: "Hello" },
      isStreamed: false,
      usageMetadata: { operationSubtype: "transcription" },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).not.toHaveProperty("durationSeconds");
    expect(body.attributes).not.toHaveProperty("duration_seconds");
  });

  it("measures a transcription labeled realtime from its transcript, not its stated duration", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/whisper",
      operationType: "AUDIO",
      startTime: Date.now() - 1000,
      duration: 1000,
      input: { audio_url: "https://example.com/input.mp3", duration: 120 },
      result: { text: "Hello", chunks: [{ timestamp: [0, 1.2] }] },
      isStreamed: false,
      usageMetadata: { operationSubtype: "realtime" },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationSubtype).toBe("realtime");
    expect(body.billingUnit).toBe("PER_SECOND");
    expect(body.durationSeconds).toBe(1.2);
  });

  it("bills a speech endpoint by input characters", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/minimax/speech-02-hd",
      operationType: "AUDIO",
      startTime: Date.now() - 1000,
      duration: 1000,
      input: { text: "Hello world from fal.ai" },
      result: { audio: { url: "https://example.com/audio.mp3" } },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationSubtype).toBe("tts");
    expect(body.billingUnit).toBe("PER_CHARACTER");
    expect(body.characterCount).toBe(23);
  });

  it.each([
    ["fal-ai/elevenlabs/speech-to-text", "transcription"],
    ["fal-ai/minimax/voice-clone", "synthesis"],
    ["fal-ai/dia/v1/voice-clone", "synthesis"],
    ["fal-ai/ace-step/audio-to-audio", "synthesis"],
  ])("classifies %s as %s", async (endpointId, expectedSubtype) => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId,
      operationType: "AUDIO",
      startTime: Date.now() - 3000,
      duration: 3000,
      input: { audio_url: "https://example.com/input.mp3" },
      result: { text: "some text", duration: 300 },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationSubtype).toBe(expectedSubtype);
    expect(body.durationSeconds).toBe(300);
    expect(body.characterCount).toBeUndefined();
  });

  it("keeps the detected subtype when the caller override is blank", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/kokoro/american-english",
      operationType: "AUDIO",
      startTime: Date.now() - 1000,
      duration: 1000,
      input: { prompt: "Hello" },
      result: { audio: { url: "https://example.com/audio.wav" } },
      isStreamed: false,
      usageMetadata: { operationSubtype: "" },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationSubtype).toBe("tts");
  });

  it("maps a legacy audio_generation override to synthesis", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/kokoro/american-english",
      operationType: "AUDIO",
      startTime: Date.now() - 1000,
      duration: 1000,
      input: { prompt: "Hello", duration: 3 },
      result: { audio: { url: "https://example.com/audio.wav" } },
      isStreamed: false,
      usageMetadata: { operationSubtype: "audio_generation" },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationSubtype).toBe("synthesis");
    expect(body.billingUnit).toBe("PER_SECOND");
    expect(body.durationSeconds).toBe(3);
  });

  it("reports the language the caller asked a transcription in", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/whisper",
      operationType: "AUDIO",
      startTime: Date.now() - 3000,
      duration: 3000,
      input: { audio_url: "https://example.com/input.mp3", language: "pt" },
      result: { text: "Texto transcrito", duration: 12 },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.language).toBe("pt");
    expect(body.isRealtime).toBe(false);
  });

  it("reports the language fal inferred when the caller did not ask for one", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/whisper",
      operationType: "AUDIO",
      startTime: Date.now() - 3000,
      duration: 3000,
      input: { audio_url: "https://example.com/input.mp3" },
      result: { text: "Transcribed text", duration: 12, inferred_languages: ["en"] },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.language).toBe("en");
  });

  it("reports the voice and sample rate of a speech call", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/kokoro/american-english",
      operationType: "AUDIO",
      startTime: Date.now() - 1500,
      duration: 1500,
      input: { prompt: "Hello from Revenium!", voice: "af_heart", sample_rate: 24000 },
      result: { audio: { url: "https://example.com/audio.wav" } },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.voice).toBe("af_heart");
    expect(body.sampleRate).toBe(24000);
  });

  it("leaves out a sample rate that is not a whole number of hertz", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/kokoro/american-english",
      operationType: "AUDIO",
      startTime: Date.now() - 1500,
      duration: 1500,
      input: { prompt: "Hello from Revenium!", voice: "af_heart", sample_rate: "24000" },
      result: { audio: { url: "https://example.com/audio.wav" } },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.voice).toBe("af_heart");
    expect(body).not.toHaveProperty("sampleRate");
  });
});

describe("sendFalMetrics CHAT tracking", () => {
  it("sends CHAT payload with token counts", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "openrouter/router",
      operationType: "CHAT",
      startTime: Date.now() - 800,
      duration: 800,
      input: { prompt: "What is AI?", model: "google/gemini-2.5-flash" },
      result: {
        output: "AI is...",
        usage: { prompt_tokens: 40, completion_tokens: 227, total_tokens: 267 },
      },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.operationType).toBe("CHAT");
    expect(body.provider).toBe("fal_ai");
    expect(body.inputTokenCount).toBe(40);
    expect(body.outputTokenCount).toBe(227);
    expect(body.totalTokenCount).toBe(267);
    expect(body.operationSubtype).toBeUndefined();
  });

  it("sends the prompt context on CHAT records only", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;
    const promptContext = {
      effort: "high",
      promptId: "prompt-01",
      promptLength: 412,
      querySource: "sdk",
      speed: "fast",
      subagentType: "explore",
    };
    const call = {
      startTime: Date.now() - 800,
      duration: 800,
      isStreamed: false,
      usageMetadata: promptContext,
    };

    await sendFalMetrics({
      ...call,
      endpointId: "openrouter/router",
      operationType: "CHAT",
      input: { prompt: "What is AI?" },
      result: { usage: { prompt_tokens: 40, completion_tokens: 227, total_tokens: 267 } },
    });
    await sendFalMetrics({
      ...call,
      endpointId: "fal-ai/flux/dev",
      operationType: "IMAGE",
      input: { prompt: "a cat" },
      result: { images: [{ url: "https://example.com/1.png" }] },
    });

    const chatBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    const imageBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(chatBody).toMatchObject(promptContext);
    for (const field of Object.keys(promptContext)) {
      expect(imageBody).not.toHaveProperty(field);
    }
  });

  it("sends the squad fields on CHAT and IMAGE records", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;
    const squad = {
      squadId: "research-squad",
      squadName: "Research Squad",
      squadRole: "planner",
      agentVersion: "2.1.238",
    };
    const call = {
      startTime: Date.now() - 800,
      duration: 800,
      isStreamed: false,
      usageMetadata: squad,
    };

    await sendFalMetrics({
      ...call,
      endpointId: "openrouter/router",
      operationType: "CHAT",
      input: { prompt: "What is AI?" },
      result: { usage: { prompt_tokens: 40, completion_tokens: 227, total_tokens: 267 } },
    });
    await sendFalMetrics({
      ...call,
      endpointId: "fal-ai/flux/dev",
      operationType: "IMAGE",
      input: { prompt: "a cat" },
      result: { images: [{ url: "https://example.com/1.png" }] },
    });

    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toMatchObject(squad);
    expect(JSON.parse(mockFetch.mock.calls[1][1].body)).toMatchObject(squad);
  });
});

describe("sendFalMetrics prompt capture", () => {
  const IMAGE_CALL = {
    endpointId: "fal-ai/flux/schnell",
    operationType: "IMAGE" as const,
    startTime: Date.now() - 2000,
    duration: 2000,
    input: { prompt: "a red bicycle" },
    result: {
      images: [{ url: "https://example.com/1.png" }, { url: "https://example.com/2.png" }],
    },
    isStreamed: false,
  };
  const PROMPT_MESSAGES = [{ role: "user", content: "a red bicycle" }];

  async function sendAndReadBody(
    call: Parameters<typeof sendFalMetrics>[0],
  ): Promise<Record<string, unknown>> {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;
    await sendFalMetrics(call);
    return JSON.parse(mockFetch.mock.calls[0][1].body);
  }

  it("sends the IMAGE prompt and image URLs when capture is on, and neither when it is off", async () => {
    setConfig(createReveniumConfig({ capturePrompts: true }));
    const captured = await sendAndReadBody(IMAGE_CALL);
    setConfig(createReveniumConfig());
    const uncaptured = await sendAndReadBody(IMAGE_CALL);

    expect(JSON.parse(captured.inputMessages as string)).toEqual(PROMPT_MESSAGES);
    expect(JSON.parse(captured.outputResponse as string)).toEqual([
      "https://example.com/1.png",
      "https://example.com/2.png",
    ]);
    expect(captured.promptsTruncated).toBe(false);
    expect(uncaptured).not.toHaveProperty("inputMessages");
    expect(uncaptured).not.toHaveProperty("outputResponse");
    expect(uncaptured).not.toHaveProperty("promptsTruncated");
  });

  it.each([
    [
      "VIDEO",
      "fal-ai/kling-video/v2/master/text-to-video",
      { video: { url: "https://example.com/video.mp4" } },
      "https://example.com/video.mp4",
    ],
    [
      "AUDIO",
      "fal-ai/stable-audio",
      { audio: { url: "https://example.com/audio.wav" } },
      "https://example.com/audio.wav",
    ],
    ["CHAT", "openrouter/router", { output: "A bicycle that is red." }, "A bicycle that is red."],
  ] as const)(
    "sends the %s prompt and output when capture is on",
    async (operationType, endpointId, result, expectedOutput) => {
      setConfig(createReveniumConfig({ capturePrompts: true }));

      const body = await sendAndReadBody({ ...IMAGE_CALL, operationType, endpointId, result });

      expect(JSON.parse(body.inputMessages as string)).toEqual(PROMPT_MESSAGES);
      expect(body.outputResponse).toBe(expectedOutput);
    },
  );

  it("sends nothing captured when usage metadata turns capture off over the config", async () => {
    setConfig(createReveniumConfig({ capturePrompts: true }));

    const captured = await sendAndReadBody(IMAGE_CALL);
    const body = await sendAndReadBody({ ...IMAGE_CALL, usageMetadata: { capturePrompts: false } });

    expect(JSON.parse(captured.inputMessages as string)).toEqual(PROMPT_MESSAGES);
    expect(body).not.toHaveProperty("inputMessages");
    expect(body).not.toHaveProperty("outputResponse");
  });

  it("sends the prompt and image URLs when usage metadata turns capture on over the config", async () => {
    const body = await sendAndReadBody({ ...IMAGE_CALL, usageMetadata: { capturePrompts: true } });

    expect(JSON.parse(body.inputMessages as string)).toEqual(PROMPT_MESSAGES);
    expect(JSON.parse(body.outputResponse as string)).toEqual([
      "https://example.com/1.png",
      "https://example.com/2.png",
    ]);
  });

  it("sends the single image an upscaler returns as the output", async () => {
    setConfig(createReveniumConfig({ capturePrompts: true }));

    const body = await sendAndReadBody({
      ...IMAGE_CALL,
      endpointId: "fal-ai/clarity-upscaler",
      result: { image: { url: "https://example.com/upscaled.png" } },
    });

    expect(body.operationSubtype).toBe("upscale");
    expect(JSON.parse(body.inputMessages as string)).toEqual(PROMPT_MESSAGES);
    expect(JSON.parse(body.outputResponse as string)).toEqual(["https://example.com/upscaled.png"]);
  });

  it.each([
    ["CHAT", "openrouter/router", { output: { a: 1 } }],
    ["IMAGE", "fal-ai/flux/schnell", { images: [null, { url: 42 }] }],
    ["VIDEO", "fal-ai/kling-video/v2/master/text-to-video", { video: { url: { a: 1 } } }],
  ] as const)(
    "still sends the %s record with the prompt when the output is not a string",
    async (operationType, endpointId, result) => {
      setConfig(createReveniumConfig({ capturePrompts: true }));

      const body = await sendAndReadBody({
        ...IMAGE_CALL,
        operationType,
        endpointId,
        result: result as unknown as Record<string, unknown>,
      });

      expect(body.operationType).toBe(operationType);
      expect(JSON.parse(body.inputMessages as string)).toEqual(PROMPT_MESSAGES);
      expect(body).not.toHaveProperty("outputResponse");
    },
  );

  it.each([
    [
      "VIDEO",
      "fal-ai/kling-video/v2/master/text-to-video",
      { video: { url: "data:video/mp4;base64,AAAA" } },
    ],
    ["AUDIO", "fal-ai/stable-audio", { audio: { url: "data:audio/wav;base64,AAAA" } }],
  ] as const)(
    "keeps an inline %s data URI out of the output while still sending the prompt",
    async (operationType, endpointId, result) => {
      setConfig(createReveniumConfig({ capturePrompts: true }));

      const body = await sendAndReadBody({ ...IMAGE_CALL, operationType, endpointId, result });

      expect(JSON.parse(body.inputMessages as string)).toEqual(PROMPT_MESSAGES);
      expect(body).not.toHaveProperty("outputResponse");
    },
  );

  it("sends the output alone when the call carries no prompt", async () => {
    setConfig(createReveniumConfig({ capturePrompts: true }));

    const body = await sendAndReadBody({
      ...IMAGE_CALL,
      input: { image_url: "https://example.com/in.png" },
    });

    expect(body).not.toHaveProperty("inputMessages");
    expect(JSON.parse(body.outputResponse as string)).toEqual([
      "https://example.com/1.png",
      "https://example.com/2.png",
    ]);
  });

  it("cuts an output longer than maxPromptSize while keeping a short prompt whole", async () => {
    setConfig(createReveniumConfig({ capturePrompts: true, maxPromptSize: 20 }));

    const body = await sendAndReadBody({
      ...IMAGE_CALL,
      operationType: "CHAT",
      endpointId: "openrouter/router",
      result: { output: "b".repeat(40) },
    });

    expect(body.promptsTruncated).toBe(true);
    expect(JSON.parse(body.inputMessages as string)).toEqual(PROMPT_MESSAGES);
    expect(body.outputResponse).toBe("b".repeat(20));
  });

  it("keeps inline data URIs out of the output while still sending the prompt", async () => {
    setConfig(createReveniumConfig({ capturePrompts: true }));

    const body = await sendAndReadBody({
      ...IMAGE_CALL,
      result: {
        images: [{ url: "data:image/png;base64,AAAA" }, { url: "DATA:image/png;base64,BBBB" }],
      },
    });

    expect(JSON.parse(body.inputMessages as string)).toEqual(PROMPT_MESSAGES);
    expect(body).not.toHaveProperty("outputResponse");
  });

  it.each([
    ["text", { text: "a red bicycle" }],
    ["input", { input: "a red bicycle" }],
    ["nested input prompt", { input: { prompt: "a red bicycle" } }],
  ])("sends the AUDIO prompt read from %s", async (_source, input) => {
    setConfig(createReveniumConfig({ capturePrompts: true }));

    const body = await sendAndReadBody({
      ...IMAGE_CALL,
      operationType: "AUDIO",
      endpointId: "fal-ai/chatterbox/text-to-speech",
      input,
      result: { audio: { url: "https://example.com/audio.wav" } },
    });

    expect(JSON.parse(body.inputMessages as string)).toEqual(PROMPT_MESSAGES);
    expect(body.outputResponse).toBe("https://example.com/audio.wav");
  });

  it("keeps only whole image URLs that fit in maxPromptSize so outputResponse stays valid JSON", async () => {
    setConfig(createReveniumConfig({ capturePrompts: true, maxPromptSize: 40 }));

    const body = await sendAndReadBody(IMAGE_CALL);

    expect(body.promptsTruncated).toBe(true);
    expect(JSON.parse(body.inputMessages as string)).toEqual(PROMPT_MESSAGES);
    expect(JSON.parse(body.outputResponse as string)).toEqual(["https://example.com/1.png"]);
  });

  it("cuts a prompt longer than maxPromptSize and keeps inputMessages valid JSON", async () => {
    setConfig(createReveniumConfig({ capturePrompts: true, maxPromptSize: 10 }));

    const body = await sendAndReadBody({ ...IMAGE_CALL, input: { prompt: "a".repeat(40) } });

    expect(body.promptsTruncated).toBe(true);
    expect(JSON.parse(body.inputMessages as string)).toEqual([
      { role: "user", content: "a".repeat(10) },
    ]);
  });
});

describe("sendFalMetrics common fields", () => {
  it("always includes required payload fields", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/flux/dev",
      operationType: "IMAGE",
      startTime: Date.now() - 1000,
      duration: 1000,
      input: {},
      result: { images: [] },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.transactionId).toMatch(/^fal-/);
    expect(body.costType).toBe("AI");
    expect(body.stopReason).toBe("END");
    expect(body.isStreamed).toBe(false);
    expect(body.requestTime).toBeDefined();
    expect(body.responseTime).toBeDefined();
    expect(body.requestDuration).toBe(1000);
  });

  it("sets isStreamed true for streamed calls", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/flux/dev",
      operationType: "IMAGE",
      startTime: Date.now() - 1000,
      duration: 1000,
      input: {},
      result: { images: [] },
      isStreamed: true,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.isStreamed).toBe(true);
  });
});

describe("sendFalMetrics credential alias", () => {
  it("sends the environment alias as the subscriber credential name", async () => {
    process.env.REVENIUM_CREDENTIAL_ALIAS = "env-alias";
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await sendFalMetrics({
      endpointId: "fal-ai/flux/dev",
      operationType: "IMAGE",
      startTime: Date.now() - 1000,
      duration: 1000,
      input: { prompt: "a cat" },
      result: { images: [{ url: "https://example.com/1.png" }] },
      isStreamed: false,
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.subscriber).toEqual({ credential: { name: "env-alias" } });
    expect(body).not.toHaveProperty("credentialAlias");
  });
});

describe("retainMeteredInput", () => {
  it("keeps the billed fields and only the presence of source images", () => {
    const retained = retainMeteredInput({
      prompt: "a horse running",
      duration: 5,
      num_images: 2,
      image_url: "data:image/png;base64,AAAA",
      mask_url: "data:image/png;base64,BBBB",
      reference_video_url: "https://example.com/in.mp4",
    });

    expect(retained).toEqual({
      prompt: "a horse running",
      duration: 5,
      num_images: 2,
      image_url: true,
      mask_url: true,
    });
  });

  it("keeps no presence marker for an empty source image", () => {
    const retained = retainMeteredInput({
      prompt: "a cat",
      image_url: "",
      image_urls: [" "],
      mask_url: null,
    });

    expect(retained).toEqual({ prompt: "a cat" });
  });

  it("keeps the audio fields a queued speech call is metered with", () => {
    const retained = retainMeteredInput({
      language: "pt",
      voice: "af_heart",
      sample_rate: 24000,
      image_url: "data:image/png;base64,AAAA",
    });

    expect(retained).toEqual({
      language: "pt",
      voice: "af_heart",
      sample_rate: 24000,
      image_url: true,
    });
  });
});

describe("sendFalMetrics with a malformed key", () => {
  it("reports the dropped record as not delivered", async () => {
    const { setLogger } = await import("../../../src/_core/config/manager");
    const { logger, entries } = createRecordingLogger();
    setLogger(logger);
    setConfig(createReveniumConfig({ reveniumApiKey: keyWithInside("\n") }));
    const fetchMock = createHeaderCheckingFetch();
    global.fetch = fetchMock;

    const delivered = await sendFalMetrics({
      endpointId: "fal-ai/flux/dev",
      operationType: "IMAGE",
      startTime: Date.now() - 2000,
      duration: 2000,
      input: { prompt: "a cat" },
      result: { images: [] },
      isStreamed: false,
    });

    expect(leakedKeyParts(entries)).toEqual([]);
    expect(delivered).toBe(false);
    expect(fetchMock.mock.calls.length).toBe(0);
  });
});
