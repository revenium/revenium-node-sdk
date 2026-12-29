import { PROVIDER_LABELS } from "../_core/constants.js";
import type { ProviderPattern } from "./types.js";
import { MODEL_HOSTS, type ModelHost } from "../_core/metering/provider-call-fields.js";

/**
 * Owned by the cache de-fold decision, not by display classification: editing the registry
 * for reporting must not change how cached tokens are priced.
 */
const ANTHROPIC_FAMILY_PATTERNS = ["claude", "anthropic"];

const AWS_BEDROCK_PREFIX = "bedrock";

export const PROVIDER_REGISTRY: ProviderPattern[] = [
  {
    source: "OPENAI",
    displayName: PROVIDER_LABELS.OPENAI,
    patterns: ["gpt-", "davinci", "curie", "babbage", "ada", "text-embedding"],
    prefixes: ["openai"],
  },
  {
    source: "ANTHROPIC",
    displayName: PROVIDER_LABELS.ANTHROPIC,
    patterns: ANTHROPIC_FAMILY_PATTERNS,
    prefixes: ["anthropic"],
  },
  {
    source: "GOOGLE",
    displayName: PROVIDER_LABELS.GOOGLE,
    patterns: ["gemini", "palm", "bison", "gecko"],
    prefixes: ["gemini", "palm"],
  },
  {
    source: "GOOGLE_VERTEX_AI",
    displayName: PROVIDER_LABELS.GOOGLE,
    patterns: [],
    prefixes: ["vertex_ai", "vertex_ai_beta"],
  },
  {
    source: "AZURE",
    displayName: PROVIDER_LABELS.AZURE,
    patterns: ["azure"],
    prefixes: ["azure"],
  },
  {
    source: "COHERE",
    displayName: "Cohere",
    patterns: ["command", "cohere"],
    prefixes: ["cohere"],
  },
  {
    source: "HUGGINGFACE",
    displayName: "Hugging Face",
    patterns: ["huggingface"],
    prefixes: ["huggingface"],
  },
  {
    source: "TOGETHER",
    displayName: "Together AI",
    patterns: [],
    prefixes: ["together_ai"],
  },
  {
    source: "OLLAMA",
    displayName: "Ollama",
    patterns: ["ollama"],
    prefixes: ["ollama"],
  },
  {
    source: "MISTRAL",
    displayName: "Mistral",
    patterns: [
      "mistral",
      "mixtral",
      "codestral",
      "pixtral",
      "ministral",
      "magistral",
      "devstral",
      "voxtral",
      "mathstral",
    ],
    prefixes: ["mistral"],
  },
  {
    source: "GROQ",
    displayName: "Groq",
    patterns: ["groq"],
    prefixes: ["groq"],
  },
];

const MODEL_HOST_BY_PREFIX = new Map<string, ModelHost>([
  ["bedrock", MODEL_HOSTS.BEDROCK],
  ["vertex_ai", MODEL_HOSTS.VERTEX],
  ["azure", MODEL_HOSTS.AZURE_OPENAI],
  ["azure_ai", MODEL_HOSTS.FOUNDRY],
]);

/**
 * Matches the Anthropic model family regardless of who hosts it: `vertex_ai/claude-*` and
 * `bedrock/anthropic.claude-*` are served by Anthropic's own transformer even though their
 * prefix resolves to another source.
 */
export function isAnthropicModelFamily(model: string): boolean {
  const modelLower = model.toLowerCase();
  return ANTHROPIC_FAMILY_PATTERNS.some((pattern) => modelLower.includes(pattern));
}

function extractProviderPrefix(model: string): string | null {
  const parts = model.split("/");
  return parts.length > 1 ? parts[0].toLowerCase() : null;
}

function resolveProviderPattern(model: string): ProviderPattern | undefined {
  const prefix = extractProviderPrefix(model);
  const byPrefix = prefix
    ? PROVIDER_REGISTRY.find((provider) => provider.prefixes.includes(prefix))
    : undefined;
  if (byPrefix) return byPrefix;

  const modelLower = model.toLowerCase();
  return PROVIDER_REGISTRY.find((provider) =>
    provider.patterns.some((pattern) => modelLower.includes(pattern)),
  );
}

export function extractModelSource(model: string): string {
  return resolveProviderPattern(model)?.source ?? "LITELLM";
}

export function extractProvider(model: string): string {
  const prefix = extractProviderPrefix(model);
  if (prefix === AWS_BEDROCK_PREFIX) return PROVIDER_LABELS.AWS;
  return resolveProviderPattern(model)?.displayName ?? (prefix || PROVIDER_LABELS.UNKNOWN);
}

export function extractModelHost(model: string): ModelHost | undefined {
  const prefix = extractProviderPrefix(model);
  return prefix ? MODEL_HOST_BY_PREFIX.get(prefix) : undefined;
}

export function extractModelName(model: string): string {
  return model.includes("/") ? model.split("/").slice(1).join("/") : model;
}

export function isValidModelFormat(model: string): boolean {
  if (!model || typeof model !== "string") return false;
  return model.trim().length > 0 && /^[a-zA-Z0-9/_.-]+$/.test(model.trim());
}
