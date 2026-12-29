import { randomUUID } from "crypto";
import { getLogger } from "../_core/config/manager.js";
import { sendToRevenium } from "../_core/metering/api-client.js";
import {
  buildMetadataFields,
  resolveImageLineageFields,
  resolvePromptContextFields,
  resolveVideoLineageFields,
} from "../_core/metadata/metadata-builder.js";
import {
  getEnvironment,
  getRegion,
  getTraceType,
  getTraceName,
  getParentTransactionId,
  getTransactionName,
  getRetryNumber,
  getTicketId,
} from "../_core/metadata/trace-fields.js";
import {
  IMAGE_OPERATION_SUBTYPES,
  VIDEO_OPERATION_SUBTYPES,
  resolveAudioBilling,
  resolveAudioOperationSubtype,
  resolveOperationSubtype,
  toMeteringBillingUnit,
  type AudioOperationSubtype,
} from "../_core/metering/operation-subtype.js";
import { buildAudioFields, buildImageFields } from "../_core/metering/payload-builder.js";
import { printUsageSummary } from "../_core/prompt/summary-printer.js";
import type { ReveniumPayload } from "../_core/types/index.js";
import {
  buildEnforcementCriteria,
  type EnforcementCriteria,
} from "../_core/enforcement/evaluator.js";
import {
  DURATION_KEYS,
  readStatedDurationSeconds,
  resolveTranscriptDurationSeconds,
  resolveVideoDurationSeconds,
} from "./duration.js";
import { detectImageSubtype, detectMediaType, detectVideoSubtype } from "./media-type-detector.js";
import {
  buildFalPromptFields,
  readCapturableAudioLink,
  readCapturableImageLinks,
  readCapturableVideoLink,
  readChatOutput,
  readInputText,
  readOutputImages,
  readVideoUrl,
} from "./prompt-capture.js";
import type {
  FalTrackingData,
  FalUsageMetadata,
  FalImageResult,
  FalVideoResult,
  FalAudioResult,
  FalChatResult,
} from "./types.js";

const MIDDLEWARE_SOURCE = "revenium-fal-node";
const PROVIDER = "fal_ai";
const MODEL_SOURCE = "FAL_AI";
const DIMENSIONS_PATTERN = /^\d+x\d+$/;
const UNKNOWN_RESOLUTION = "unknown";
const METERED_INPUT_KEYS = [
  "model",
  "num_images",
  "image_size",
  "aspect_ratio",
  "resolution",
  "text",
  "prompt",
  "input",
  "language",
  "voice",
  "sample_rate",
  ...DURATION_KEYS,
] as const;
const SOURCE_IMAGE_PRESENCE_ONLY_KEYS = ["image_url", "image_urls", "mask_url"] as const;

export type FalResultCall = Omit<FalTrackingData, "operationType" | "duration" | "result"> & {
  result: unknown;
};

function extractModelName(endpointId: string, input?: Record<string, unknown>): string {
  if (typeof input?.model === "string" && input.model) return input.model;
  return endpointId;
}

export function buildFalEnforcementScope(
  endpointId: string,
  input: Record<string, unknown> | undefined,
  metadata: FalUsageMetadata | undefined,
): EnforcementCriteria {
  return buildEnforcementCriteria(metadata, extractModelName(endpointId, input), PROVIDER);
}

function isSuppliedSourceImage(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(isSuppliedSourceImage);
  if (typeof value === "string") return value.trim() !== "";
  return value !== undefined && value !== null;
}

function suppliedSourceImageKeys(input: Record<string, unknown>) {
  return SOURCE_IMAGE_PRESENCE_ONLY_KEYS.filter((key) => isSuppliedSourceImage(input[key]));
}

function carriesSourceImage(input: Record<string, unknown> = {}): boolean {
  return suppliedSourceImageKeys(input).length > 0;
}

export function retainMeteredInput(input: Record<string, unknown> = {}): Record<string, unknown> {
  return Object.fromEntries([
    ...METERED_INPUT_KEYS.filter((key) => input[key] !== undefined).map((key) => [key, input[key]]),
    ...suppliedSourceImageKeys(input).map((key) => [key, true]),
  ]);
}

