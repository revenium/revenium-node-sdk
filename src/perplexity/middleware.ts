import OpenAI from "openai";
import type { Stream } from "openai/core/streaming";
import { randomUUID } from "crypto";
import { Config, UsageMetadata } from "../_core/types/index.js";
import { getLogger } from "../_core/config/manager.js";
import { sendToRevenium } from "../_core/metering/api-client.js";
import { buildPayload } from "../_core/metering/payload-builder.js";
import { readTemperature } from "../_core/metering/provider-call-fields.js";
import { mapStopReason } from "../_core/stop-reason-mapper.js";
import { printUsageSummary } from "../_core/prompt/summary-printer.js";
import {
  shouldCapturePrompts,
  sanitizeCredentials,
  getMaxPromptSize,
  extractPrompts,
} from "../_core/prompt/extraction.js";
import { runProviderCall } from "../_core/metering/metering-context.js";
import { resolveConfig, runWithCallConfig } from "../_core/config/call-config.js";
import { isCostLimitRefusal } from "../_core/resilience/error-handler.js";
import { resolveCallMetadata, withProviderError } from "../_core/metadata/metadata-builder.js";
import {
  instrumentProviderStream,
  isStreamRequest,
  streamEndReason,
} from "../_core/streaming/provider-stream.js";
import {
  buildEnforcementCriteria,
  enforceCostControls,
  type EnforcementCriteria,
} from "../_core/enforcement/evaluator.js";
import type { PerplexityCost } from "./types.js";

interface PerplexityCompletionResponse {
  id?: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cost?: PerplexityCost;
  };
  choices?: Array<{
    message?: { content?: string };
    finish_reason?: string | null;
  }>;
  [key: string]: unknown;
}

interface MeteredChatStream {
  stream: Stream<OpenAI.ChatCompletionChunk>;
  meter: (source: AsyncIterable<OpenAI.ChatCompletionChunk>) => StreamingWrapper;
}

const MIDDLEWARE_SOURCE = "revenium-perplexity-node";
const PROVIDER = "Perplexity";

export type TrackUsageFn = typeof trackUsageAsync;

type FailedCallTracking = Pick<
  Parameters<TrackUsageFn>[0],
  | "requestId"
  | "model"
  | "usageMetadata"
  | "isStreamed"
  | "messages"
  | "enforcementScope"
  | "temperature"
> & { startTime: number };

const skipTracking: TrackUsageFn = () => undefined;

export function trackUsageAsync(trackingData: {
  requestId: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  duration: number;
  finishReason: string | null;
  usageMetadata?: UsageMetadata;
  isStreamed?: boolean;
  timeToFirstToken?: number;
  cost?: PerplexityCost;
  responseFormat?: { type: string; json_schema?: { name: string } } | string;
  messages?: any;
  responseContent?: string;
  enforcementScope?: EnforcementCriteria;
  temperature?: number;
}): void {
  const logger = getLogger();

  const promptData = trackingData.messages
    ? extractPrompts(
        trackingData.messages,
        trackingData.responseContent,
        trackingData.usageMetadata,
      )
    : null;

  const startTime = Date.now() - trackingData.duration;

  const attributes: Record<string, unknown> = {};
  if (trackingData.responseFormat) {
    if (typeof trackingData.responseFormat === "object" && trackingData.responseFormat !== null) {
      const formatType = trackingData.responseFormat.type;
      if (formatType) {
        attributes.response_format_type = formatType;
        if (formatType === "json_schema") {
          const schemaName = trackingData.responseFormat.json_schema?.name;
          if (schemaName) {
            attributes.response_format_schema_name = schemaName;
          }
        }
      }
    } else {
      attributes.response_format = trackingData.responseFormat;
    }
  }

  const costFields = trackingData.cost
    ? {
        inputTokenCost: trackingData.cost.input_tokens_cost,
        outputTokenCost: trackingData.cost.output_tokens_cost,
        totalCost: trackingData.cost.total_cost,
      }
    : {};

  buildPayload({
    operationType: "CHAT",
    model: trackingData.model,
    requestId: trackingData.requestId,
    startTime,
    duration: trackingData.duration,
    provider: PROVIDER,
    modelSource: "PERPLEXITY",
    middlewareSource: MIDDLEWARE_SOURCE,
    usageMetadata: trackingData.usageMetadata,
    providerFields: { temperature: trackingData.temperature },
    usage: {
      prompt_tokens: trackingData.promptTokens,
      completion_tokens: trackingData.completionTokens,
      total_tokens: trackingData.totalTokens,
    },
    stopReason: mapStopReason(trackingData.finishReason, logger),
    isStreamed: trackingData.isStreamed || false,
    timeToFirstToken: trackingData.timeToFirstToken,
    request: trackingData.messages ? { messages: trackingData.messages } : undefined,
    promptData,
    attributes: Object.keys(attributes).length > 0 ? attributes : undefined,
  })
    .then(async (payload) => {
      Object.assign(payload, costFields);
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
    });
}

