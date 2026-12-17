import { INFERENCE_GEO_RULE, SERVICE_TIER_RULE } from "../metadata/metadata-builder.js";
import { PRIORITY_TIERS, PriorityTier } from "../types/index.js";

export const MODEL_HOSTS = {
  BEDROCK: "bedrock",
  VERTEX: "vertex",
  AZURE_OPENAI: "azure",
  FOUNDRY: "foundry",
} as const;

export type ModelHost = (typeof MODEL_HOSTS)[keyof typeof MODEL_HOSTS];

export function readTemperature(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function readInferenceGeo(value: unknown): string | undefined {
  return INFERENCE_GEO_RULE.accepts(value) ? (value as string) : undefined;
}

export function readServiceTier(value: unknown): string | undefined {
  return SERVICE_TIER_RULE.accepts(value) ? (value as string) : undefined;
}

export function readPriorityTier(value: unknown): PriorityTier | undefined {
  return (PRIORITY_TIERS as readonly unknown[]).includes(value)
    ? (value as PriorityTier)
    : undefined;
}
