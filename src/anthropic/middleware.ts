import { UsageMetadata, ReveniumPayload, PricingTier } from "../_core/types/index.js";
import { getLogger } from "../_core/config/manager.js";
import { resolveConfig } from "../_core/config/call-config.js";
import { requireSendableApiKey } from "../_core/config/validator.js";
import { sendToRevenium } from "../_core/metering/api-client.js";
import { isBufferedForRetry } from "../_core/metering/buffer.js";
import { buildPayload } from "../_core/metering/payload-builder.js";
import {
  readInferenceGeo,
  readServiceTier,
  readTemperature,
  type ModelHost,
} from "../_core/metering/provider-call-fields.js";
import {
  extractCacheTokenCounts,
  extractCacheCreationSplit,
} from "../_core/metering/cache-tokens.js";
import { mapStopReason } from "../_core/stop-reason-mapper.js";
import { printUsageSummary } from "../_core/prompt/summary-printer.js";
import {
  shouldCapturePrompts,
  getMaxPromptSize,
  truncateString,
} from "../_core/prompt/extraction.js";
import { DEFAULT_CONFIG } from "../_core/constants.js";
import type { EnforcementCriteria } from "../_core/enforcement/evaluator.js";
import { AnthropicProvider, DIRECT_ANTHROPIC_PROVIDER } from "./provider-detection.js";

const MIDDLEWARE_SOURCE = "revenium-anthropic-node";

export interface AnthropicTrackingData {
  requestId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  cacheCreation5mTokens?: number;
  cacheCreation1hTokens?: number;
  reasoningTokens?: number;
  duration: number;
  isStreamed: boolean;
  stopReason?: string;
  metadata?: UsageMetadata;
  requestTime: Date;
  responseTime: Date;
  timeToFirstToken?: number;
  pricingTier?: PricingTier;
  hasVisionContent?: boolean;
  requestBody?: any;
  response?: any;
  provider?: AnthropicProvider;
  modelHost?: ModelHost;
  enforcementScope?: EnforcementCriteria;
  temperature?: number;
  inferenceGeo?: string;
  requestedServiceTier?: string;
  actualServiceTier?: string;
}

