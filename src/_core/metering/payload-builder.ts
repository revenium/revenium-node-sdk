import { randomUUID } from "crypto";
import { getLogger } from "../config/manager.js";
import {
  PricingTier,
  PriorityTier,
  ProviderCallFields,
  ReveniumPayload,
  UsageMetadata,
} from "../types/index.js";
import {
  buildMetadataFields,
  resolveImageLineageFields,
  resolvePromptContextFields,
  resolveVideoLineageFields,
} from "../metadata/metadata-builder.js";
import {
  getEnvironment,
  getRegion,
  getTraceType,
  getTraceName,
  getTicketId,
  getParentTransactionId,
  getTransactionName,
  getRetryNumber,
  detectOperationSubtype,
} from "../metadata/trace-fields.js";
import {
  IMAGE_OPERATION_SUBTYPES,
  IMAGE_SUBTYPE_HAS_SOURCE_IMAGE,
  VIDEO_OPERATION_SUBTYPES,
  resolveAudioBilling,
  resolveAudioOperationSubtype,
  resolveOperationSubtype,
  toAcceptedAudioSubtype,
  toMeteringBillingUnit,
  type AudioOperationSubtype,
  type ImageOperationSubtype,
  type LegacyAudioOperationSubtype,
  type VideoOperationSubtype,
} from "./operation-subtype.js";
import { ERROR_STOP_REASON } from "../stop-reason-mapper.js";
import { readAudioUsage } from "./audio-usage.js";
import { DEFAULT_IMAGE_MODEL } from "../constants.js";

const DEFAULT_IMAGE_RESOLUTION = "1024x1024";
const TRANSLATION_TARGET_LANGUAGE = "en";
const BACKEND_IMAGE_FORMAT_COLUMN_MAX_LENGTH = 20;

const AUDIO_FIELD_MAX_LENGTHS = {
  language: 10,
  voice: 50,
  responseFormat: 50,
  audioFormat: 20,
  targetLanguage: 50,
} as const;

type AudioTextField = keyof typeof AUDIO_FIELD_MAX_LENGTHS;

export type AudioFieldSources = Partial<Record<AudioTextField | "sampleRate", unknown>>;

type AudioFields = Pick<ReveniumPayload, AudioTextField | "sampleRate" | "isRealtime">;

type ImageFields = Pick<
  ReveniumPayload,
  "format" | "sourceImageProvided" | "revisedPromptProvided"
>;

interface ImageFieldSources {
  format?: unknown;
  revisedPromptProvided?: boolean;
  requestCarriesSourceImage?: boolean;
}

function fitsMeteringColumn(field: string, value: unknown, maxLength: number): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.length <= maxLength) return true;
  getLogger().debug("Media field longer than the metering API accepts was left out", {
    field,
    length: value.length,
  });
  return false;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function buildAudioFields(
  subtype: AudioOperationSubtype,
  sources: AudioFieldSources,
): AudioFields {
  const fields: AudioFields = { isRealtime: subtype === "realtime" };
  for (const field of Object.keys(AUDIO_FIELD_MAX_LENGTHS) as AudioTextField[]) {
    const value = sources[field];
    if (fitsMeteringColumn(field, value, AUDIO_FIELD_MAX_LENGTHS[field])) fields[field] = value;
  }
  if (isPositiveInteger(sources.sampleRate)) fields.sampleRate = sources.sampleRate;
  return fields;
}

export function buildImageFields(
  subtype: ImageOperationSubtype,
  sources: ImageFieldSources,
): ImageFields {
  const fields: ImageFields = {
    sourceImageProvided:
      IMAGE_SUBTYPE_HAS_SOURCE_IMAGE[subtype] || sources.requestCarriesSourceImage === true,
  };
  if (fitsMeteringColumn("format", sources.format, BACKEND_IMAGE_FORMAT_COLUMN_MAX_LENGTH)) {
    fields.format = sources.format;
  }
  if (sources.revisedPromptProvided !== undefined) {
    fields.revisedPromptProvided = sources.revisedPromptProvided;
  }
  return fields;
}

function resolveEnvDefaultedFields(metadataFields: Record<string, unknown>) {
  return {
    environment: (metadataFields.environment as string) ?? getEnvironment() ?? undefined,
    traceType: (metadataFields.traceType as string) ?? getTraceType() ?? undefined,
    traceName: (metadataFields.traceName as string) ?? getTraceName() ?? undefined,
    ticketId: (metadataFields.ticketId as string) ?? getTicketId() ?? undefined,
    parentTransactionId:
      (metadataFields.parentTransactionId as string) ?? getParentTransactionId() ?? undefined,
    transactionName:
      (metadataFields.transactionName as string) ?? getTransactionName() ?? undefined,
    retryNumber: (metadataFields.retryNumber as number) ?? getRetryNumber() ?? undefined,
  };
}

