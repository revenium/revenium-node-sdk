import {
  extractCacheTokenCounts,
  extractCacheCreationSplit,
  inputWithoutCacheWrite,
  resolveReportedCount,
  resolveTokenTotalsExcludingFoldedCache,
  twelveHourCacheWriteShare,
} from "../_core/metering/cache-tokens.js";
import type {
  CacheCreationTtlBuckets,
  CacheTokenCounts,
  TokenTotals,
} from "../_core/metering/cache-tokens.js";
import { PROVIDER_LABELS } from "../_core/constants.js";
import { extractProvider, isAnthropicModelFamily } from "./provider-mapper.js";
import type { TokenUsage } from "./types.js";

export interface ExtractedUsageTokens {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  inputTokenCost?: number;
  outputTokenCost?: number;
  totalCost?: number;
  cachedTokens?: number;
  cacheCreationTokens?: number;
  cacheCreation5mTokens?: number;
  cacheCreation1hTokens?: number;
  cacheCreation12hTokens?: number;
  reasoningTokens?: number;
}

type TtlBuckets = CacheCreationTtlBuckets & {
  ephemeral_12h_input_tokens?: number | null;
};

type PromptTokensDetails = NonNullable<TokenUsage["prompt_tokens_details"]> & {
  cache_write_tokens?: number;
  cache_creation_token_details?: TtlBuckets;
};

/**
 * Only LiteLLM's Anthropic transformer adds the cache legs on top of the input tokens, and
 * the Bedrock and Vertex AI Anthropic configs inherit it, so the fold follows the model
 * family rather than the hosting prefix or the shape of the reported fields. For every
 * other provider the cache reads stay in `prompt_tokens`.
 */
function cacheTokensAreFoldedIntoPromptTokens(model: string): boolean {
  return isAnthropicModelFamily(model);
}

/**
 * A proxy request carries the alias from the `model_list`, while the response carries the
 * model that actually served it, so the alias is only a fallback for the fold decision.
 */
function resolveMeteredModel(requestModel: string, responseModel?: string): string {
  return responseModel || requestModel;
}

/**
 * The metering API expects an OpenAI input count without its cache writes. The request model
 * decides, because the record's provider comes from it.
 */
function isRecordedAsOpenAI(requestModel: string): boolean {
  const provider = extractProvider(requestModel);
  const isOpenAIProvider =
    provider === PROVIDER_LABELS.OPENAI || provider === PROVIDER_LABELS.AZURE;
  return isOpenAIProvider && !isAnthropicModelFamily(requestModel);
}

function resolveOpenAICacheWrite(
  usage: TokenUsage | undefined,
  topLevelCount: number | undefined,
): number | undefined {
  const details: PromptTokensDetails | undefined = usage?.prompt_tokens_details;
  const cacheWriteTokens = resolveReportedCount(details?.cache_write_tokens, topLevelCount) ?? 0;
  return cacheWriteTokens > 0 ? cacheWriteTokens : topLevelCount;
}

const OPENAI_DEPLOYMENT =
  /^(openai|azure)\/|gpt-(\d|daybreak-)|(^|\/)(ft:)?(o[1-9]\d*(?![a-z0-9])|daybreak-)/i;

function isAliasServedByOpenAI(requestModel: string, servedDeployment?: string): boolean {
  if (!servedDeployment || extractProvider(requestModel) !== PROVIDER_LABELS.UNKNOWN) return false;
  const isHostedOnBedrock = extractProvider(servedDeployment) === PROVIDER_LABELS.AWS;
  return (
    OPENAI_DEPLOYMENT.test(servedDeployment) &&
    !isHostedOnBedrock &&
    !isAnthropicModelFamily(servedDeployment)
  );
}

// On a cached reply LiteLLM's header can name another deployment, so the usage shape must agree.
function hasOpenAIShapedCacheWrite(usage: TokenUsage | undefined): boolean {
  const nestedWrite = resolveOpenAICacheWrite(usage, undefined) ?? 0;
  return nestedWrite > 0 && !usage?.cache_creation_input_tokens;
}

function mergeTtlBuckets(previous?: TtlBuckets, chunk?: TtlBuckets): TtlBuckets | undefined {
  if (!chunk) return previous;
  if (!previous) return chunk;
  return {
    ephemeral_5m_input_tokens: resolveReportedCount(
      chunk.ephemeral_5m_input_tokens,
      previous.ephemeral_5m_input_tokens,
    ),
    ephemeral_1h_input_tokens: resolveReportedCount(
      chunk.ephemeral_1h_input_tokens,
      previous.ephemeral_1h_input_tokens,
    ),
    ephemeral_12h_input_tokens: resolveReportedCount(
      chunk.ephemeral_12h_input_tokens,
      previous.ephemeral_12h_input_tokens,
    ),
  };
}