function buildCommonFields(
  data: FalTrackingData,
  metadata: FalUsageMetadata | undefined,
  operationSubtype?: string,
): Omit<ReveniumPayload, "inputTokenCount" | "outputTokenCount" | "totalTokenCount"> {
  const now = new Date().toISOString();
  const requestTime = new Date(data.startTime).toISOString();
  const metadataFields = buildMetadataFields(metadata);

  return {
    transactionId: data.requestId ? `fal-${data.requestId}` : `fal-${randomUUID()}`,
    operationType: data.operationType,
    costType: "AI",
    model: extractModelName(data.endpointId, data.input),
    provider: PROVIDER,
    modelSource: MODEL_SOURCE,
    middlewareSource: MIDDLEWARE_SOURCE,
    requestTime,
    responseTime: now,
    requestDuration: Math.round(data.duration),
    completionStartTime: now,
    reasoningTokenCount: undefined,
    cacheCreationTokenCount: undefined,
    cacheReadTokenCount: undefined,
    stopReason: "END",
    isStreamed: data.isStreamed,
    ...metadataFields,
    environment: metadata?.environment || getEnvironment() || undefined,
    traceType: metadata?.traceType || getTraceType() || undefined,
    traceName: metadata?.traceName || getTraceName() || undefined,
    parentTransactionId: metadata?.parentTransactionId || getParentTransactionId() || undefined,
    transactionName: metadata?.transactionName || getTransactionName() || undefined,
    retryNumber: metadata?.retryNumber ?? getRetryNumber() ?? undefined,
    operationSubtype: operationSubtype || metadata?.operationSubtype || undefined,
    ticketId: metadata?.ticketId || getTicketId() || undefined,
  };
}

function subtypeFor<T extends string>(
  data: FalTrackingData,
  accepted: readonly T[],
  detected: T,
): T {
  return resolveOperationSubtype(accepted, data.usageMetadata?.operationSubtype, detected);
}

function formatDimensions(source: unknown): string | undefined {
  const { width, height } = (source ?? {}) as { width?: number; height?: number };
  return width && height ? `${width}x${height}` : undefined;
}

function resolveImageResolution(firstImage: unknown, imageSize: unknown): string | undefined {
  const dimensions = formatDimensions(firstImage) ?? formatDimensions(imageSize);
  if (dimensions) return dimensions;
  return typeof imageSize === "string" && DIMENSIONS_PATTERN.test(imageSize)
    ? imageSize
    : undefined;
}

function buildImageTrackingPayload(data: FalTrackingData): ReveniumPayload {
  const result = data.result as FalImageResult;
  const images = readOutputImages(result);
  const requestedCount = (data.input?.num_images as number) ?? 1;
  const imageSize = data.input?.image_size;
  const resolution = resolveImageResolution(images[0], imageSize);
  const subtype = subtypeFor(data, IMAGE_OPERATION_SUBTYPES, detectImageSubtype(data.endpointId));

  const attributes: Record<string, unknown> = {
    billing_unit: "per_image",
    actual_image_count: images.length,
    requested_image_count: requestedCount,
    resolution: resolution ?? (typeof imageSize === "string" ? imageSize : UNKNOWN_RESOLUTION),
  };

  if (result?.seed !== undefined) attributes.seed = result.seed;
  if (result?.has_nsfw_concepts) attributes.has_nsfw_concepts = result.has_nsfw_concepts;

  return {
    ...buildCommonFields(data, data.usageMetadata, subtype),
    ...buildFalPromptFields(data, readCapturableImageLinks(result)),
    inputTokenCount: null,
    outputTokenCount: null,
    totalTokenCount: null,
    requestedImageCount: requestedCount,
    actualImageCount: images.length,
    resolution,
    ...buildImageFields(subtype, { requestCarriesSourceImage: carriesSourceImage(data.input) }),
    ...resolveImageLineageFields(data.usageMetadata),
    attributes,
  };
}

function buildVideoTrackingPayload(data: FalTrackingData): ReveniumPayload {
  const result = data.result as FalVideoResult;
  const videoDuration = resolveVideoDurationSeconds(data.endpointId, data.input, result);
  const aspectRatio = (data.input?.aspect_ratio as string) || undefined;
  const resolution = (data.input?.resolution as string) || undefined;

  const attributes: Record<string, unknown> = {
    billing_unit: "per_second",
    resolution,
  };

  if (videoDuration !== undefined) attributes.video_duration_seconds = videoDuration;
  if (aspectRatio) attributes.aspect_ratio = aspectRatio;
  if (readVideoUrl(result)) attributes.has_output = true;

  return {
    ...buildCommonFields(
      data,
      data.usageMetadata,
      subtypeFor(data, VIDEO_OPERATION_SUBTYPES, detectVideoSubtype(data.endpointId)),
    ),
    ...buildFalPromptFields(data, readCapturableVideoLink(result)),
    inputTokenCount: null,
    outputTokenCount: null,
    totalTokenCount: null,
    durationSeconds: videoDuration,
    requestedDurationSeconds: readStatedDurationSeconds(data.input),
    videoJobId: data.requestId || undefined,
    asyncOperation: data.queued,
    resolution,
    ...resolveVideoLineageFields(data.usageMetadata),
    attributes,
  };
}

const TRANSCRIPTION_ENDPOINTS = /whisper|lava-sr|transcri|speech-to-text|speech_to_text|\bstt\b/;
const TEXT_TO_SPEECH_ENDPOINTS =
  /tts|text-to-speech|text_to_speech|speech|kokoro|chatterbox|parler/;

