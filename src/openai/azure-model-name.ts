import type {
  AudioOperationSubtype,
  LegacyAudioOperationSubtype,
} from "../_core/metering/operation-subtype.js";

interface ModelToken {
  id: string;
  token: string;
}

const DALL_E_TOKEN = /(?<![a-z0-9])dall-?e-?([23])(?![0-9])/;
const GPT_4O = /gpt-?4o/;
const ALPHANUMERIC = /[a-z0-9]/;
const ENDS_IN_DIGIT = /\d$/;
const VERSION_STEP = /^-[1-9](?![0-9])/;

function normalise(name: string): string {
  return name.toLowerCase().replace(/[_.]/g, "-");
}

function longestFirst(ids: string[]): readonly ModelToken[] {
  return ids
    .map((id) => ({ id, token: normalise(id) }))
    .sort((a, b) => b.token.length - a.token.length);
}

const IMAGE_MODELS = longestFirst([
  "gpt-image-1",
  "gpt-image-1-mini",
  "gpt-image-2",
  "gpt-image-2-2026-04-21",
  "gpt-image-2.5-sunburst",
  "gpt-image-2.5-sunburst-2026-09-08",
  "gpt-image-2.5-flare",
  "gpt-image-2.5-flare-2026-09-08",
  "gpt-image-1.5",
  "chatgpt-image-latest",
  "dall-e-2",
  "dall-e-3",
]);

const TRANSCRIPTION_MODELS = longestFirst([
  "whisper-1",
  "gpt-transcribe",
  "gpt-4o-transcribe",
  "gpt-4o-mini-transcribe",
  "gpt-4o-mini-transcribe-2025-12-15",
  "gpt-4o-transcribe-diarize",
]);

const SPEECH_MODELS = longestFirst([
  "tts-1",
  "tts-1-hd",
  "gpt-4o-mini-tts",
  "gpt-4o-mini-tts-2025-12-15",
]);

const TRANSCRIPTION_CALLS: ReadonlySet<string> = new Set(["transcription", "translation"]);
const SPEECH_CALLS: ReadonlySet<string> = new Set(["speech", "tts", "speech_synthesis"]);
const TTS_FAMILY_TOKEN = /(?<![a-z0-9])tts(?:-?1)?(-?hd)?(?![a-z0-9])/;
const NEGATED_HD_TOKEN = /(?<![a-z0-9])(?:no|non|not)[^a-z0-9]+hd(?![a-z0-9])/;

function isBoundary(name: string, index: number): boolean {
  return index < 0 || index >= name.length || !ALPHANUMERIC.test(name[index]);
}

function continuesVersion(name: string, index: number): boolean {
  return ENDS_IN_DIGIT.test(name.slice(0, index)) && VERSION_STEP.test(name.slice(index));
}

function isTokenEnd(name: string, index: number): boolean {
  return isBoundary(name, index) && !continuesVersion(name, index);
}

function containsToken(name: string, token: string): boolean {
  for (let at = name.indexOf(token); at !== -1; at = name.indexOf(token, at + 1)) {
    if (isBoundary(name, at - 1) && isTokenEnd(name, at + token.length)) return true;
  }
  return false;
}

function namesHdTier(name: string): boolean {
  return containsToken(name, "hd") && !NEGATED_HD_TOKEN.test(name);
}

function containedModelId(name: string, models: readonly ModelToken[]): string | undefined {
  return models.find((model) => containsToken(name, model.token))?.id;
}

function gpt4oTranscriptionModel(name: string): string | undefined {
  if (!GPT_4O.test(name) || !name.includes("transcribe")) return undefined;
  if (name.includes("diarize")) return "gpt-4o-transcribe-diarize";
  return name.includes("mini") ? "gpt-4o-mini-transcribe" : "gpt-4o-transcribe";
}

function gpt4oSpeechModel(name: string): string | undefined {
  return GPT_4O.test(name) && containsToken(name, "tts") ? "gpt-4o-mini-tts" : undefined;
}

function namesAnotherGptModel(name: string): boolean {
  return name.includes("gpt");
}

function whisperFamilyModel(name: string): string | undefined {
  if (namesAnotherGptModel(name)) return undefined;
  return containsToken(name, "whisper") ? "whisper-1" : undefined;
}

function ttsFamilyModel(name: string): string | undefined {
  if (namesAnotherGptModel(name)) return undefined;
  const tts = TTS_FAMILY_TOKEN.exec(name);
  if (!tts) return undefined;
  return tts[1] ? "tts-1-hd" : "tts-1";
}

function transcriptionModelName(name: string): string | undefined {
  return (
    containedModelId(name, TRANSCRIPTION_MODELS) ??
    gpt4oTranscriptionModel(name) ??
    whisperFamilyModel(name)
  );
}

function speechModelName(name: string): string | undefined {
  const model =
    containedModelId(name, SPEECH_MODELS) ?? gpt4oSpeechModel(name) ?? ttsFamilyModel(name);
  return model === "tts-1" && namesHdTier(name) ? "tts-1-hd" : model;
}

export function azureImageModelName(deployment: string): string | undefined {
  const name = normalise(deployment);
  const contained = containedModelId(name, IMAGE_MODELS);
  if (contained) return contained;
  const dallE = DALL_E_TOKEN.exec(name);
  return dallE ? `dall-e-${dallE[1]}` : undefined;
}

export function azureAudioModelName(
  deployment: string,
  callKind: AudioOperationSubtype | LegacyAudioOperationSubtype,
): string | undefined {
  const name = normalise(deployment);
  if (TRANSCRIPTION_CALLS.has(callKind)) return transcriptionModelName(name);
  if (SPEECH_CALLS.has(callKind)) return speechModelName(name);
  return undefined;
}