function rethrowFailedCall(error: unknown, { startTime, ...call }: FailedCallTracking): never {
  if (!isCostLimitRefusal(error)) {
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
  throw error;
}

export class StreamingWrapper implements AsyncIterable<any> {
  private stream: AsyncIterable<any>;
  private model: string;
  private startTime: number;
  private transactionId: string;
  private metadata?: UsageMetadata;
  private responseFormat?: { type: string; json_schema?: { name: string } } | string;
  private messages: any;
  private accumulatedContent: string = "";
  private trackFn: TrackUsageFn;
  private callConfig: Config | null;
  private capturePrompts: boolean;
  private maxPromptSize: number;
  private enforcementScope?: EnforcementCriteria;
  private abortSignal?: AbortSignal;
  private temperature?: number;

  constructor(
    stream: AsyncIterable<any>,
    model: string,
    startTime: number,
    transactionId: string,
    metadata?: UsageMetadata,
    responseFormat?: { type: string; json_schema?: { name: string } } | string,
    messages?: any,
    trackFn: TrackUsageFn = trackUsageAsync,
    callConfig: Config | null = resolveConfig(),
    enforcementScope?: EnforcementCriteria,
    abortSignal?: AbortSignal,
    temperature?: number,
  ) {
    this.stream = stream;
    this.model = model;
    this.startTime = startTime;
    this.transactionId = transactionId;
    this.metadata = metadata;
    this.responseFormat = responseFormat;
    this.messages = messages || [];
    this.trackFn = trackFn;
    this.callConfig = callConfig;
    this.enforcementScope = enforcementScope;
    this.abortSignal = abortSignal;
    this.temperature = temperature;
    this.capturePrompts = runWithCallConfig(callConfig, () => shouldCapturePrompts(metadata));
    this.maxPromptSize = runWithCallConfig(callConfig, getMaxPromptSize);
  }

  private track(trackingData: Parameters<TrackUsageFn>[0]): void {
    runWithCallConfig(this.callConfig, () =>
      this.trackFn({
        ...trackingData,
        enforcementScope: this.enforcementScope,
        temperature: this.temperature,
      }),
    );
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<any> {
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let costData: PerplexityCost | undefined;
    let firstChunkTime: number | null = null;
    let timeToFirstToken = 0;
    let completed = false;
    let lastFinishReason: string | null = null;

    try {
      for await (const chunk of this.stream) {
        if (!firstChunkTime && chunk.choices?.[0]?.delta?.content) {
          firstChunkTime = Date.now();
          timeToFirstToken = firstChunkTime - this.startTime;
        }

        if (chunk.choices?.[0]?.delta?.content && this.capturePrompts) {
          const remaining = this.maxPromptSize - this.accumulatedContent.length;
          if (remaining > 0) {
            this.accumulatedContent += chunk.choices[0].delta.content.slice(0, remaining);
          }
        }

        if (chunk.usage) {
          inputTokens = chunk.usage.prompt_tokens || 0;
          outputTokens = chunk.usage.completion_tokens || 0;
          totalTokens = chunk.usage.total_tokens || 0;
          if (chunk.usage.cost) {
            costData = chunk.usage.cost;
          }
        }

        if (chunk.choices?.[0]?.finish_reason) {
          lastFinishReason = chunk.choices[0].finish_reason;
        }

        yield chunk;
      }

      completed = true;
      const duration = Date.now() - this.startTime;

      this.track({
        requestId: this.transactionId,
        model: this.model,
        promptTokens: inputTokens,
        completionTokens: outputTokens,
        totalTokens,
        duration,
        finishReason: streamEndReason(lastFinishReason, this.abortSignal),
        usageMetadata: this.metadata,
        isStreamed: true,
        timeToFirstToken,
        cost: costData,
        responseFormat: this.responseFormat,
        messages: this.messages,
        responseContent: this.accumulatedContent
          ? sanitizeCredentials(this.accumulatedContent)
          : undefined,
      });
    } catch (error: any) {
      completed = true;
      const duration = Date.now() - this.startTime;

      this.track({
        requestId: this.transactionId,
        model: this.model,
        promptTokens: inputTokens,
        completionTokens: outputTokens,
        totalTokens,
        duration,
        finishReason: "error",
        usageMetadata: withProviderError(this.metadata, error, OpenAI.APIUserAbortError),
        isStreamed: true,
        messages: this.messages,
        responseContent: this.accumulatedContent
          ? sanitizeCredentials(this.accumulatedContent)
          : undefined,
      });

      throw error;
    } finally {
      if (!completed) {
        const duration = Date.now() - this.startTime;

        this.track({
          requestId: this.transactionId,
          model: this.model,
          promptTokens: inputTokens,
          completionTokens: outputTokens,
          totalTokens,
          duration,
          finishReason: lastFinishReason ?? "cancelled",
          usageMetadata: this.metadata,
          isStreamed: true,
          timeToFirstToken,
          cost: costData,
          responseFormat: this.responseFormat,
          messages: this.messages,
          responseContent: this.accumulatedContent
            ? sanitizeCredentials(this.accumulatedContent)
            : undefined,
        });
      }
    }
  }
}

export class CompletionsInterface {
  constructor(
    private client: OpenAI,
    private config: Config,
  ) {}

  async create(
    params: OpenAI.Chat.ChatCompletionCreateParams,
    metadata?: UsageMetadata,
  ): Promise<any> {
    return runWithCallConfig(this.config, () =>
      isStreamRequest(params)
        ? this.meteredProviderStream(params, metadata)
        : this.meteredCreate(params, metadata),
    );
  }

  private async meteredCreate(
    params: OpenAI.Chat.ChatCompletionCreateParams,
    callMetadata?: UsageMetadata,
  ): Promise<any> {
    const { metadata, cleanParams } = resolveCallMetadata(params, callMetadata);
    const enforcementScope = buildEnforcementCriteria(metadata, params.model, PROVIDER);
    await enforceCostControls(enforcementScope);
    const startTime = Date.now();
    const transactionId = randomUUID();
    const temperature = readTemperature(params.temperature);

    try {
      const { result: response, meteredElsewhere } = await runProviderCall(
        MIDDLEWARE_SOURCE,
        metadata,
        () => this.client.chat.completions.create(cleanParams),
      );

      if (meteredElsewhere) return response;

      const duration = Date.now() - startTime;

      const perplexityResponse = response as unknown as PerplexityCompletionResponse;
      if (perplexityResponse.usage) {
        const usage = perplexityResponse.usage;
        const responseContent = perplexityResponse.choices?.[0]?.message?.content || undefined;

        trackUsageAsync({
          requestId: perplexityResponse.id || transactionId,
          model: params.model,
          promptTokens: usage.prompt_tokens,
          completionTokens: usage.completion_tokens,
          totalTokens: usage.total_tokens,
          duration,
          finishReason: perplexityResponse.choices?.[0]?.finish_reason || null,
          usageMetadata: metadata,
          isStreamed: false,
          cost: usage.cost,
          responseFormat: params.response_format,
          messages: params.messages,
          responseContent:
            responseContent && shouldCapturePrompts(metadata)
              ? sanitizeCredentials(responseContent)
              : undefined,
          enforcementScope,
          temperature,
        });
      }

      return response;
    } catch (error) {
      return rethrowFailedCall(error, {
        requestId: transactionId,
        model: params.model,
        startTime,
        usageMetadata: metadata,
        isStreamed: false,
        messages: params.messages,
        enforcementScope,
        temperature,
      });
    }
  }

  async createStreaming(
    params: OpenAI.Chat.ChatCompletionCreateParams,
    metadata?: UsageMetadata,
  ): Promise<StreamingWrapper> {
    return runWithCallConfig(this.config, () => this.meteredStreamingWrapper(params, metadata));
  }

  private async meteredProviderStream(
    params: OpenAI.Chat.ChatCompletionCreateParams,
    callMetadata?: UsageMetadata,
  ): Promise<Stream<OpenAI.ChatCompletionChunk>> {
    const { stream, meter } = await this.openStreamForCall(params, callMetadata);
    return instrumentProviderStream(stream, meter);
  }

  private async meteredStreamingWrapper(
    params: OpenAI.Chat.ChatCompletionCreateParams,
    callMetadata?: UsageMetadata,
  ): Promise<StreamingWrapper> {
    const { stream, meter } = await this.openStreamForCall(params, callMetadata);
    return meter(stream);
  }

  private async openStreamForCall(
    params: OpenAI.Chat.ChatCompletionCreateParams,
    callMetadata?: UsageMetadata,
  ): Promise<MeteredChatStream> {
    const { metadata, cleanParams } = resolveCallMetadata(params, callMetadata);
    const enforcementScope = buildEnforcementCriteria(metadata, params.model, PROVIDER);
    await enforceCostControls(enforcementScope);
    const startTime = Date.now();
    const transactionId = randomUUID();
    const temperature = readTemperature(params.temperature);

    try {
      const { result: stream, meteredElsewhere } = await runProviderCall(
        MIDDLEWARE_SOURCE,
        metadata,
        () =>
          this.client.chat.completions.create({
            ...cleanParams,
            stream: true,
          }),
      );

      const meter = (source: AsyncIterable<OpenAI.ChatCompletionChunk>) =>
        new StreamingWrapper(
          source,
          params.model,
          startTime,
          transactionId,
          metadata,
          params.response_format,
          params.messages,
          meteredElsewhere ? skipTracking : trackUsageAsync,
          this.config,
          enforcementScope,
          stream.controller?.signal,
          temperature,
        );

      return { stream, meter };
    } catch (error) {
      return rethrowFailedCall(error, {
        requestId: transactionId,
        model: params.model,
        startTime,
        usageMetadata: metadata,
        isStreamed: true,
        messages: params.messages,
        enforcementScope,
        temperature,
      });
    }
  }
}

export class ChatInterface {
  constructor(
    private client: OpenAI,
    private config: Config,
  ) {}

  completions(): CompletionsInterface {
    return new CompletionsInterface(this.client, this.config);
  }
}
