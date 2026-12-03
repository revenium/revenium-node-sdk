import type { AudioResponseFormat } from "openai/resources/audio/audio";
import { UsageMetadata } from "../_core/types/index.js";

export {};

declare module "openai/resources/chat/completions/completions" {
  interface ChatCompletionCreateParamsBase {
    usageMetadata?: UsageMetadata;
  }

  interface ChatCompletionCreateParamsNonStreaming {
    usageMetadata?: UsageMetadata;
  }

  interface ChatCompletionCreateParamsStreaming {
    usageMetadata?: UsageMetadata;
  }
}

declare module "openai/resources/embeddings" {
  interface EmbeddingCreateParams {
    usageMetadata?: UsageMetadata;
  }
}

declare module "openai/resources/images" {
  interface ImageGenerateParamsBase {
    usageMetadata?: UsageMetadata;
  }

  interface ImageEditParamsBase {
    usageMetadata?: UsageMetadata;
  }

  interface ImageCreateVariationParams {
    usageMetadata?: UsageMetadata;
  }
}

declare module "openai/resources/audio/transcriptions" {
  interface TranscriptionCreateParamsBase<
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- a merged interface must repeat the original type parameter list
    ResponseFormat extends AudioResponseFormat | undefined = AudioResponseFormat | undefined,
  > {
    usageMetadata?: UsageMetadata;
  }
}

declare module "openai/resources/audio/translations" {
  interface TranslationCreateParams<
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- a merged interface must repeat the original type parameter list
    ResponseFormat extends AudioResponseFormat | undefined = AudioResponseFormat | undefined,
  > {
    usageMetadata?: UsageMetadata;
  }
}

declare module "openai/resources/audio/speech" {
  interface SpeechCreateParams {
    usageMetadata?: UsageMetadata;
  }
}

declare module "openai" {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Responses {
    interface ResponseCreateParams {
      usageMetadata?: UsageMetadata;
    }
  }
}
