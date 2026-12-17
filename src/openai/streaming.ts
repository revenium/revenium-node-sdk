import OpenAI from "openai";
import { randomUUID } from "crypto";
import { Config, UsageMetadata } from "../_core/types/index.js";
import { ProviderInfo } from "./provider-detection.js";
import {
  shouldCapturePrompts,
  sanitizeCredentials,
  getMaxPromptSize,
} from "../_core/prompt/extraction.js";
import { runWithCallConfig } from "../_core/config/call-config.js";
import type { EnforcementCriteria } from "../_core/enforcement/evaluator.js";
import { streamEndReason } from "../_core/streaming/provider-stream.js";
import { withProviderError } from "../_core/metadata/metadata-builder.js";
import { readServiceTier } from "../_core/metering/provider-call-fields.js";
import type { OpenAIRequestFields } from "./middleware.js";

export type TrackUsageFn = (data: any) => void;

interface StreamOutcome {
  timeToFirstToken?: number;
  error?: unknown;
}

const isPrimaryChoice = (choice: { index?: number | null }): boolean =>
  choice.index === 0 || choice.index === undefined || choice.index === null;

const isUsageOnlyChunk = (chunk: OpenAI.ChatCompletionChunk): boolean =>
  chunk.choices.length === 0 && Boolean(chunk.usage);

export class StreamingWrapper implements AsyncIterable<OpenAI.ChatCompletionChunk> {
  private stream: AsyncIterable<OpenAI.ChatCompletionChunk>;
  private config: Config;
  private providerInfo: ProviderInfo;
  private model: string;
  private responseModel?: string;
  private metadata?: UsageMetadata;
  private startTime: number;
  private firstTokenTime?: number;
  private requestId: string;
  private usage: any = {};
  private messages: any[];
  private accumulatedContent: string = "";
  private finishReason: string | null = null;
  private trackFn: TrackUsageFn;
  private capturePrompts: boolean;
  private maxPromptSize: number;
  private forwardUsageChunk: boolean;
  private enforcementScope?: EnforcementCriteria;
  private abortSignal?: AbortSignal;
  private requestFields: OpenAIRequestFields;
  private systemFingerprint?: string;
  private actualServiceTier?: string;

  constructor(
    stream: AsyncIterable<OpenAI.ChatCompletionChunk>,
    config: Config,
    providerInfo: ProviderInfo,
    model: string,
    messages: any[],
    trackFn: TrackUsageFn,
    metadata?: UsageMetadata,
    forwardUsageChunk: boolean = true,
    startTime: number = Date.now(),
    enforcementScope?: EnforcementCriteria,
    abortSignal?: AbortSignal,
    requestFields: OpenAIRequestFields = {},
  ) {
    this.stream = stream;
    this.config = config;
    this.providerInfo = providerInfo;
    this.model = model;
    this.messages = messages;
    this.trackFn = trackFn;
    this.metadata = metadata;
    this.forwardUsageChunk = forwardUsageChunk;
    this.startTime = startTime;
    this.enforcementScope = enforcementScope;
    this.abortSignal = abortSignal;
    this.requestFields = requestFields;
    this.requestId = randomUUID();
    this.capturePrompts = runWithCallConfig(config, () => shouldCapturePrompts(metadata));
    this.maxPromptSize = runWithCallConfig(config, getMaxPromptSize);
  }

  private track(finishReason: string | null, outcome: StreamOutcome = {}): void {
    runWithCallConfig(this.config, () =>
      this.trackFn(this.buildTrackingPayload(finishReason, outcome)),
    );
  }

  private buildTrackingPayload(
    finishReason: string | null,
    { timeToFirstToken, error }: StreamOutcome,
  ) {
    return {
      requestId: this.requestId,
      model: this.responseModel || this.model,
      promptTokens: this.usage.prompt_tokens || 0,
      completionTokens: this.usage.completion_tokens || 0,
      totalTokens: this.usage.total_tokens || 0,
      reasoningTokens: this.usage.completion_tokens_details?.reasoning_tokens,
      cachedTokens: this.usage.prompt_tokens_details?.cached_tokens,
      duration: Date.now() - this.startTime,
      finishReason,
      usageMetadata: withProviderError(this.metadata, error, OpenAI.APIUserAbortError),
      isStreamed: true,
      timeToFirstToken,
      providerInfo: this.providerInfo,
      messages: this.messages,
      responseContent: this.accumulatedContent
        ? sanitizeCredentials(this.accumulatedContent)
        : undefined,
      enforcementScope: this.enforcementScope,
      ...this.requestFields,
      systemFingerprint: this.systemFingerprint,
      actualServiceTier: this.actualServiceTier,
    };
  }

  async *[Symbol.asyncIterator](): AsyncIterator<OpenAI.ChatCompletionChunk> {
    let completed = false;

    try {
      for await (const chunk of this.stream) {
        const primaryChoice = chunk.choices.find(isPrimaryChoice);
        const deltaContent = primaryChoice?.delta?.content;

        if (!this.firstTokenTime && deltaContent) {
          this.firstTokenTime = Date.now();
        }

        if (deltaContent && this.capturePrompts) {
          const remaining = this.maxPromptSize - this.accumulatedContent.length;
          if (remaining > 0) {
            this.accumulatedContent += deltaContent.slice(0, remaining);
          }
        }

        if (primaryChoice?.finish_reason) this.finishReason = primaryChoice.finish_reason;

        if (chunk.usage) this.usage = chunk.usage;
        if (chunk.id) this.requestId = chunk.id;
        if (chunk.system_fingerprint) this.systemFingerprint = chunk.system_fingerprint;
        this.actualServiceTier = readServiceTier(chunk.service_tier) ?? this.actualServiceTier;
        if (!this.responseModel && chunk.model) this.responseModel = chunk.model;

        if (this.forwardUsageChunk || !isUsageOnlyChunk(chunk)) yield chunk;
      }

      completed = true;
      const timeToFirstToken = this.firstTokenTime
        ? this.firstTokenTime - this.startTime
        : undefined;

      this.track(streamEndReason(this.finishReason, this.abortSignal), { timeToFirstToken });
    } catch (error) {
      completed = true;
      this.track("error", { error });
      throw error;
    } finally {
      if (!completed) {
        const timeToFirstToken = this.firstTokenTime
          ? this.firstTokenTime - this.startTime
          : undefined;
        this.track(this.finishReason ?? "cancelled", { timeToFirstToken });
      }
    }
  }
}
