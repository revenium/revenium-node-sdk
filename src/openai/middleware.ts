import OpenAI from "openai";
import type { Stream } from "openai/core/streaming";
import type {
  ChatCompletionParseParams,
  ParsedChatCompletion,
} from "openai/resources/chat/completions";
import type {
  ParsedResponse,
  Response as OpenAIResponse,
} from "openai/resources/responses/responses";
import {
  parseChatCompletion,
  validateInputTools,
  type ExtractParsedContentFromParams,
} from "openai/lib/parser";
import {
  parseResponse,
  type ExtractParsedContentFromParams as ExtractParsedResponseContent,
  type ResponseCreateParamsWithTools,
} from "openai/lib/ResponsesParser";
import { randomUUID } from "crypto";
import {
  Config,
  ProviderCallFields,
  ReveniumPayload,
  UsageMetadata,
} from "../_core/types/index.js";
import { getLogger } from "../_core/config/manager.js";
import { DEFAULT_IMAGE_MODEL } from "../_core/constants.js";
import { sendToRevenium } from "../_core/metering/api-client.js";
import {
  buildPayload,
  buildImagePayload,
  buildAudioPayload,
  type AudioPayloadExtra,
  type ImagePayloadExtra,
} from "../_core/metering/payload-builder.js";
import type {
  AudioOperationSubtype,
  ImageOperationSubtype,
  LegacyAudioOperationSubtype,
} from "../_core/metering/operation-subtype.js";
import { ERROR_STOP_REASON, mapStopReason } from "../_core/stop-reason-mapper.js";
import { printUsageSummary } from "../_core/prompt/summary-printer.js";
import {
  shouldCapturePrompts,
  sanitizeCredentials,
  extractPrompts,
  getMaxPromptSize,
} from "../_core/prompt/extraction.js";
import { ProviderInfo, getProviderMetadata, modelHostForOpenAI } from "./provider-detection.js";
import { readServiceTier, readTemperature } from "../_core/metering/provider-call-fields.js";
import { azureAudioModelName, azureImageModelName } from "./azure-model-name.js";
import {
  isTerminalResponseStatus,
  mapResponsesStatusToStopReason,
  TERMINAL_RESPONSE_EVENTS,
} from "./responses-stop-reason.js";
import { MeteredRequestLedger } from "../_core/metering/metered-request-ledger.js";
import { isAsyncIterable, instrumentImageStream } from "./image-streaming.js";
import { StreamingWrapper, type TrackUsageFn } from "./streaming.js";
import { instrumentProviderStream, isStreamRequest } from "../_core/streaming/provider-stream.js";
import { runProviderCall } from "../_core/metering/metering-context.js";
import { runWithCallConfig } from "../_core/config/call-config.js";
import { isCostLimitRefusal } from "../_core/resilience/error-handler.js";
import {
  buildEnforcementCriteria,
  enforceCostControls,
  type EnforcementCriteria,
} from "../_core/enforcement/evaluator.js";
import {
  mergeAgenticJobFields,
  mergeCollectedMetadata,
  resolveCallMetadata,
  withProviderError,
} from "../_core/metadata/metadata-builder.js";
import { getRegion } from "../_core/metadata/trace-fields.js";

export interface ResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  cached_tokens?: number;
  output_tokens_details?: { reasoning_tokens?: number };
  input_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
    cache_write_tokens_details?: { ttl_12h_tokens?: number };
  };
}

interface ResponsesAPIResult {
  id?: string;
  model?: string;
  usage?: ResponsesUsage;
  status?: string;
  created_at?: number;
  completed_at?: number;
  output_text?: string;
  incomplete_details?: { reason?: string } | null;
  error?: { code?: string; message?: string } | null;
  service_tier?: string | null;
  [key: string]: unknown;
}

function responseFailure(response: ResponsesAPIResult | null): unknown {
  return response?.error ?? undefined;
}

interface ResponsesUsageCounts {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  cacheCreationTokens?: number;
  cacheCreation12hTokens?: number;
  actualServiceTier?: string;
}

function inputWithoutCacheWrite(inputTokens: number, cacheWriteTokens?: number): number {
  if (!cacheWriteTokens || cacheWriteTokens <= 0) return inputTokens;
  if (cacheWriteTokens > inputTokens) {
    getLogger().warn("OpenAI cache-write tokens exceed input tokens, metering input unchanged", {
      inputTokens,
      cacheWriteTokens,
    });
    return inputTokens;
  }
  return inputTokens - cacheWriteTokens;
}

export function extractResponsesUsage(
  response: Pick<ResponsesAPIResult, "usage" | "service_tier"> | null,
): ResponsesUsageCounts {
  const usage = response?.usage ?? {};
  const cacheWriteTokens = usage.input_tokens_details?.cache_write_tokens;

  return {
    promptTokens: inputWithoutCacheWrite(usage.input_tokens || 0, cacheWriteTokens),
    completionTokens: usage.output_tokens || 0,
    totalTokens: usage.total_tokens || 0,
    reasoningTokens: usage.output_tokens_details?.reasoning_tokens,
    cachedTokens: usage.input_tokens_details?.cached_tokens ?? usage.cached_tokens,
    cacheCreationTokens: cacheWriteTokens,
    cacheCreation12hTokens: usage.input_tokens_details?.cache_write_tokens_details?.ttl_12h_tokens,
    actualServiceTier: readServiceTier(response?.service_tier),
  };
}

