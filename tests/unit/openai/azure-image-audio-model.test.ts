import { createReveniumConfig } from "../../helpers/fixtures";
import type { ProviderInfo } from "../../../src/openai/provider-detection";

jest.mock("../../../src/_core/metering/api-client", () => ({
  sendToRevenium: jest.fn().mockResolvedValue(undefined),
}));

let setConfig: typeof import("../../../src/_core/config/manager").setConfig;
let resetConfig: typeof import("../../../src/_core/config/manager").resetConfig;
let sendToRevenium: typeof import("../../../src/_core/metering/api-client").sendToRevenium;
let middleware: typeof import("../../../src/openai/middleware");
let azureProvider: ProviderInfo;
let openAIProvider: ProviderInfo;
let fetchSpy: jest.SpyInstance;

type ImageMethod = "generate" | "edit" | "createVariation";
type AudioKind = "transcription" | "translation" | "speech";

async function flushPromises(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

function meteredModel(): string {
  const calls = jest.mocked(sendToRevenium).mock.calls;
  expect(calls).toHaveLength(1);
  return calls[0][0].model;
}

async function drain(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const received: unknown[] = [];
  for await (const event of stream) {
    received.push(event);
  }
  return received;
}

function imageStream(): AsyncIterable<unknown> {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "image_generation.partial_image", b64_json: "partial", partial_image_index: 0 };
      yield {
        type: "image_generation.completed",
        b64_json: "final",
        usage: { input_tokens: 20, output_tokens: 100, total_tokens: 120 },
      };
    },
  };
}

async function meterImage(
  method: ImageMethod,
  deployment: string,
  providerInfo: ProviderInfo,
): Promise<string> {
  const call = jest.fn().mockResolvedValue({ data: [{ url: "https://example.com/1.png" }] });
  const images = new middleware.ImagesInterface(
    { generate: call, edit: call, createVariation: call } as never,
    {} as never,
    providerInfo,
  );

  await (images as unknown as Record<ImageMethod, (params: unknown) => Promise<unknown>>)[method]({
    model: deployment,
    prompt: "a cat",
  });
  await flushPromises();

  return meteredModel();
}

async function meterStreamedImage(deployment: string, providerInfo: ProviderInfo): Promise<string> {
  const call = jest.fn().mockResolvedValue(imageStream());
  const images = new middleware.ImagesInterface(
    { generate: call, edit: call, createVariation: call } as never,
    {} as never,
    providerInfo,
  );

  const stream = await images.generate({
    model: deployment,
    prompt: "a cat",
    stream: true,
    partial_images: 1,
  } as never);
  await drain(stream as AsyncIterable<unknown>);
  await flushPromises();

  return meteredModel();
}

async function meterAudio(
  kind: AudioKind,
  deployment: string,
  providerInfo: ProviderInfo,
): Promise<string> {
  const create = jest.fn().mockResolvedValue({ text: "hello", duration: 2 });
  if (kind === "speech") {
    const speech = new middleware.AudioSpeechInterface(
      { create } as never,
      {} as never,
      providerInfo,
    );
    await speech.create({ model: deployment, input: "hello", voice: "alloy" } as never);
  } else if (kind === "translation") {
    const translations = new middleware.AudioTranslationsInterface(
      { create } as never,
      {} as never,
      providerInfo,
    );
    await translations.create({ model: deployment, file: {} } as never);
  } else {
    const transcriptions = new middleware.AudioTranscriptionsInterface(
      { create } as never,
      {} as never,
      providerInfo,
    );
    await transcriptions.create({ model: deployment, file: {} } as never);
  }
  await flushPromises();

  return meteredModel();
}