function mergePromptTokensDetails(
  previous?: PromptTokensDetails,
  chunk?: PromptTokensDetails,
): PromptTokensDetails | undefined {
  if (!chunk) return previous;
  if (!previous) return chunk;
  return {
    cached_tokens: resolveReportedCount(chunk.cached_tokens, previous.cached_tokens),
    cache_write_tokens: resolveReportedCount(chunk.cache_write_tokens, previous.cache_write_tokens),
    cache_creation_token_details: mergeTtlBuckets(
      previous.cache_creation_token_details,
      chunk.cache_creation_token_details,
    ),
  };
}

function mergeCompletionTokensDetails(
  previous?: TokenUsage["completion_tokens_details"],
  chunk?: TokenUsage["completion_tokens_details"],
): TokenUsage["completion_tokens_details"] {
  if (!chunk) return previous;
  if (!previous) return chunk;
  return {
    reasoning_tokens: resolveReportedCount(chunk.reasoning_tokens, previous.reasoning_tokens),
  };
}

/**
 * Streamed usage arrives across several chunks: the totals of the latest chunk win, while
 * every cache and reasoning count reported earlier survives a chunk that omits it or
 * reports it as zero.
 */
export function mergeReportedUsage(
  previous: TokenUsage | undefined,
  chunk: TokenUsage,
): TokenUsage {
  if (!previous) return chunk;
  return {
    ...previous,
    ...chunk,
    cache_read_input_tokens: resolveReportedCount(
      chunk.cache_read_input_tokens,
      previous.cache_read_input_tokens,
    ),
    cache_creation_input_tokens: resolveReportedCount(
      chunk.cache_creation_input_tokens,
      previous.cache_creation_input_tokens,
    ),
    cache_creation: mergeTtlBuckets(previous.cache_creation, chunk.cache_creation),
    prompt_tokens_details: mergePromptTokensDetails(
      previous.prompt_tokens_details,
      chunk.prompt_tokens_details,
    ),
    completion_tokens_details: mergeCompletionTokensDetails(
      previous.completion_tokens_details,
      chunk.completion_tokens_details,
    ),
  };
}

function extractReasoningTokens(usage: TokenUsage | undefined): number | undefined {
  const reasoningTokens = usage?.completion_tokens_details?.reasoning_tokens;
  return typeof reasoningTokens === "number" && Number.isFinite(reasoningTokens)
    ? reasoningTokens
    : undefined;
}

function resolveMeteredCounts(
  usage: TokenUsage | undefined,
  requestModel: string,
  responseModel?: string,
  servedDeployment?: string,
): TokenTotals & CacheTokenCounts & { cacheCreation12hTokens?: number } {
  const cacheTokens = extractCacheTokenCounts(usage);
  const totals = {
    promptTokens: usage?.prompt_tokens || 0,
    completionTokens: usage?.completion_tokens || 0,
    totalTokens: usage?.total_tokens || 0,
  };

  if (cacheTokensAreFoldedIntoPromptTokens(resolveMeteredModel(requestModel, responseModel))) {
    return { ...cacheTokens, ...resolveTokenTotalsExcludingFoldedCache(totals, cacheTokens) };
  }
  const leavesOutCacheWrite =
    isRecordedAsOpenAI(requestModel) ||
    (isAliasServedByOpenAI(requestModel, servedDeployment) && hasOpenAIShapedCacheWrite(usage));
  if (!leavesOutCacheWrite) return { ...cacheTokens, ...totals };

  const cacheCreationTokens = resolveOpenAICacheWrite(usage, cacheTokens.cacheCreationTokens);
  const details: PromptTokensDetails | undefined = usage?.prompt_tokens_details;
  return {
    ...totals,
    promptTokens: inputWithoutCacheWrite(totals.promptTokens, cacheCreationTokens),
    cacheReadTokens: cacheTokens.cacheReadTokens,
    cacheCreationTokens,
    cacheCreation12hTokens: twelveHourCacheWriteShare(
      details?.cache_creation_token_details?.ephemeral_12h_input_tokens,
      cacheCreationTokens,
    ),
  };
}

export function extractUsageTokens(
  usage: TokenUsage | undefined,
  requestModel: string,
  responseModel?: string,
  servedDeployment?: string,
): ExtractedUsageTokens {
  const { cacheReadTokens, cacheCreationTokens, ...totals } = resolveMeteredCounts(
    usage,
    requestModel,
    responseModel,
    servedDeployment,
  );

  return {
    ...totals,
    inputTokenCost: usage?.cost?.input_tokens_cost,
    outputTokenCost: usage?.cost?.output_tokens_cost,
    totalCost: usage?.cost?.total_cost,
    cachedTokens: cacheReadTokens,
    cacheCreationTokens,
    ...extractCacheCreationSplit(usage),
    reasoningTokens: extractReasoningTokens(usage),
  };
}
