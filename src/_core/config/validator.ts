import { ConfigurationError } from "../resilience/error-handler.js";
import { ReveniumConfig } from "../types/index.js";

export type ValidatedConfig<T extends ReveniumConfig> = Partial<T> & ReveniumConfig;

const NOT_VISIBLE_ASCII = /[^\x21-\x7e]/;

export function isMalformedApiKey(apiKey: string): boolean {
  return NOT_VISIBLE_ASCII.test(apiKey.trim());
}

function trimKeyKeepingBlank(apiKey: string): string {
  return apiKey.trim() || apiKey;
}

export function withTrimmedApiKeys<T extends Partial<ReveniumConfig>>(config: T): T {
  const trimmed = { ...config };
  if (trimmed.reveniumApiKey) {
    trimmed.reveniumApiKey = trimKeyKeepingBlank(trimmed.reveniumApiKey);
  }
  if (trimmed.reveniumWriteApiKey) {
    trimmed.reveniumWriteApiKey = trimKeyKeepingBlank(trimmed.reveniumWriteApiKey);
  }
  return trimmed;
}

export function requireSendableApiKey(apiKey: string): string {
  if (!apiKey.trim()) {
    throw new ConfigurationError(
      "Invalid Revenium API key: it is blank. Check reveniumApiKey, reveniumWriteApiKey or the apiKey passed to this call, and the matching environment variables.",
    );
  }
  if (isMalformedApiKey(apiKey)) {
    throw new ConfigurationError(
      "Invalid Revenium API key: it contains a space, a line break or another character that is not visible ASCII. Check reveniumApiKey, reveniumWriteApiKey or the apiKey passed to this call, and the matching environment variables.",
    );
  }
  return apiKey.trim();
}

export function validateConfig<T extends ReveniumConfig>(
  config: Partial<T>,
): asserts config is ValidatedConfig<T> {
  const { reveniumApiKey, reveniumBaseUrl } = config;

  if (!reveniumApiKey) {
    throw new Error(
      "Revenium API key is required. Set REVENIUM_METERING_API_KEY environment variable or provide reveniumApiKey in config.",
    );
  }

  const validPrefixes = ["hak_", "rev_"];
  if (
    !isMalformedApiKey(reveniumApiKey) &&
    !validPrefixes.some((prefix) => reveniumApiKey.trim().startsWith(prefix))
  ) {
    throw new Error(
      'Invalid Revenium API key format. Revenium API keys should start with "hak_" or "rev_"',
    );
  }

  if (!reveniumBaseUrl) {
    throw new Error("Revenium base URL is missing.");
  }

  try {
    new URL(reveniumBaseUrl);
  } catch {
    throw new Error(`Invalid Revenium base URL format: ${reveniumBaseUrl}`);
  }
}