export interface PayloadParams {
  operationType: "CHAT" | "EMBED";
  model: string;
  requestId?: string;
  startTime: number;
  duration: number;
  provider: string;
  modelSource: string;
  middlewareSource: string;
  usageMetadata?: UsageMetadata;
  providerFields?: ProviderCallFields;
  usage: {
    prompt_tokens: number | null;
    completion_tokens?: number;
    total_tokens: number | null;
    reasoning_tokens?: number;
    cached_tokens?: number;
    cache_creation_tokens?: number;
    cache_creation_5m_tokens?: number;
    cache_creation_1h_tokens?: number;
    cache_creation_12h_tokens?: number;
  };
  stopReason: string;
  isStreamed: boolean;
  timeToFirstToken?: number;
  pricingTier?: PricingTier;
  responseTime?: number;
  request?: any;
  promptData?: {
    systemPrompt?: string;
    inputMessages?: string;
    outputResponse?: string;
    promptsTruncated: boolean;
  } | null;
  attributes?: Record<string, unknown>;
}

export async function buildPayload(params: PayloadParams): Promise<ReveniumPayload> {
  const responseTime = new Date(params.responseTime ?? Date.now()).toISOString();
  const requestTime = new Date(params.startTime).toISOString();
  const metadataFields = buildMetadataFields(params.usageMetadata);

  const basePayload: ReveniumPayload = {
    transactionId: params.requestId || `${params.operationType.toLowerCase()}-${randomUUID()}`,
    operationType: params.operationType,
    costType: "AI",
    model: params.model,
    provider: params.provider,
    modelSource: params.modelSource,
    middlewareSource: params.middlewareSource,
    requestTime,
    responseTime,
    requestDuration: params.duration,
    completionStartTime: responseTime,
    inputTokenCount: params.usage.prompt_tokens,
    outputTokenCount: params.operationType === "EMBED" ? 0 : params.usage.completion_tokens || 0,
    totalTokenCount: params.usage.total_tokens,
    reasoningTokenCount: params.usage.reasoning_tokens ?? undefined,
    cacheCreationTokenCount: params.usage.cache_creation_tokens ?? undefined,
    cacheReadTokenCount: params.usage.cached_tokens ?? undefined,
    cacheCreation5mTokenCount: params.usage.cache_creation_5m_tokens ?? undefined,
    cacheCreation1hTokenCount: params.usage.cache_creation_1h_tokens ?? undefined,
    cacheCreation12hTokenCount: params.usage.cache_creation_12h_tokens ?? undefined,
    stopReason: params.stopReason,
    isStreamed: params.isStreamed,
    timeToFirstToken: params.timeToFirstToken,
    pricingTier: params.pricingTier,
    ...params.providerFields,
    ...metadataFields,
    ...resolvePromptContextFields(params.usageMetadata),
    ...resolveEnvDefaultedFields(metadataFields),
    region: (metadataFields.region as string) ?? (await getRegion()) ?? undefined,
    operationSubtype:
      (metadataFields.operationSubtype as string) ??
      detectOperationSubtype(params.request) ??
      undefined,
    ...(params.attributes &&
      Object.keys(params.attributes).length > 0 && { attributes: params.attributes }),
    ...(params.promptData && {
      systemPrompt: params.promptData.systemPrompt,
      inputMessages: params.promptData.inputMessages,
      outputResponse: params.promptData.outputResponse,
      promptsTruncated: params.promptData.promptsTruncated,
    }),
  };

  return basePayload;
}

export interface ImagePayloadExtra {
  failed?: boolean;
  completedImageCount?: number;
  isStreamed?: boolean;
  timeToFirstToken?: number;
  stopReason?: string;
  region?: string;
  priorityTier?: PriorityTier;
  tokens?: {
    input: number | null;
    output: number | null;
    total: number | null;
  };
}

