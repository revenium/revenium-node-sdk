import type OpenAI from "openai";
import {
  inputWithoutCacheWrite,
  twelveHourCacheWriteShare,
} from "../_core/metering/cache-tokens.js";

export interface OpenAIUsageCounts {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  cacheCreationTokens?: number;
  cacheCreation12hTokens?: number;
}

type BridgedPromptTokensDetails = OpenAI.CompletionUsage.PromptTokensDetails & {
  cache_creation_token_details?: { ephemeral_12h_input_tokens?: number | null };
};

export function extractChatCompletionUsage(
  usage: OpenAI.CompletionUsage | null | undefined,
): OpenAIUsageCounts {
  const promptDetails: BridgedPromptTokensDetails | undefined = usage?.prompt_tokens_details;
  const cacheWriteTokens = promptDetails?.cache_write_tokens;

  return {
    promptTokens: inputWithoutCacheWrite(usage?.prompt_tokens || 0, cacheWriteTokens),
    completionTokens: usage?.completion_tokens || 0,
    totalTokens: usage?.total_tokens || 0,
    reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens,
    cachedTokens: promptDetails?.cached_tokens,
    cacheCreationTokens: cacheWriteTokens,
    cacheCreation12hTokens: twelveHourCacheWriteShare(
      promptDetails?.cache_creation_token_details?.ephemeral_12h_input_tokens,
      cacheWriteTokens,
    ),
  };
}
