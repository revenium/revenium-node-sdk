import { getLogger } from "../config/manager.js";

export const IMAGE_OPERATION_SUBTYPES = [
  "generation",
  "edit",
  "variation",
  "upscale",
  "inpainting",
] as const;

export const AUDIO_OPERATION_SUBTYPES = [
  "transcription",
  "translation",
  "synthesis",
  "speech",
  "tts",
  "realtime",
] as const;

export const VIDEO_OPERATION_SUBTYPES = ["generation", "upscale", "extend", "edit"] as const;

export type ImageOperationSubtype = (typeof IMAGE_OPERATION_SUBTYPES)[number];
export type AudioOperationSubtype = (typeof AUDIO_OPERATION_SUBTYPES)[number];
export type VideoOperationSubtype = (typeof VIDEO_OPERATION_SUBTYPES)[number];

export const IMAGE_SUBTYPE_HAS_SOURCE_IMAGE: Readonly<Record<ImageOperationSubtype, boolean>> = {
  generation: false,
  edit: true,
  variation: true,
  upscale: true,
  inpainting: true,
};

export type LegacyAudioOperationSubtype = "speech_synthesis" | "audio_generation";

export const LEGACY_AUDIO_OPERATION_SUBTYPES: Readonly<
  Record<LegacyAudioOperationSubtype, AudioOperationSubtype>
> = {
  speech_synthesis: "tts",
  audio_generation: "synthesis",
};

export type AudioBillingUnit = "per_character" | "per_second" | "per_token";

const AUDIO_BILLING_UNITS_BY_PREFERENCE: Readonly<
  Record<AudioOperationSubtype, readonly AudioBillingUnit[]>
> = {
  transcription: ["per_second", "per_token"],
  translation: ["per_second", "per_token"],
  synthesis: ["per_second", "per_token"],
  speech: ["per_character", "per_second"],
  tts: ["per_character", "per_second"],
  realtime: ["per_second", "per_token"],
};

interface AudioMeasurement {
  characterCount: number;
  durationSeconds?: number;
  audioTokenCount?: number;
}

function measuredQuantity(unit: AudioBillingUnit, measurement: AudioMeasurement): number {
  switch (unit) {
    case "per_character":
      return measurement.characterCount;
    case "per_second":
      return measurement.durationSeconds ?? 0;
    case "per_token":
      return measurement.audioTokenCount ?? 0;
  }
}

export interface AudioBilling {
  unit: AudioBillingUnit;
  pricedSubtype: AudioOperationSubtype;
}

function findMeasuredUnit(
  subtype: AudioOperationSubtype,
  measurement: AudioMeasurement,
): AudioBillingUnit | undefined {
  return AUDIO_BILLING_UNITS_BY_PREFERENCE[subtype].find(
    (unit) => measuredQuantity(unit, measurement) > 0,
  );
}

export function resolveAudioBilling(
  labeledSubtype: AudioOperationSubtype,
  performedSubtype: AudioOperationSubtype,
  measurement: AudioMeasurement,
): AudioBilling {
  const labeledUnit = findMeasuredUnit(labeledSubtype, measurement);
  if (labeledUnit) return { unit: labeledUnit, pricedSubtype: labeledSubtype };
  const performedUnit = findMeasuredUnit(performedSubtype, measurement);
  if (performedUnit) return { unit: performedUnit, pricedSubtype: performedSubtype };
  return {
    unit: AUDIO_BILLING_UNITS_BY_PREFERENCE[labeledSubtype][0],
    pricedSubtype: labeledSubtype,
  };
}

export function toMeteringBillingUnit(unit: AudioBillingUnit): string {
  return unit.toUpperCase();
}

function normalizeOperationSubtype<T extends string>(
  accepted: readonly T[],
  value: string,
  aliases: Readonly<Record<string, T>>,
): T | undefined {
  const normalized = value.trim().toLowerCase();
  if (accepted.includes(normalized as T)) return normalized as T;
  return aliases[normalized];
}

export function resolveOperationSubtype<T extends string>(
  accepted: readonly T[],
  override: unknown,
  detected: T,
  aliases: Readonly<Record<string, T>> = {},
): T {
  if (typeof override !== "string" || override.trim() === "") return detected;
  const resolved = normalizeOperationSubtype(accepted, override, aliases);
  if (resolved !== undefined) return resolved;
  getLogger().warn("Ignoring unsupported operationSubtype override", { override, detected });
  return detected;
}

function isLegacyAudioSubtype(subtype: string): subtype is LegacyAudioOperationSubtype {
  return subtype in LEGACY_AUDIO_OPERATION_SUBTYPES;
}

export function toAcceptedAudioSubtype(
  subtype: AudioOperationSubtype | LegacyAudioOperationSubtype,
): AudioOperationSubtype {
  return isLegacyAudioSubtype(subtype) ? LEGACY_AUDIO_OPERATION_SUBTYPES[subtype] : subtype;
}

export function resolveAudioOperationSubtype(
  override: unknown,
  detected: AudioOperationSubtype | LegacyAudioOperationSubtype,
): AudioOperationSubtype {
  return resolveOperationSubtype(
    AUDIO_OPERATION_SUBTYPES,
    override,
    toAcceptedAudioSubtype(detected),
    LEGACY_AUDIO_OPERATION_SUBTYPES,
  );
}