export function buildImagePayload(
  detectedSubtype: ImageOperationSubtype,
  response: any,
  request: any,
  startTime: number,
  duration: number,
  provider: string,
  modelSource: string,
  middlewareSource: string,
  usageMetadata?: UsageMetadata,
  extra?: ImagePayloadExtra,
): ReveniumPayload {
  const now = new Date().toISOString();
  const requestTime = new Date(startTime).toISOString();
  const metadataFields = buildMetadataFields(usageMetadata);
  const operationSubtype = resolveOperationSubtype(
    IMAGE_OPERATION_SUBTYPES,
    metadataFields.operationSubtype,
    detectedSubtype,
  );
  const actualImageCount = extra?.failed
    ? 0
    : (extra?.completedImageCount ?? response?.data?.length ?? 0);

  const requestedImageCount = request.n || 1;
  const resolution: string | undefined = response?.size ?? request.size;
  const quality = response?.quality ?? request.quality;
  const style = request.style;

  const attributes: Record<string, unknown> = {
    billing_unit: "per_image",
    actual_image_count: actualImageCount,
    requested_image_count: requestedImageCount,
    resolution: resolution ?? DEFAULT_IMAGE_RESOLUTION,
    quality,
    style,
    response_format: request.response_format || "url",
  };

  const revisedPromptProvided =
    operationSubtype === "generation"
      ? response?.data?.some((image: any) => typeof image?.revised_prompt === "string") === true
      : undefined;

  if (revisedPromptProvided !== undefined) {
    attributes.revised_prompt_provided = revisedPromptProvided;
  } else if (operationSubtype === "edit") {
    attributes.has_mask = request.mask !== undefined;
  }

  return {
    transactionId: `image-${operationSubtype}-${randomUUID()}`,
    operationType: "IMAGE",
    costType: "AI",
    model: request.model || DEFAULT_IMAGE_MODEL,
    provider,
    modelSource,
    middlewareSource,
    requestTime,
    responseTime: now,
    requestDuration: duration,
    completionStartTime: now,
    inputTokenCount: extra?.tokens?.input ?? null,
    outputTokenCount: extra?.tokens?.output ?? null,
    totalTokenCount: extra?.tokens?.total ?? null,
    reasoningTokenCount: undefined,
    cacheCreationTokenCount: undefined,
    cacheReadTokenCount: undefined,
    stopReason: extra?.failed ? ERROR_STOP_REASON : (extra?.stopReason ?? "END"),
    isStreamed: extra?.isStreamed ?? false,
    timeToFirstToken: extra?.timeToFirstToken,
    ...metadataFields,
    ...resolveEnvDefaultedFields(metadataFields),
    region: (metadataFields.region as string) ?? extra?.region,
    priorityTier: extra?.priorityTier,
    operationSubtype,
    requestedImageCount,
    actualImageCount,
    resolution,
    quality,
    style,
    ...buildImageFields(operationSubtype, {
      format: request.response_format,
      revisedPromptProvided,
    }),
    ...resolveImageLineageFields(usageMetadata),
    attributes,
  };
}

export interface AudioPayloadExtra {
  failed?: boolean;
}

export function buildAudioPayload(
  detectedSubtype: AudioOperationSubtype | LegacyAudioOperationSubtype,
  response: any,
  request: any,
  startTime: number,
  duration: number,
  provider: string,
  modelSource: string,
  middlewareSource: string,
  usageMetadata?: UsageMetadata,
  extra?: AudioPayloadExtra,
): ReveniumPayload {
  const now = new Date().toISOString();
  const requestTime = new Date(startTime).toISOString();
  const metadataFields = buildMetadataFields(usageMetadata);
  const performedSubtype = toAcceptedAudioSubtype(detectedSubtype);
  const operationSubtype = resolveAudioOperationSubtype(
    metadataFields.operationSubtype,
    performedSubtype,
  );

  const attributes: Record<string, unknown> = {};
  let durationSeconds: number | undefined;
  let characterCount: number | undefined;
  let inputAudioTokenCount: number | undefined;

  const failed = extra?.failed ?? false;
  const requestedCharacterCount =
    failed || typeof request.input !== "string" ? 0 : request.input.length;
  const audioUsage = readAudioUsage(response);
  const { unit: billingUnit, pricedSubtype } = resolveAudioBilling(
    operationSubtype,
    performedSubtype,
    {
      characterCount: requestedCharacterCount,
      durationSeconds: audioUsage.durationSeconds,
      audioTokenCount: audioUsage.audioTokenCount,
    },
  );
  const producesAudio =
    operationSubtype === "tts" || operationSubtype === "speech" || operationSubtype === "synthesis";
  let audioFieldSources: AudioFieldSources;

  if (producesAudio) {
    const responseFormat = request.response_format || "mp3";
    attributes.voice = request.voice;
    attributes.speed = request.speed;
    attributes.response_format = responseFormat;
    audioFieldSources = { voice: request.voice, responseFormat, audioFormat: responseFormat };
  } else {
    const language = request.language || response?.language;
    const responseFormat = request.response_format || "json";
    const targetLanguage =
      operationSubtype === "translation" ? TRANSLATION_TARGET_LANGUAGE : undefined;
    attributes.language = language;
    attributes.response_format = responseFormat;
    attributes.temperature = request.temperature;
    if (targetLanguage) {
      attributes.target_language = targetLanguage;
    }
    if (request.timestamp_granularities) {
      attributes.timestamp_granularities = request.timestamp_granularities;
    }
    audioFieldSources = { language, responseFormat, targetLanguage };
  }

  if (billingUnit === "per_character") {
    attributes.requested_character_count = requestedCharacterCount;
    characterCount = requestedCharacterCount;
  } else if (billingUnit === "per_token") {
    attributes.audio_token_count = audioUsage.audioTokenCount;
    inputAudioTokenCount = audioUsage.audioTokenCount;
  } else {
    attributes.actual_duration_seconds = audioUsage.durationSeconds;
    durationSeconds = audioUsage.durationSeconds;
  }

  return {
    transactionId: `audio-${operationSubtype}-${randomUUID()}`,
    operationType: "AUDIO",
    costType: "AI",
    model: request.model || "whisper-1",
    provider,
    modelSource,
    middlewareSource,
    requestTime,
    responseTime: now,
    requestDuration: duration,
    completionStartTime: now,
    inputTokenCount: audioUsage.inputTokenCount ?? null,
    outputTokenCount: audioUsage.outputTokenCount ?? null,
    totalTokenCount: audioUsage.totalTokenCount ?? null,
    reasoningTokenCount: undefined,
    cacheCreationTokenCount: undefined,
    cacheReadTokenCount: undefined,
    stopReason: failed ? ERROR_STOP_REASON : "END",
    isStreamed: false,
    timeToFirstToken: undefined,
    ...metadataFields,
    ...resolveEnvDefaultedFields(metadataFields),
    operationSubtype: pricedSubtype,
    billingUnit: toMeteringBillingUnit(billingUnit),
    durationSeconds,
    characterCount,
    inputAudioTokenCount,
    ...buildAudioFields(operationSubtype, audioFieldSources),
    attributes,
  };
}