function epochSecondsToMillis(epochSeconds?: number): number | undefined {
  return typeof epochSeconds === "number" && Number.isFinite(epochSeconds)
    ? epochSeconds * 1000
    : undefined;
}

function jobDuration(response: ResponsesAPIResult, retrieveDuration: number): number {
  const startedAt = epochSecondsToMillis(response.created_at);
  const completedAt = epochSecondsToMillis(response.completed_at);
  if (startedAt === undefined || completedAt === undefined) return retrieveDuration;

  return Math.max(0, completedAt - startedAt);
}

function withResponseIdempotencyKey(responseId: string, metadata?: UsageMetadata): UsageMetadata {
  return {
    ...metadata,
    idempotencyKey: metadata?.idempotencyKey ?? `openai-response-${responseId}`,
  };
}

type ResponsesStream = AsyncIterable<unknown> & { controller?: AbortController };

interface PendingResponseContext {
  metadata?: UsageMetadata;
  messages?: unknown[];
  enforcementScope?: EnforcementCriteria;
  requestFields: OpenAIRequestFields;
}

interface OpenAIClientWithResponses {
  responses?: {
    create(params: Record<string, unknown>): Promise<ResponsesAPIResult | AsyncIterable<unknown>>;
    retrieve?(responseID: string): Promise<ResponsesAPIResult>;
  };
}

export const MIDDLEWARE_SOURCE = "revenium-openai-node";

const skipTracking: TrackUsageFn = () => undefined;

export type OpenAIRequestFields = Pick<ProviderCallFields, "temperature" | "requestedServiceTier">;

type OpenAIRequestParams = object & { temperature?: unknown; service_tier?: unknown };

export function readRequestFields(params: OpenAIRequestParams): OpenAIRequestFields {
  return {
    temperature: readTemperature(params.temperature),
    requestedServiceTier: readServiceTier(params.service_tier),
  };
}

interface UsageTracking {
  requestId: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  cacheCreationTokens?: number;
  cacheCreation12hTokens?: number;
  duration: number;
  startTime?: number;
  finishReason: string | null;
  usageMetadata?: UsageMetadata;
  isStreamed?: boolean;
  timeToFirstToken?: number;
  providerInfo?: ProviderInfo;
  messages?: any[];
  responseContent?: string;
  onDeliveryFailure?: () => void;
  enforcementScope?: EnforcementCriteria;
  temperature?: number;
  systemFingerprint?: string;
  requestedServiceTier?: string;
  actualServiceTier?: string;
}

type FailedCallTracking = Pick<
  UsageTracking,
  | "requestId"
  | "model"
  | "usageMetadata"
  | "isStreamed"
  | "providerInfo"
  | "messages"
  | "enforcementScope"
  | "temperature"
  | "requestedServiceTier"
> & { startTime: number; error: unknown };

type ImageRequest = (
  | OpenAI.ImageGenerateParams
  | OpenAI.ImageEditParams
  | OpenAI.ImageCreateVariationParams
) & { stream?: boolean | null };

interface MeteredChatStream {
  stream: Stream<OpenAI.ChatCompletionChunk>;
  meter: (source: AsyncIterable<OpenAI.ChatCompletionChunk>) => StreamingWrapper;
}

export function trackUsageAsync(trackingData: UsageTracking): void {
  const logger = getLogger();

  Promise.resolve()
    .then(() => {
      const providerMeta = getProviderMetadata(trackingData.providerInfo);

      const promptData = trackingData.messages
        ? extractPrompts(
            trackingData.messages,
            trackingData.responseContent,
            trackingData.usageMetadata,
          )
        : null;

      const startTime = trackingData.startTime ?? Date.now() - trackingData.duration;

      return buildPayload({
        operationType: "CHAT",
        model: trackingData.model,
        requestId: trackingData.requestId,
        startTime,
        duration: trackingData.duration,
        provider: providerMeta.provider,
        modelSource: providerMeta.modelSource,
        middlewareSource: MIDDLEWARE_SOURCE,
        usageMetadata: trackingData.usageMetadata,
        providerFields: {
          temperature: trackingData.temperature,
          systemFingerprint: trackingData.systemFingerprint,
          modelHost: modelHostForOpenAI(trackingData.providerInfo),
          requestedServiceTier: trackingData.requestedServiceTier,
          actualServiceTier: trackingData.actualServiceTier,
        },
        usage: {
          prompt_tokens: trackingData.promptTokens,
          completion_tokens: trackingData.completionTokens,
          total_tokens: trackingData.totalTokens,
          reasoning_tokens: trackingData.reasoningTokens,
          cached_tokens: trackingData.cachedTokens,
          cache_creation_tokens: trackingData.cacheCreationTokens,
          cache_creation_12h_tokens: trackingData.cacheCreation12hTokens,
        },
        stopReason: mapStopReason(trackingData.finishReason, logger),
        isStreamed: trackingData.isStreamed || false,
        timeToFirstToken: trackingData.timeToFirstToken,
        request: trackingData.messages ? { messages: trackingData.messages } : undefined,
        promptData,
      });
    })
    .then(async (payload) => {
      try {
        await sendToRevenium(payload, trackingData.enforcementScope);
      } finally {
        printUsageSummary(payload);
      }
    })
    .catch((error) => {
      logger.warn("Usage tracking failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      trackingData.onDeliveryFailure?.();
    });
}

export function trackFailedCall({ startTime, error, ...call }: FailedCallTracking): void {
  trackUsageAsync({
    ...call,
    usageMetadata: withProviderError(call.usageMetadata, error, OpenAI.APIUserAbortError),
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    duration: Date.now() - startTime,
    finishReason: "error",
  });
}

async function withFailedCallMetering<T>(
  call: () => Promise<T>,
  metadata: UsageMetadata | undefined,
  meterFailure: (failureMetadata: UsageMetadata | undefined) => void,
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!isCostLimitRefusal(error)) {
      meterFailure(withProviderError(metadata, error, OpenAI.APIUserAbortError));
    }
    throw error;
  }
}