describe("Azure OpenAI image and audio model names", () => {
  beforeEach(async () => {
    jest.resetModules();

    const manager = await import("../../../src/_core/config/manager");
    const apiClient = await import("../../../src/_core/metering/api-client");
    const providerDetection = await import("../../../src/openai/provider-detection");

    setConfig = manager.setConfig;
    resetConfig = manager.resetConfig;
    sendToRevenium = apiClient.sendToRevenium;
    middleware = await import("../../../src/openai/middleware");
    azureProvider = {
      provider: providerDetection.Provider.AZURE_OPENAI,
      isAzure: true,
      azureConfig: {
        endpoint: "https://example-resource.openai.azure.com",
        apiKey: "test-azure-key",
        apiVersion: "2024-10-21",
      },
    };
    openAIProvider = { provider: providerDetection.Provider.OPENAI, isAzure: false };

    setConfig(createReveniumConfig({ printSummary: false }));
    jest.mocked(sendToRevenium).mockClear();
    fetchSpy = jest.spyOn(global, "fetch").mockRejectedValue(new Error("no network in tests"));
  });

  afterEach(() => {
    resetConfig();
    jest.restoreAllMocks();
  });

  describe.each<ImageMethod>(["generate", "edit", "createVariation"])("images.%s", (method) => {
    it.each([
      ["my-dalle3-images", "dall-e-3"],
      ["prod_dall-e-3", "dall-e-3"],
      ["dalle2-eu", "dall-e-2"],
      ["prod-gpt-image-1", "gpt-image-1"],
      ["gpt-image-1-mini-eastus", "gpt-image-1-mini"],
      ["gpt_image_1.5-eu", "gpt-image-1.5"],
      ["gpt-image-1-001", "gpt-image-1"],
      ["gpt-image-1-mini-01", "gpt-image-1-mini"],
    ])(
      "records an Azure image call under the model its deployment name contains (%s)",
      async (deployment, expectedModel) => {
        expect(await meterImage(method, deployment, azureProvider)).toBe(expectedModel);
      },
    );
  });

  it.each<[AudioKind, string, string]>([
    ["transcription", "whisper-eastus", "whisper-1"],
    ["translation", "whisper-eastus", "whisper-1"],
    ["speech", "tts-hd-prod", "tts-1-hd"],
    ["speech", "voice-tts", "tts-1"],
    ["transcription", "gpt-4o-transcribe-eu", "gpt-4o-transcribe"],
    ["speech", "gpt4o-mini-tts", "gpt-4o-mini-tts"],
    ["transcription", "gpt-transcribe-eu", "gpt-transcribe"],
    ["speech", "tts-1-hd-2", "tts-1-hd"],
    ["speech", "gpt-4o-mini-tts-1", "gpt-4o-mini-tts"],
    ["transcription", "gpt-4o-transcribe-diarize-1", "gpt-4o-transcribe-diarize"],
  ])(
    "records Azure transcription, translation and speech under the model their deployment name contains (%s on %s)",
    async (kind, deployment, expectedModel) => {
      expect(await meterAudio(kind, deployment, azureProvider)).toBe(expectedModel);
    },
  );

  it.each<[AudioKind, string, string]>([
    ["transcription", "whisper", "whisper-1"],
    ["transcription", "whisper-1", "whisper-1"],
    ["transcription", "Whisper_EastUS", "whisper-1"],
    ["transcription", "acme-prod-whisper", "whisper-1"],
    ["translation", "whisper", "whisper-1"],
    ["translation", "whisper-1", "whisper-1"],
    ["translation", "Whisper_EastUS", "whisper-1"],
    ["translation", "acme-prod-whisper", "whisper-1"],
    ["speech", "tts", "tts-1"],
    ["speech", "tts-1", "tts-1"],
    ["speech", "voice-tts", "tts-1"],
    ["speech", "tts-hd", "tts-1-hd"],
    ["speech", "tts1hd", "tts-1-hd"],
    ["speech", "TTS_1_HD", "tts-1-hd"],
    ["speech", "tts-1-hd", "tts-1-hd"],
    ["speech", "tts-northdc", "tts-1"],
    ["speech", "tts-shdw", "tts-1"],
    ["speech", "tts.hd", "tts-1-hd"],
    ["speech", "tts-non-hd", "tts-1"],
    ["speech", "tts-no-hd", "tts-1"],
    ["speech", "tts-sd-not-hd", "tts-1"],
    ["transcription", "gpt-4o-transcribe", "gpt-4o-transcribe"],
    ["transcription", "my-gpt-4o-mini-transcribe-eu", "gpt-4o-mini-transcribe"],
    ["speech", "gpt-4o-mini-tts", "gpt-4o-mini-tts"],
  ])(
    "reads the whisper and tts families only as whole words (%s on %s)",
    async (kind, deployment, expectedModel) => {
      expect(await meterAudio(kind, deployment, azureProvider)).toBe(expectedModel);
    },
  );

  it.each<[string, string]>([
    ["tts-prod-hd", "tts-1-hd"],
    ["hd-tts", "tts-1-hd"],
    ["tts__hd", "tts-1-hd"],
    ["tts-1-prod-hd", "tts-1-hd"],
    ["hd-tts-1", "tts-1-hd"],
  ])(
    "reads hd as a word of its own anywhere in a tts deployment name (%s)",
    async (deployment, expectedModel) => {
      expect(await meterAudio("speech", deployment, azureProvider)).toBe(expectedModel);
    },
  );

  it.each<[AudioKind, string]>([
    ["transcription", "scotts-transcriber"],
    ["transcription", "pittsburgh-transcribe"],
    ["speech", "watts-audio"],
    ["speech", "mattsmith-speech"],
    ["speech", "scotts-transcriber"],
    ["speech", "gpt-5-mini-tts-eu"],
    ["speech", "gpt-4.1-mini-tts"],
    ["speech", "whisper"],
    ["transcription", "tts"],
    ["transcription", "tts-1-eu"],
    ["translation", "voice-tts"],
  ])("keeps an audio deployment name it cannot be sure of (%s on %s)", async (kind, deployment) => {
    expect(await meterAudio(kind, deployment, azureProvider)).toBe(deployment);
  });

  it.each(["whisper-tts", "tts-whisper"])(
    "does not record a speech call under the transcription model (%s)",
    async (deployment) => {
      expect(await meterAudio("speech", deployment, azureProvider)).not.toBe("whisper-1");
    },
  );

  it("records a streamed Azure image under the model its deployment name contains", async () => {
    expect(await meterStreamedImage("my-dalle3-images", azureProvider)).toBe("dall-e-3");
  });

  it("keeps a deployment name that names no model, without a network call", async () => {
    expect(await meterImage("generate", "acme-prod-images", azureProvider)).toBe(
      "acme-prod-images",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not record an image call under a chat model", async () => {
    expect(await meterImage("generate", "gpt-4o-images", azureProvider)).toBe("gpt-4o-images");
  });

  it("does not read a year in the deployment name as a model version", async () => {
    expect(await meterImage("generate", "dalle-prod-2023", azureProvider)).toBe("dalle-prod-2023");
  });

  it.each(["gpt-image-2.5-eu", "gpt-image-2.5"])(
    "does not read a newer model version as an older one (%s)",
    async (deployment) => {
      expect(await meterImage("generate", deployment, azureProvider)).toBe(deployment);
    },
  );

  it("still reads a dated snapshot after the model name", async () => {
    expect(await meterImage("generate", "gpt-image-1-2025-04-15-eu", azureProvider)).toBe(
      "gpt-image-1",
    );
  });

  it("leaves non-Azure image and audio records unchanged", async () => {
    expect(await meterImage("generate", "my-dalle3-images", openAIProvider)).toBe(
      "my-dalle3-images",
    );
    jest.mocked(sendToRevenium).mockClear();
    expect(await meterAudio("transcription", "whisper-eastus", openAIProvider)).toBe(
      "whisper-eastus",
    );
  });
});