export interface VideoPayloadExtra {
  videoDurationSeconds?: number;
  requestedDurationSeconds?: number;
  resolution?: string;
  aspectRatio?: string;
  quality?: string;
  frameRate?: number;
  priorityTier?: PriorityTier;
  region?: string;
  asyncJobId?: string;
  failure?: VideoFailure;
}

export type VideoFailure = "FAILED" | "PARTIAL_TIMEOUT" | "UNCONFIRMED";

function resolveVideoCompletionStatus(failure?: VideoFailure): ReveniumPayload["completionStatus"] {
  if (failure === undefined) return "SUCCESS";
  return failure === "UNCONFIRMED" ? undefined : failure;
}

export function buildVideoPayload(
  detectedSubtype: VideoOperationSubtype,
  request: any,
  startTime: number,
  duration: number,
  provider: string,
  modelSource: string,
  middlewareSource: string,
  usageMetadata?: UsageMetadata,
  extra?: VideoPayloadExtra,
): ReveniumPayload {
  const now = new Date().toISOString();
  const requestTime = new Date(startTime).toISOString();
  const metadataFields = buildMetadataFields(usageMetadata);
  const operationSubtype = resolveOperationSubtype(
    VIDEO_OPERATION_SUBTYPES,
    metadataFields.operationSubtype,
    detectedSubtype,
  );
  const failed = extra?.failure !== undefined;
  const videoDurationSeconds = failed ? 0 : extra?.videoDurationSeconds;

  const attributes: Record<string, unknown> = {
    billing_unit: "per_second",
    video_duration_seconds: videoDurationSeconds || 0,
    resolution: extra?.resolution,
    aspect_ratio: extra?.aspectRatio,
    quality: extra?.quality,
    frame_rate: extra?.frameRate,
    region: extra?.region,
    async_job_id: extra?.asyncJobId,
  };

  return {
    transactionId: `video-${operationSubtype}-${randomUUID()}`,
    operationType: "VIDEO",
    costType: "AI",
    model: request.model || "veo-001",
    provider,
    modelSource,
    middlewareSource,
    requestTime,
    responseTime: now,
    requestDuration: duration,
    completionStartTime: now,
    inputTokenCount: null,
    outputTokenCount: null,
    totalTokenCount: null,
    reasoningTokenCount: undefined,
    cacheCreationTokenCount: undefined,
    cacheReadTokenCount: undefined,
    stopReason: failed ? ERROR_STOP_REASON : "END",
    isStreamed: false,
    timeToFirstToken: undefined,
    ...metadataFields,
    ...resolveEnvDefaultedFields(metadataFields),
    region: (metadataFields.region as string) ?? extra?.region,
    priorityTier: extra?.priorityTier,
    operationSubtype,
    durationSeconds: videoDurationSeconds,
    requestedDurationSeconds: extra?.requestedDurationSeconds,
    videoJobId: extra?.asyncJobId,
    asyncOperation: extra?.asyncJobId ? true : undefined,
    completionStatus: resolveVideoCompletionStatus(extra?.failure),
    resolution: extra?.resolution,
    ...resolveVideoLineageFields(usageMetadata),
    attributes,
  };
}
