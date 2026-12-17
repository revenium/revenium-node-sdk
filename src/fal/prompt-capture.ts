import {
  getMaxPromptSize,
  sanitizeCredentials,
  shouldCapturePrompts,
  truncateString,
  type PromptData,
} from "../_core/prompt/extraction.js";
import type {
  FalAudioResult,
  FalChatResult,
  FalImage,
  FalImageResult,
  FalTrackingData,
  FalVideoResult,
} from "./types.js";

type BoundedCapture = { value: string; truncated: boolean };

const INLINE_DATA_URI = /^data:/i;

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function readNestedPrompt(value: unknown): string | undefined {
  return readString((value as Record<string, unknown> | undefined)?.prompt);
}

export function readInputText(input: Record<string, unknown> | undefined): string | undefined {
  return (
    readString(input?.text) ??
    readString(input?.prompt) ??
    readString(input?.input) ??
    readNestedPrompt(input?.input)
  );
}

export function readOutputImages(result: FalImageResult | undefined): FalImage[] {
  if (result?.images?.length) return result.images;
  return result?.image ? [result.image] : [];
}

function toCapturableLink(url: unknown): string | undefined {
  const link = readString(url);
  return link && !INLINE_DATA_URI.test(link) ? link : undefined;
}

export function readCapturableImageLinks(result: FalImageResult | undefined): string[] {
  return readOutputImages(result).flatMap((image) => toCapturableLink(image?.url) ?? []);
}

export function readVideoUrl(result: FalVideoResult | undefined): string | undefined {
  return result?.video?.url || result?.file_url;
}

export function readCapturableVideoLink(result: FalVideoResult | undefined): string | undefined {
  return toCapturableLink(readVideoUrl(result));
}

export function readCapturableAudioLink(result: FalAudioResult | undefined): string | undefined {
  return toCapturableLink(result?.audio?.url || result?.audio_url || result?.file_url);
}

export function readChatOutput(result: FalChatResult | undefined): string | undefined {
  return readString(result?.output);
}

function boundLinks(links: string[], maxSize: number): BoundedCapture {
  const kept: string[] = [];
  for (const link of links.map(sanitizeCredentials)) {
    if (JSON.stringify([...kept, link]).length > maxSize) break;
    kept.push(link);
  }
  return {
    value: kept.length > 0 ? JSON.stringify(kept) : "",
    truncated: kept.length < links.length,
  };
}

function boundOutput(output: string | string[] | undefined, maxSize: number): BoundedCapture {
  return Array.isArray(output) ? boundLinks(output, maxSize) : truncateString(output, maxSize);
}

export function buildFalPromptFields(
  data: FalTrackingData,
  output: string | string[] | undefined,
): PromptData | null {
  if (!shouldCapturePrompts(data.usageMetadata)) return null;

  const maxSize = getMaxPromptSize();
  const prompt = truncateString(readInputText(data.input), maxSize);
  const response = boundOutput(output, maxSize);
  if (!prompt.value && !response.value) return null;

  return {
    inputMessages: prompt.value
      ? JSON.stringify([{ role: "user", content: prompt.value }])
      : undefined,
    outputResponse: response.value || undefined,
    promptsTruncated: prompt.truncated || response.truncated,
  };
}