function classifyAudioSubtype(endpointId: string): AudioOperationSubtype {
  const endpoint = endpointId.toLowerCase();
  if (TRANSCRIPTION_ENDPOINTS.test(endpoint)) return "transcription";
  if (TEXT_TO_SPEECH_ENDPOINTS.test(endpoint)) return "tts";
  return "synthesis";
}

const MEASURED_DURATION_SUBTYPES: readonly AudioOperationSubtype[] = [
  "transcription",
  "translation",
];

function resolveAudioDurationSeconds(
  data: FalTrackingData,
  result: FalAudioResult,
  subtypes: readonly AudioOperationSubtype[],
): number | undefined {
  if (subtypes.some((subtype) => MEASURED_DURATION_SUBTYPES.includes(subtype))) {
    return resolveTranscriptDurationSeconds(result);
  }
  return readStatedDurationSeconds(result) ?? readStatedDurationSeconds(data.input);
}

function buildAudioTrackingPayload(data: FalTrackingData): ReveniumPayload {
  const result = data.result as FalAudioResult;
  const performedSubtype = classifyAudioSubtype(data.endpointId);
  const subtype = resolveAudioOperationSubtype(
    data.usageMetadata?.operationSubtype,
    performedSubtype,
  );

  const attributes: Record<string, unknown> = {};
  let durationSeconds: number | undefined;
  let characterCount: number | undefined;

  const inputCharacterCount = readInputText(data.input)?.length ?? 0;
  const audioDurationSeconds = resolveAudioDurationSeconds(data, result, [
    subtype,
    performedSubtype,
  ]);
  const { unit: billingUnit, pricedSubtype } = resolveAudioBilling(subtype, performedSubtype, {
    characterCount: inputCharacterCount,
    durationSeconds: audioDurationSeconds,
  });

  if (billingUnit === "per_character") {
    characterCount = inputCharacterCount;
    attributes.character_count = characterCount;
  } else if (audioDurationSeconds !== undefined) {
    durationSeconds = audioDurationSeconds;
    attributes.duration_seconds = durationSeconds;
  }

  return {
    ...buildCommonFields(data, data.usageMetadata, pricedSubtype),
    ...buildFalPromptFields(data, readCapturableAudioLink(result)),
    inputTokenCount: null,
    outputTokenCount: null,
    totalTokenCount: null,
    billingUnit: toMeteringBillingUnit(billingUnit),
    durationSeconds,
    characterCount,
    ...buildAudioFields(subtype, {
      language: data.input?.language ?? result?.inferred_languages?.[0],
      voice: data.input?.voice,
      sampleRate: data.input?.sample_rate,
    }),
    attributes,
  };
}

function buildChatTrackingPayload(data: FalTrackingData): ReveniumPayload {
  const result = data.result as FalChatResult;
  const usage = result?.usage;

  return {
    ...buildCommonFields(data, data.usageMetadata),
    ...resolvePromptContextFields(data.usageMetadata),
    ...buildFalPromptFields(data, readChatOutput(result)),
    inputTokenCount: usage?.prompt_tokens ?? null,
    outputTokenCount: usage?.completion_tokens ?? null,
    totalTokenCount: usage?.total_tokens ?? null,
  };
}

function buildPayloadForType(data: FalTrackingData): ReveniumPayload {
  switch (data.operationType) {
    case "IMAGE":
      return buildImageTrackingPayload(data);
    case "VIDEO":
      return buildVideoTrackingPayload(data);
    case "AUDIO":
      return buildAudioTrackingPayload(data);
    case "CHAT":
      return buildChatTrackingPayload(data);
    default:
      return buildImageTrackingPayload(data);
  }
}

export async function sendFalMetrics(data: FalTrackingData): Promise<boolean> {
  const logger = getLogger();
  const region = data.usageMetadata?.region || (await getRegion()) || undefined;
  const payload = buildPayloadForType(data);
  payload.region = region;
  let success = true;

  try {
    success = (await sendToRevenium(payload, data.enforcementScope)) !== "key-unusable";
  } catch (error) {
    success = false;
    logger.warn("Fal tracking failed", {
      error: error instanceof Error ? error.message : String(error),
      endpointId: data.endpointId,
    });
  }

  printUsageSummary(payload);
  return success;
}

export function trackFalUsageAsync(data: FalTrackingData): void {
  const logger = getLogger();

  sendFalMetrics(data)
    .then((success) => {
      if (!success) return data.onDeliveryFailure?.();
      data.onDelivered?.();
      logger.debug("Fal tracking completed", { endpointId: data.endpointId });
    })
    .catch((error) => {
      logger.warn("Fal tracking failed completely", {
        error: error instanceof Error ? error.message : String(error),
        endpointId: data.endpointId,
      });
      data.onDeliveryFailure?.();
    });
}

export function trackFalResult({ result, ...call }: FalResultCall): void {
  trackFalUsageAsync({
    ...call,
    operationType: detectMediaType(call.endpointId, result),
    duration: Date.now() - call.startTime,
    input: call.input || {},
    result: (result as Record<string, unknown>) || {},
  });
}