export function detectVisionContent(params?: any): boolean {
  if (!params) return false;
  try {
    if (params.messages && Array.isArray(params.messages)) {
      for (const message of params.messages) {
        if (!message?.content || !Array.isArray(message.content)) continue;
        for (const block of message.content) {
          if (block?.type === "image") return true;
        }
      }
    }
    if (params.system && Array.isArray(params.system)) {
      for (const block of params.system) {
        if (block?.type === "image") return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function extractSystemPrompt(params: any): string {
  if (!params.system) return "";
  if (typeof params.system === "string") return params.system;
  if (Array.isArray(params.system)) {
    return params.system
      .map((block: any) => {
        if (block.type === "text") return block.text;
        if (block.type === "image") return "[IMAGE]";
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function extractInputMessages(params: any): string {
  if (!params.messages || params.messages.length === 0) return "";
  return params.messages
    .map((message: any) => {
      const role = message.role;
      let content = "";
      if (typeof message.content === "string") {
        content = message.content;
      } else if (Array.isArray(message.content)) {
        content = message.content
          .map((block: any) => {
            if (block.type === "text") return block.text;
            if (block.type === "image") return "[IMAGE]";
            if (block.type === "tool_use") return `[TOOL_USE: ${block.name || "unknown"}]`;
            if (block.type === "tool_result") return "[TOOL_RESULT]";
            return "";
          })
          .filter(Boolean)
          .join("\n");
      }
      return `[${role}]\n${content}`;
    })
    .join("\n\n");
}

function extractOutputResponse(response: any): string {
  if (!response?.content || response.content.length === 0) return "";
  return response.content
    .map((block: any) => {
      if (block.type === "text") return block.text;
      if (block.type === "tool_use") return `[TOOL_USE: ${block.name}]`;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function extractAnthropicPrompts(
  requestBody: any,
  response: any,
  metadata?: UsageMetadata,
): {
  systemPrompt?: string;
  inputMessages?: string;
  outputResponse?: string;
  promptsTruncated: boolean;
} | null {
  if (!shouldCapturePrompts(metadata)) return null;

  const maxSize = getMaxPromptSize();
  let anyTruncated = false;

  const systemPromptResult = truncateString(extractSystemPrompt(requestBody), maxSize);
  anyTruncated = anyTruncated || systemPromptResult.truncated;

  const inputMessagesResult = truncateString(extractInputMessages(requestBody), maxSize);
  anyTruncated = anyTruncated || inputMessagesResult.truncated;

  const outputResponseResult = truncateString(extractOutputResponse(response), maxSize);
  anyTruncated = anyTruncated || outputResponseResult.truncated;

  if (!systemPromptResult.value && !inputMessagesResult.value && !outputResponseResult.value)
    return null;

  return {
    systemPrompt: systemPromptResult.value || undefined,
    inputMessages: inputMessagesResult.value || undefined,
    outputResponse: outputResponseResult.value || undefined,
    promptsTruncated: anyTruncated,
  };
}

function extractAnthropicThinkingTokens(
  usage: { output_tokens_details?: { thinking_tokens?: number } | null } | null | undefined,
): number | undefined {
  return usage?.output_tokens_details?.thinking_tokens ?? undefined;
}

export interface AnthropicUsageCounts {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  cacheCreation5mTokens?: number;
  cacheCreation1hTokens?: number;
  reasoningTokens?: number;
  stopReason?: string;
  inferenceGeo?: string;
  actualServiceTier?: string;
}

function addReportedTokens(total: number | undefined, additional: unknown): number | undefined {
  if (typeof additional !== "number" || !Number.isFinite(additional) || additional === 0) {
    return total;
  }
  return (total ?? 0) + additional;
}

function addCompactionIterationTokens(
  counts: AnthropicUsageCounts,
  iterations: unknown,
): AnthropicUsageCounts {
  if (!Array.isArray(iterations)) return counts;

  return iterations
    .filter((iteration: any) => iteration?.type === "compaction")
    .reduce(
      (total: AnthropicUsageCounts, iteration: any) => ({
        ...total,
        inputTokens: total.inputTokens + (iteration.input_tokens || 0),
        outputTokens: total.outputTokens + (iteration.output_tokens || 0),
        cacheCreationTokens: addReportedTokens(
          total.cacheCreationTokens,
          iteration.cache_creation_input_tokens,
        ),
        cacheReadTokens: addReportedTokens(
          total.cacheReadTokens,
          iteration.cache_read_input_tokens,
        ),
        cacheCreation5mTokens: addReportedTokens(
          total.cacheCreation5mTokens,
          iteration.cache_creation?.ephemeral_5m_input_tokens,
        ),
        cacheCreation1hTokens: addReportedTokens(
          total.cacheCreation1hTokens,
          iteration.cache_creation?.ephemeral_1h_input_tokens,
        ),
      }),
      counts,
    );
}

export function extractUsageFromResponse(response: any): AnthropicUsageCounts {
  const usage = response?.usage || {};
  const { cacheReadTokens, cacheCreationTokens } = extractCacheTokenCounts(usage);
  return addCompactionIterationTokens(
    {
      inputTokens: usage.input_tokens || 0,
      outputTokens: usage.output_tokens || 0,
      cacheCreationTokens,
      cacheReadTokens,
      ...extractCacheCreationSplit(usage),
      reasoningTokens: extractAnthropicThinkingTokens(usage),
      stopReason: response?.stop_reason,
      inferenceGeo: readInferenceGeo(usage.inference_geo),
      actualServiceTier: readServiceTier(usage.service_tier),
    },
    usage.iterations,
  );
}

export function extractUsageFromStream(chunks: any[]): AnthropicUsageCounts {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheCreationTokens: number | undefined;
  let cacheReadTokens: number | undefined;
  let cacheCreation5mTokens: number | undefined;
  let cacheCreation1hTokens: number | undefined;
  let reasoningTokens: number | undefined;
  let stopReason: string | undefined;
  let inferenceGeo: string | undefined;
  let actualServiceTier: string | undefined;
  let iterations: unknown;

  for (const chunk of chunks) {
    let usage = null;

    if (chunk?.type === "message_start" && chunk?.message?.usage) {
      usage = chunk.message.usage;
    } else if (chunk?.usage) {
      usage = chunk.usage;
    } else if (chunk?.delta?.usage) {
      usage = chunk.delta.usage;
    }

    if (usage?.input_tokens) {
      inputTokens = Math.max(inputTokens, usage.input_tokens);
    }
    if (usage?.output_tokens) {
      outputTokens = Math.max(outputTokens, usage.output_tokens);
    }

    const cacheTokens = extractCacheTokenCounts(usage);
    if (cacheTokens.cacheCreationTokens !== undefined) {
      cacheCreationTokens = cacheTokens.cacheCreationTokens;
    }
    if (cacheTokens.cacheReadTokens !== undefined) {
      cacheReadTokens = cacheTokens.cacheReadTokens;
    }
    if (usage?.cache_creation) {
      const split = extractCacheCreationSplit(usage);
      cacheCreation5mTokens = split.cacheCreation5mTokens;
      cacheCreation1hTokens = split.cacheCreation1hTokens;
    }
    const chunkReasoningTokens = extractAnthropicThinkingTokens(usage);
    if (chunkReasoningTokens !== undefined) {
      reasoningTokens = chunkReasoningTokens;
    }
    if (chunk?.delta?.stop_reason) {
      stopReason = chunk.delta.stop_reason;
    }
    inferenceGeo = readInferenceGeo(usage?.inference_geo) ?? inferenceGeo;
    actualServiceTier = readServiceTier(usage?.service_tier) ?? actualServiceTier;
    if (Array.isArray(usage?.iterations)) {
      iterations = usage.iterations;
    }
  }

  return addCompactionIterationTokens(
    {
      inputTokens,
      outputTokens,
      cacheCreationTokens,
      cacheReadTokens,
      cacheCreation5mTokens,
      cacheCreation1hTokens,
      reasoningTokens,
      stopReason,
      inferenceGeo,
      actualServiceTier,
    },
    iterations,
  );
}

export function reconstructResponseFromChunks(chunks: any[], model: string): any {
  const contentBlocks: any[] = [];
  let stopReason: string | undefined;
  let stopSequence: string | undefined;
  const usage: any = {};

  for (const chunk of chunks) {
    if (chunk.type === "content_block_start" && chunk.content_block) {
      contentBlocks.push({ ...chunk.content_block });
    } else if (chunk.type === "content_block_delta" && chunk.delta) {
      const lastBlock = contentBlocks[contentBlocks.length - 1];
      if (lastBlock && chunk.delta.type === "text_delta") {
        if (lastBlock.type === "text") {
          lastBlock.text = (lastBlock.text || "") + (chunk.delta.text || "");
        }
      } else if (lastBlock && chunk.delta.type === "input_json_delta") {
        if (lastBlock.type === "tool_use") {
          lastBlock.input = lastBlock.input || "";
          lastBlock.input += chunk.delta.partial_json || "";
        }
      }
    } else if (chunk.type === "message_delta" && chunk.delta) {
      if (chunk.delta.stop_reason) stopReason = chunk.delta.stop_reason;
      if (chunk.delta.stop_sequence) stopSequence = chunk.delta.stop_sequence;
    } else if (chunk.type === "message_start" && chunk.message?.usage) {
      Object.assign(usage, chunk.message.usage);
    } else if (chunk.usage) {
      Object.assign(usage, chunk.usage);
    }
  }

  return {
    id: `reconstructed-${Date.now()}`,
    type: "message",
    role: "assistant",
    content: contentBlocks,
    model,
    stop_reason: stopReason || "end_turn",
    stop_sequence: stopSequence,
    usage: {
      input_tokens: usage.input_tokens || 0,
      output_tokens: usage.output_tokens || 0,
      cache_creation_input_tokens: usage.cache_creation_input_tokens,
      cache_read_input_tokens: usage.cache_read_input_tokens,
    },
  };
}

function fitsInRequestHeader(value: string): boolean {
  try {
    new Headers({ "x-api-key": value });
    return true;
  } catch {
    return false;
  }
}

function rejectUnsentRecord(apiKey: string): void {
  // A line break fails before any request leaves, which counts as a network failure:
  // trackUsageAsync() has always resolved for it, even with failSilent off.
  if (fitsInRequestHeader(apiKey)) requireSendableApiKey(apiKey);
}

export function trackUsageAsync(data: AnthropicTrackingData): Promise<void> {
  const config = resolveConfig();
  const logger = getLogger();

  if (!config) {
    logger.warn("Revenium configuration not available - skipping tracking", {
      requestId: data.requestId,
    });
    return Promise.resolve();
  }

  const failSilent = config.failSilent ?? DEFAULT_CONFIG.FAIL_SILENT;
  const provider = data.provider ?? DIRECT_ANTHROPIC_PROVIDER;

  return (async () => {
    let payload: ReveniumPayload | undefined;
    try {
      const promptData =
        data.requestBody && data.response
          ? extractAnthropicPrompts(data.requestBody, data.response, data.metadata)
          : null;

      payload = await buildPayload({
        operationType: "CHAT",
        model: data.model,
        requestId: data.requestId,
        startTime: data.requestTime.getTime(),
        responseTime: data.responseTime.getTime(),
        duration: data.duration,
        provider,
        modelSource: "ANTHROPIC",
        middlewareSource: MIDDLEWARE_SOURCE,
        usageMetadata: data.metadata,
        providerFields: {
          temperature: readTemperature(data.temperature),
          inferenceGeo: readInferenceGeo(data.inferenceGeo),
          modelHost: data.modelHost,
          requestedServiceTier: readServiceTier(data.requestedServiceTier),
          actualServiceTier: readServiceTier(data.actualServiceTier),
        },
        usage: {
          prompt_tokens: data.inputTokens,
          completion_tokens: data.outputTokens,
          total_tokens: data.inputTokens + data.outputTokens,
          // NOTE: unlike the LiteLLM emitter, this intentionally defaults to 0 rather than
          // undefined -- see tests/unit/anthropic/cache-tokens.test.ts "sends zero cache
          // tokens when none provided". Direct Anthropic API responses always report these
          // fields explicitly (0 or a positive count), so an absent value here reflects a
          // malformed/incomplete response rather than "this SDK path can't observe caching,"
          // which is the ambiguity BACK-2409 is about. Left as-is to avoid changing tested,
          // intentional behavior outside this ticket's scope.
          cache_creation_tokens: data.cacheCreationTokens || 0,
          cached_tokens: data.cacheReadTokens || 0,
          cache_creation_5m_tokens: data.cacheCreation5mTokens,
          cache_creation_1h_tokens: data.cacheCreation1hTokens,
          reasoning_tokens: data.reasoningTokens,
        },
        stopReason: mapStopReason(data.stopReason, logger),
        isStreamed: data.isStreamed,
        timeToFirstToken: data.timeToFirstToken,
        pricingTier: data.pricingTier,
        promptData,
        attributes:
          data.hasVisionContent !== undefined
            ? { hasVisionContent: data.hasVisionContent }
            : undefined,
      });

      const delivery = await sendToRevenium(payload!, data.enforcementScope);
      if (delivery === "key-unusable" && !failSilent) rejectUnsentRecord(config.reveniumApiKey);
    } catch (error) {
      const details = {
        error: error instanceof Error ? error.message : String(error),
        requestId: data.requestId,
      };

      if (failSilent) {
        logger.warn("Anthropic tracking failed", details);
        return;
      }

      if (isBufferedForRetry(error)) {
        logger.warn("Anthropic tracking record buffered for retry", details);
        return;
      }

      logger.error("Anthropic tracking failed", details);
      throw error;
    } finally {
      if (payload) {
        printUsageSummary(payload);
      }
    }
  })();
}

function absorbLoggedTrackingFailure(): void {}

export function trackUsageInBackground(data: AnthropicTrackingData): Promise<void> {
  return trackUsageAsync(data).catch(absorbLoggedTrackingFailure);
}