export function trackEmbeddingsUsageAsync(trackingData: {
  transactionId: string;
  model: string;
  promptTokens: number;
  totalTokens: number;
  duration: number;
  usageMetadata?: UsageMetadata;
  requestStartTime: number;
  providerInfo?: ProviderInfo;
  enforcementScope?: EnforcementCriteria;
  failed?: boolean;
}): void {
  const logger = getLogger();
  const providerMeta = getProviderMetadata(trackingData.providerInfo);

  buildPayload({
    operationType: "EMBED",
    model: trackingData.model,
    requestId: trackingData.transactionId,
    startTime: trackingData.requestStartTime,
    duration: trackingData.duration,
    provider: providerMeta.provider,
    modelSource: providerMeta.modelSource,
    middlewareSource: MIDDLEWARE_SOURCE,
    usageMetadata: trackingData.usageMetadata,
    providerFields: { modelHost: modelHostForOpenAI(trackingData.providerInfo) },
    usage: {
      prompt_tokens: trackingData.failed ? 0 : trackingData.promptTokens,
      total_tokens: trackingData.failed ? 0 : trackingData.totalTokens,
    },
    stopReason: trackingData.failed ? ERROR_STOP_REASON : "END",
    isStreamed: false,
  })
    .then(async (payload) => {
      try {
        await sendToRevenium(payload, trackingData.enforcementScope);
      } finally {
        printUsageSummary(payload);
      }
    })
    .catch((error) => {
      logger.warn("Embeddings tracking failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
}

async function withServerRegion(
  payload: ReveniumPayload,
  providerInfo: ProviderInfo,
): Promise<ReveniumPayload> {
  if (providerInfo.isAzure) return payload;
  return { ...payload, region: payload.region ?? (await getRegion()) ?? undefined };
}

function withAzureModelName(
  payload: ReveniumPayload,
  request: any,
  providerInfo: ProviderInfo,
  modelNamedBy: (deployment: string) => string | undefined,
): ReveniumPayload {
  if (!providerInfo.isAzure || typeof request?.model !== "string") return payload;
  const model = modelNamedBy(request.model);
  return model ? { ...payload, model } : payload;
}

export function trackImageUsageAsync(
  operationSubtype: ImageOperationSubtype,
  response: any,
  request: any,
  startTime: number,
  duration: number,
  config: any,
  providerInfo: ProviderInfo,
  metadata?: UsageMetadata,
  extra?: ImagePayloadExtra,
  enforcementScope?: EnforcementCriteria,
): void {
  const logger = getLogger();
  const providerMeta = getProviderMetadata(providerInfo);

  void (async () => {
    try {
      const payload = await withServerRegion(
        withAzureModelName(
          buildImagePayload(
            operationSubtype,
            response,
            request,
            startTime,
            duration,
            providerMeta.provider,
            providerMeta.modelSource,
            MIDDLEWARE_SOURCE,
            metadata,
            extra,
          ),
          request,
          providerInfo,
          azureImageModelName,
        ),
        providerInfo,
      );
      try {
        await sendToRevenium(payload, enforcementScope);
      } finally {
        printUsageSummary(payload);
      }
    } catch (error) {
      logger.warn("Image tracking failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
}

export function trackAudioUsageAsync(
  operationSubtype: AudioOperationSubtype | LegacyAudioOperationSubtype,
  response: any,
  request: any,
  startTime: number,
  duration: number,
  config: any,
  providerInfo: ProviderInfo,
  metadata?: UsageMetadata,
  enforcementScope?: EnforcementCriteria,
  extra?: AudioPayloadExtra,
): void {
  const logger = getLogger();
  const providerMeta = getProviderMetadata(providerInfo);

  void (async () => {
    try {
      const payload = await withServerRegion(
        withAzureModelName(
          buildAudioPayload(
            operationSubtype,
            response,
            request,
            startTime,
            duration,
            providerMeta.provider,
            providerMeta.modelSource,
            MIDDLEWARE_SOURCE,
            metadata,
            extra,
          ),
          request,
          providerInfo,
          (deployment) => azureAudioModelName(deployment, operationSubtype),
        ),
        providerInfo,
      );
      try {
        await sendToRevenium(payload, enforcementScope);
      } finally {
        printUsageSummary(payload);
      }
    } catch (error) {
      logger.warn("Audio tracking failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
}

export function enforcementScopeFor(
  providerInfo: ProviderInfo,
  model: string | null | undefined,
  metadata?: UsageMetadata,
): EnforcementCriteria {
  return buildEnforcementCriteria(
    metadata,
    model ?? undefined,
    getProviderMetadata(providerInfo).provider,
  );
}

export function toInputMessages(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [{ role: "user" as const, content: input }];
}

export class CompletionsInterface {
  constructor(
    private client: OpenAI,
    private config: Config,
    private providerInfo: ProviderInfo,
  ) {}

  create(
    params: OpenAI.ChatCompletionCreateParamsNonStreaming,
    metadata?: UsageMetadata,
  ): Promise<OpenAI.ChatCompletion>;
  create(
    params: OpenAI.ChatCompletionCreateParamsStreaming,
    metadata?: UsageMetadata,
  ): Promise<Stream<OpenAI.ChatCompletionChunk>>;
  create(
    params: OpenAI.ChatCompletionCreateParams,
    metadata?: UsageMetadata,
  ): Promise<OpenAI.ChatCompletion | Stream<OpenAI.ChatCompletionChunk>>;
  async create(
    params: OpenAI.ChatCompletionCreateParams,
    metadata?: UsageMetadata,
  ): Promise<OpenAI.ChatCompletion | Stream<OpenAI.ChatCompletionChunk>> {
    return runWithCallConfig(this.config, () =>
      isStreamRequest(params)
        ? this.meteredProviderStream(params, metadata)
        : this.meteredCreate(params, metadata),
    );
  }

  async parse<
    Params extends ChatCompletionParseParams,
    ParsedT = ExtractParsedContentFromParams<Params>,
  >(params: Params, metadata?: UsageMetadata): Promise<ParsedChatCompletion<ParsedT>> {
    validateInputTools(params.tools);
    const completion = await this.create(params, metadata);
    return parseChatCompletion<Params, ParsedT>(completion, params);
  }

  private async meteredCreate(
    params: OpenAI.ChatCompletionCreateParamsNonStreaming,
    callMetadata?: UsageMetadata,
  ): Promise<OpenAI.ChatCompletion> {
    const { metadata, cleanParams } = resolveCallMetadata(params, callMetadata);
    const enforcementScope = enforcementScopeFor(this.providerInfo, params.model, metadata);
    await enforceCostControls(enforcementScope);

    const startTime = Date.now();
    const requestId = randomUUID();
    const requestFields = readRequestFields(params);

    try {
      const { result: response, meteredElsewhere } = await runProviderCall(
        MIDDLEWARE_SOURCE,
        metadata,
        () => this.client.chat.completions.create(cleanParams),
      );

      if (meteredElsewhere) return response;

      const duration = Date.now() - startTime;
      const responseContent = response.choices[0]?.message?.content;

      trackUsageAsync({
        requestId: response.id || requestId,
        model: response.model,
        promptTokens: response.usage?.prompt_tokens || 0,
        completionTokens: response.usage?.completion_tokens || 0,
        totalTokens: response.usage?.total_tokens || 0,
        reasoningTokens: response.usage?.completion_tokens_details?.reasoning_tokens,
        cachedTokens: response.usage?.prompt_tokens_details?.cached_tokens,
        duration,
        finishReason: response.choices[0]?.finish_reason || null,
        usageMetadata: metadata,
        isStreamed: false,
        providerInfo: this.providerInfo,
        messages: params.messages,
        responseContent:
          responseContent && shouldCapturePrompts(metadata)
            ? sanitizeCredentials(responseContent)
            : undefined,
        enforcementScope,
        ...requestFields,
        systemFingerprint: response.system_fingerprint ?? undefined,
        actualServiceTier: readServiceTier(response.service_tier),
      });

      return response;
    } catch (error) {
      return this.rethrowFailedCall(error, {
        requestId,
        model: params.model,
        startTime,
        usageMetadata: metadata,
        isStreamed: false,
        messages: params.messages,
        enforcementScope,
        ...requestFields,
      });
    }
  }

  private rethrowFailedCall(
    error: unknown,
    failedCall: Omit<FailedCallTracking, "providerInfo" | "error">,
  ): never {
    if (!isCostLimitRefusal(error)) {
      trackFailedCall({ ...failedCall, error, providerInfo: this.providerInfo });
    }
    throw error;
  }

  async createStreaming(
    params: OpenAI.ChatCompletionCreateParamsStreaming,
    metadata?: UsageMetadata,
  ): Promise<StreamingWrapper> {
    return runWithCallConfig(this.config, () => this.meteredStreamingWrapper(params, metadata));
  }

  private async meteredProviderStream(
    params: OpenAI.ChatCompletionCreateParamsStreaming,
    callMetadata?: UsageMetadata,
  ): Promise<Stream<OpenAI.ChatCompletionChunk>> {
    const { stream, meter } = await this.openStreamForCall(params, callMetadata);
    return instrumentProviderStream(stream, meter);
  }

  private async meteredStreamingWrapper(
    params: OpenAI.ChatCompletionCreateParamsStreaming,
    callMetadata?: UsageMetadata,
  ): Promise<StreamingWrapper> {
    const { stream, meter } = await this.openStreamForCall(params, callMetadata);
    return meter(stream);
  }

  private async openStreamForCall(
    params: OpenAI.ChatCompletionCreateParamsStreaming,
    callMetadata?: UsageMetadata,
  ): Promise<MeteredChatStream> {
    const { metadata, cleanParams } = resolveCallMetadata(params, callMetadata);
    const enforcementScope = enforcementScopeFor(this.providerInfo, params.model, metadata);
    await enforceCostControls(enforcementScope);
    const startTime = Date.now();

    try {
      return await this.openMeteredStream(cleanParams, metadata, enforcementScope, startTime);
    } catch (error) {
      return this.rethrowFailedCall(error, {
        requestId: randomUUID(),
        model: params.model,
        startTime,
        usageMetadata: metadata,
        isStreamed: true,
        messages: params.messages,
        enforcementScope,
        ...readRequestFields(params),
      });
    }
  }

  private async openMeteredStream(
    params: OpenAI.ChatCompletionCreateParamsStreaming,
    metadata: UsageMetadata | undefined,
    enforcementScope: EnforcementCriteria,
    startTime: number,
  ): Promise<MeteredChatStream> {
    const { result: stream, meteredElsewhere } = await runProviderCall(
      MIDDLEWARE_SOURCE,
      metadata,
      () =>
        this.client.chat.completions.create({
          ...params,
          stream: true,
          stream_options: { ...params.stream_options, include_usage: true },
        }),
    );

    const meter = (source: AsyncIterable<OpenAI.ChatCompletionChunk>) =>
      new StreamingWrapper(
        source,
        this.config,
        this.providerInfo,
        params.model,
        params.messages,
        meteredElsewhere ? skipTracking : trackUsageAsync,
        metadata,
        params.stream_options?.include_usage === true,
        startTime,
        enforcementScope,
        stream.controller?.signal,
        readRequestFields(params),
      );

    return { stream, meter };
  }
}

export class ChatInterface {
  constructor(
    private client: OpenAI,
    private config: Config,
    private providerInfo: ProviderInfo,
  ) {}

  completions(): CompletionsInterface {
    return new CompletionsInterface(this.client, this.config, this.providerInfo);
  }
}

export class EmbeddingsInterface {
  constructor(
    private client: OpenAI,
    private config: Config,
    private providerInfo: ProviderInfo,
  ) {}

  async create(
    params: OpenAI.EmbeddingCreateParams,
    metadata?: UsageMetadata,
  ): Promise<OpenAI.CreateEmbeddingResponse> {
    return runWithCallConfig(this.config, () => this.meteredCreate(params, metadata));
  }

  private async meteredCreate(
    params: OpenAI.EmbeddingCreateParams,
    callMetadata?: UsageMetadata,
  ): Promise<OpenAI.CreateEmbeddingResponse> {
    const { metadata, cleanParams } = resolveCallMetadata(params, callMetadata);
    const enforcementScope = enforcementScopeFor(this.providerInfo, params.model, metadata);
    await enforceCostControls(enforcementScope);
    const startTime = Date.now();
    const requestId = randomUUID();

    const { result: response, meteredElsewhere } = await withFailedCallMetering(
      () =>
        runProviderCall(MIDDLEWARE_SOURCE, metadata, () =>
          this.client.embeddings.create(cleanParams),
        ),
      metadata,
      (failureMetadata) =>
        trackEmbeddingsUsageAsync({
          transactionId: requestId,
          model: params.model,
          promptTokens: 0,
          totalTokens: 0,
          duration: Date.now() - startTime,
          usageMetadata: failureMetadata,
          requestStartTime: startTime,
          providerInfo: this.providerInfo,
          enforcementScope,
          failed: true,
        }),
    );

    if (meteredElsewhere) return response;

    trackEmbeddingsUsageAsync({
      transactionId: requestId,
      model: response.model,
      promptTokens: response.usage.prompt_tokens,
      totalTokens: response.usage.total_tokens,
      duration: Date.now() - startTime,
      usageMetadata: metadata,
      requestStartTime: startTime,
      providerInfo: this.providerInfo,
      enforcementScope,
    });

    return response;
  }
}

export class ImagesInterface {
  constructor(
    private originalImages: OpenAI.Images,
    private config: Config,
    private providerInfo: ProviderInfo,
  ) {}

  async generate(params: OpenAI.ImageGenerateParams, metadata?: UsageMetadata): Promise<any> {
    return runWithCallConfig(this.config, () => this.meteredGenerate(params, metadata));
  }

  private async meteredGenerate(
    params: OpenAI.ImageGenerateParams,
    callMetadata?: UsageMetadata,
  ): Promise<any> {
    const { metadata, cleanParams } = resolveCallMetadata(params, callMetadata);
    const enforcementScope = enforcementScopeFor(
      this.providerInfo,
      params.model || DEFAULT_IMAGE_MODEL,
      metadata,
    );
    await enforceCostControls(enforcementScope);
    const startTime = Date.now();
    const response = await this.requestImages(
      "generation",
      params,
      startTime,
      metadata,
      enforcementScope,
      () => this.originalImages.generate(cleanParams),
    );

    if (isStreamRequest(params) && isAsyncIterable(response)) {
      return instrumentImageStream(
        response,
        "generation",
        params,
        startTime,
        this.config,
        this.providerInfo,
        metadata,
        enforcementScope,
        trackImageUsageAsync,
      );
    }

    trackImageUsageAsync(
      "generation",
      response,
      params,
      startTime,
      Date.now() - startTime,
      this.config,
      this.providerInfo,
      metadata,
      undefined,
      enforcementScope,
    );
    return response;
  }

  async edit(params: OpenAI.ImageEditParams, metadata?: UsageMetadata): Promise<any> {
    return runWithCallConfig(this.config, () => this.meteredEdit(params, metadata));
  }

  private async meteredEdit(
    params: OpenAI.ImageEditParams,
    callMetadata?: UsageMetadata,
  ): Promise<any> {
    const { metadata, cleanParams } = resolveCallMetadata(params, callMetadata);
    const enforcementScope = enforcementScopeFor(
      this.providerInfo,
      params.model || DEFAULT_IMAGE_MODEL,
      metadata,
    );
    await enforceCostControls(enforcementScope);
    const startTime = Date.now();
    const response = await this.requestImages(
      "edit",
      params,
      startTime,
      metadata,
      enforcementScope,
      () => this.originalImages.edit(cleanParams),
    );

    if (isStreamRequest(params) && isAsyncIterable(response)) {
      return instrumentImageStream(
        response,
        "edit",
        params,
        startTime,
        this.config,
        this.providerInfo,
        metadata,
        enforcementScope,
        trackImageUsageAsync,
      );
    }

    trackImageUsageAsync(
      "edit",
      response,
      params,
      startTime,
      Date.now() - startTime,
      this.config,
      this.providerInfo,
      metadata,
      undefined,
      enforcementScope,
    );
    return response;
  }

  async createVariation(
    params: OpenAI.ImageCreateVariationParams,
    metadata?: UsageMetadata,
  ): Promise<any> {
    return runWithCallConfig(this.config, () => this.meteredCreateVariation(params, metadata));
  }

  private async meteredCreateVariation(
    params: OpenAI.ImageCreateVariationParams,
    callMetadata?: UsageMetadata,
  ): Promise<any> {
    const { metadata, cleanParams } = resolveCallMetadata(params, callMetadata);
    const enforcementScope = enforcementScopeFor(
      this.providerInfo,
      params.model || DEFAULT_IMAGE_MODEL,
      metadata,
    );
    await enforceCostControls(enforcementScope);
    const startTime = Date.now();
    const response = await this.requestImages(
      "variation",
      params,
      startTime,
      metadata,
      enforcementScope,
      () => this.originalImages.createVariation(cleanParams),
    );
    const duration = Date.now() - startTime;
    trackImageUsageAsync(
      "variation",
      response,
      params,
      startTime,
      duration,
      this.config,
      this.providerInfo,
      metadata,
      undefined,
      enforcementScope,
    );
    return response;
  }

  private requestImages<T>(
    operationSubtype: ImageOperationSubtype,
    params: ImageRequest,
    startTime: number,
    metadata: UsageMetadata | undefined,
    enforcementScope: EnforcementCriteria,
    call: () => Promise<T>,
  ): Promise<T> {
    return withFailedCallMetering(call, metadata, (failureMetadata) =>
      trackImageUsageAsync(
        operationSubtype,
        undefined,
        params,
        startTime,
        Date.now() - startTime,
        this.config,
        this.providerInfo,
        failureMetadata,
        { failed: true, isStreamed: isStreamRequest(params) },
        enforcementScope,
      ),
    );
  }
}

interface AudioCallContext {
  config: Config;
  providerInfo: ProviderInfo;
  metadata?: UsageMetadata;
  enforcementScope: EnforcementCriteria;
}

async function meterAudioCall<T>(
  operationSubtype: AudioOperationSubtype,
  request: unknown,
  call: () => Promise<T>,
  { config, providerInfo, metadata, enforcementScope }: AudioCallContext,
): Promise<T> {
  const startTime = Date.now();
  const trackAudio = (
    response: T | undefined,
    usageMetadata: UsageMetadata | undefined,
    extra?: AudioPayloadExtra,
  ) =>
    trackAudioUsageAsync(
      operationSubtype,
      response,
      request,
      startTime,
      Date.now() - startTime,
      config,
      providerInfo,
      usageMetadata,
      enforcementScope,
      extra,
    );

  const response = await withFailedCallMetering(call, metadata, (failureMetadata) =>
    trackAudio(undefined, failureMetadata, { failed: true }),
  );
  trackAudio(response, metadata);
  return response;
}

export class AudioTranscriptionsInterface {
  constructor(
    private originalTranscriptions: OpenAI.Audio.Transcriptions,
    private config: Config,
    private providerInfo: ProviderInfo,
  ) {}

  async create(
    params: OpenAI.Audio.TranscriptionCreateParams,
    metadata?: UsageMetadata,
  ): Promise<any> {
    return runWithCallConfig(this.config, () => this.meteredCreate(params, metadata));
  }

  private async meteredCreate(
    params: OpenAI.Audio.TranscriptionCreateParams,
    callMetadata?: UsageMetadata,
  ): Promise<any> {
    const { metadata, cleanParams } = resolveCallMetadata(params, callMetadata);
    const enforcementScope = enforcementScopeFor(this.providerInfo, params.model, metadata);
    await enforceCostControls(enforcementScope);
    return meterAudioCall(
      "transcription",
      params,
      () =>
        this.originalTranscriptions.create(
          cleanParams as OpenAI.Audio.TranscriptionCreateParamsNonStreaming,
        ),
      { config: this.config, providerInfo: this.providerInfo, metadata, enforcementScope },
    );
  }
}

export class AudioTranslationsInterface {
  constructor(
    private originalTranslations: OpenAI.Audio.Translations,
    private config: Config,
    private providerInfo: ProviderInfo,
  ) {}

  async create(
    params: OpenAI.Audio.TranslationCreateParams,
    metadata?: UsageMetadata,
  ): Promise<any> {
    return runWithCallConfig(this.config, () => this.meteredCreate(params, metadata));
  }

  private async meteredCreate(
    params: OpenAI.Audio.TranslationCreateParams,
    callMetadata?: UsageMetadata,
  ): Promise<any> {
    const { metadata, cleanParams } = resolveCallMetadata(params, callMetadata);
    const enforcementScope = enforcementScopeFor(this.providerInfo, params.model, metadata);
    await enforceCostControls(enforcementScope);
    return meterAudioCall(
      "translation",
      params,
      () => this.originalTranslations.create(cleanParams),
      { config: this.config, providerInfo: this.providerInfo, metadata, enforcementScope },
    );
  }
}

export class AudioSpeechInterface {
  constructor(
    private originalSpeech: OpenAI.Audio.Speech,
    private config: Config,
    private providerInfo: ProviderInfo,
  ) {}

  async create(params: OpenAI.Audio.SpeechCreateParams, metadata?: UsageMetadata): Promise<any> {
    return runWithCallConfig(this.config, () => this.meteredCreate(params, metadata));
  }

  private async meteredCreate(
    params: OpenAI.Audio.SpeechCreateParams,
    callMetadata?: UsageMetadata,
  ): Promise<any> {
    const { metadata, cleanParams } = resolveCallMetadata(params, callMetadata);
    const enforcementScope = enforcementScopeFor(this.providerInfo, params.model, metadata);
    await enforceCostControls(enforcementScope);
    return meterAudioCall("tts", params, () => this.originalSpeech.create(cleanParams), {
      config: this.config,
      providerInfo: this.providerInfo,
      metadata,
      enforcementScope,
    });
  }
}

export class ResponsesInterface {
  private readonly ledger = new MeteredRequestLedger<PendingResponseContext>();

  constructor(
    private client: OpenAI,
    private config: Config,
    private providerInfo: ProviderInfo,
  ) {}

  create(
    params: Record<string, unknown> & { stream: true },
    metadata?: UsageMetadata,
  ): Promise<ResponsesStream>;
  create(
    params: Record<string, unknown> & { stream?: false | null },
    metadata?: UsageMetadata,
  ): Promise<ResponsesAPIResult>;
  create(
    params: Record<string, unknown> & { stream: boolean },
    metadata?: UsageMetadata,
  ): Promise<ResponsesAPIResult | ResponsesStream>;
  async create(
    params: Record<string, unknown>,
    metadata?: UsageMetadata,
  ): Promise<ResponsesAPIResult | ResponsesStream> {
    return runWithCallConfig(this.config, () => this.meteredCreate(params, metadata));
  }

  async parse<
    Params extends ResponseCreateParamsWithTools,
    ParsedT = ExtractParsedResponseContent<Params>,
  >(params: Params, metadata?: UsageMetadata): Promise<ParsedResponse<ParsedT>> {
    const response = await this.create(params as Record<string, unknown>, metadata);
    return parseResponse<Params, ParsedT>(response as unknown as OpenAIResponse, params);
  }

  private async meteredCreate(
    params: Record<string, unknown>,
    callMetadata?: UsageMetadata,
  ): Promise<ResponsesAPIResult | ResponsesStream> {
    const { metadata, cleanParams } = resolveCallMetadata(params, callMetadata);
    const responsesAPI = (this.client as unknown as OpenAIClientWithResponses).responses;
    if (!responsesAPI?.create) {
      throw new Error("Responses API not available in this OpenAI SDK version");
    }
    const enforcementScope = enforcementScopeFor(
      this.providerInfo,
      params.model as string,
      metadata,
    );
    await enforceCostControls(enforcementScope);

    const startTime = Date.now();
    const requestId = randomUUID();
    const isStreamed = Boolean(params.stream);
    const requestFields = readRequestFields(params);

    try {
      const result = await responsesAPI.create(cleanParams);

      if (isStreamed) {
        return this.instrumentStream(
          result as ResponsesStream,
          cleanParams,
          startTime,
          requestId,
          enforcementScope,
          metadata,
        );
      }

      const response = result as ResponsesAPIResult;

      if (!isTerminalResponseStatus(response.status)) {
        this.deferToCollection(response, cleanParams, enforcementScope, metadata);
        return response;
      }

      this.meterTerminalResponse({
        response,
        responseId: response.id || requestId,
        model: response.model || (params.model as string),
        duration: Date.now() - startTime,
        metadata,
        messages: toInputMessages(params.input),
        enforcementScope,
        requestFields,
      });

      return response;
    } catch (error) {
      if (!isCostLimitRefusal(error)) {
        trackFailedCall({
          requestId,
          model: params.model as string,
          startTime,
          error,
          usageMetadata: metadata,
          isStreamed,
          providerInfo: this.providerInfo,
          messages: toInputMessages(params.input),
          enforcementScope,
          ...requestFields,
        });
      }
      throw error;
    }
  }

  async retrieve(responseId: string, metadata?: UsageMetadata): Promise<ResponsesAPIResult> {
    return runWithCallConfig(this.config, () => this.meteredRetrieve(responseId, metadata));
  }

  private async meteredRetrieve(
    responseId: string,
    metadata?: UsageMetadata,
  ): Promise<ResponsesAPIResult> {
    const startTime = Date.now();
    const responsesAPI = (this.client as unknown as OpenAIClientWithResponses).responses;
    if (!responsesAPI?.retrieve) {
      throw new Error("Responses API not available in this OpenAI SDK version");
    }

    const response = await responsesAPI.retrieve(responseId);
    if (!isTerminalResponseStatus(response.status)) return response;

    const collectedResponseId = response.id || responseId;
    const pending = this.ledger.contextFor(collectedResponseId);
    const collectionMetadata = mergeCollectedMetadata(pending?.metadata, metadata);
    this.meterTerminalResponse({
      response,
      responseId: collectedResponseId,
      model: response.model ?? "",
      duration: jobDuration(response, Date.now() - startTime),
      startTime: epochSecondsToMillis(response.created_at),
      metadata: collectionMetadata,
      messages: pending?.messages ?? [],
      responseContent:
        response.output_text && shouldCapturePrompts(collectionMetadata)
          ? sanitizeCredentials(response.output_text)
          : undefined,
      enforcementScope: pending?.enforcementScope,
      requestFields: pending?.requestFields ?? {
        temperature: readTemperature(response.temperature),
      },
    });

    return response;
  }

  private deferToCollection(
    response: ResponsesAPIResult,
    params: Record<string, unknown>,
    enforcementScope: EnforcementCriteria,
    metadata?: UsageMetadata,
  ): void {
    if (response.id) {
      this.ledger.rememberContext(response.id, {
        metadata: mergeAgenticJobFields(metadata),
        messages: shouldCapturePrompts(metadata) ? toInputMessages(params.input) : undefined,
        enforcementScope,
        requestFields: readRequestFields(params),
      });
    }

    getLogger().info("Background response not metered until collected", {
      responseId: response.id,
      status: response.status,
      collectWith: "responses().retrieve(id)",
    });
  }

  private meterTerminalResponse(metering: {
    response: ResponsesAPIResult;
    responseId: string;
    model: string;
    duration: number;
    startTime?: number;
    metadata?: UsageMetadata;
    messages: unknown[];
    responseContent?: string;
    enforcementScope?: EnforcementCriteria;
    requestFields: OpenAIRequestFields;
  }): void {
    const { response, responseId } = metering;
    if (!this.ledger.claim(responseId)) return;

    trackUsageAsync({
      requestId: responseId,
      model: metering.model,
      ...extractResponsesUsage(response),
      duration: metering.duration,
      startTime: metering.startTime,
      finishReason: mapResponsesStatusToStopReason(
        response.status,
        response.incomplete_details?.reason,
        getLogger(),
      ),
      usageMetadata: withResponseIdempotencyKey(
        responseId,
        withProviderError(metering.metadata, responseFailure(response)),
      ),
      isStreamed: false,
      providerInfo: this.providerInfo,
      messages: metering.messages,
      responseContent: metering.responseContent,
      onDeliveryFailure: () => this.ledger.release(responseId),
      enforcementScope: metering.enforcementScope,
      ...metering.requestFields,
    });
  }

  async createStreaming(
    params: Record<string, unknown>,
    metadata?: UsageMetadata,
  ): Promise<ResponsesStream> {
    return this.create({ ...params, stream: true }, metadata);
  }

  private instrumentStream(
    stream: ResponsesStream,
    params: Record<string, unknown>,
    startTime: number,
    requestId: string,
    enforcementScope: EnforcementCriteria,
    metadata?: UsageMetadata,
  ): ResponsesStream {
    return instrumentProviderStream(stream, (source) =>
      this.meterResponseStream(source, params, startTime, requestId, enforcementScope, metadata),
    );
  }

  private async *meterResponseStream(
    stream: AsyncIterable<unknown>,
    params: Record<string, unknown>,
    startTime: number,
    requestId: string,
    enforcementScope: EnforcementCriteria,
    metadata?: UsageMetadata,
  ): AsyncGenerator<unknown> {
    let fullContent = "";
    let finalResponse: ResponsesAPIResult | null = null;
    let metered = false;
    let firstTokenTime: number | undefined;
    const capturePrompts = runWithCallConfig(this.config, () => shouldCapturePrompts(metadata));
    const maxPromptSize = runWithCallConfig(this.config, getMaxPromptSize);

    const track = (finishReason: string | null, error?: unknown) =>
      runWithCallConfig(this.config, () => {
        const responseId = finalResponse?.id;
        if (responseId && !this.ledger.claim(responseId)) return;
        const callMetadata = withProviderError(
          metadata,
          error ?? responseFailure(finalResponse),
          OpenAI.APIUserAbortError,
        );

        trackUsageAsync({
          timeToFirstToken: firstTokenTime ? firstTokenTime - startTime : undefined,
          requestId: responseId || requestId,
          model: finalResponse?.model || (params.model as string),
          ...extractResponsesUsage(finalResponse),
          duration: Date.now() - startTime,
          finishReason,
          usageMetadata: responseId
            ? withResponseIdempotencyKey(responseId, callMetadata)
            : callMetadata,
          isStreamed: true,
          providerInfo: this.providerInfo,
          messages: toInputMessages(params.input),
          responseContent: fullContent ? sanitizeCredentials(fullContent) : undefined,
          onDeliveryFailure: responseId ? () => this.ledger.release(responseId) : undefined,
          enforcementScope,
          ...readRequestFields(params),
        });
      });

    const appendOutput = (delta: string) => {
      if (fullContent.length >= maxPromptSize) return;

      fullContent += delta;
      if (fullContent.length > maxPromptSize) {
        fullContent = sanitizeCredentials(fullContent).slice(0, maxPromptSize);
      }
    };

    const resolvedStopReason = () =>
      finalResponse
        ? mapResponsesStatusToStopReason(
            finalResponse.status,
            finalResponse.incomplete_details?.reason,
            getLogger(),
          )
        : "cancelled";

    try {
      for await (const chunk of stream as AsyncIterable<Record<string, unknown>>) {
        if (chunk.type === "response.output_text.delta" && chunk.delta) {
          firstTokenTime ??= Date.now();
          if (capturePrompts) appendOutput(chunk.delta as string);
        }
        if (TERMINAL_RESPONSE_EVENTS.has(chunk.type as string) && chunk.response) {
          finalResponse = chunk.response as ResponsesAPIResult;
        }
        yield chunk;
      }

      metered = true;
      track(resolvedStopReason());
    } catch (error) {
      metered = true;
      track("error", error);
      throw error;
    } finally {
      if (!metered) track(resolvedStopReason());
    }
  }
}
