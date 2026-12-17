import type { OperationType } from "../_core/types/index.js";
import { getLogger } from "../_core/config/manager.js";
import type {
  ImageOperationSubtype,
  VideoOperationSubtype,
} from "../_core/metering/operation-subtype.js";

const IMAGE_PATTERNS =
  /flux|stable-diffusion|recraft|bria|imagen|nano-banana|sdxl|dreambooth|photomaker|face-swap|upscale\/image|background\/remove|nsfw|illusion|controlnet|ip-adapter|inpaint|img2img|omnigen|cat-vton|try-on/i;

const VIDEO_PATTERNS =
  /video|motion|animate|runway|luma|kling|veo|sora|ltx|minimax-video|cogvideo|hunyuan|wan|mochi|haiper/i;

const AUDIO_PATTERNS =
  /audio|speech|voice|tts|whisper|chatterbox|lava-sr|sfx|sound|music|f5-tts|dia|kokoro|mars6|parler/i;

const CHAT_PATTERNS = /openrouter|llm|text-generation/i;

const TEXT_TO_IMAGE_ENDPOINTS = /text-to-image/i;
const IMAGE_UPSCALE_ENDPOINTS = /upscal|esrgan|aura-sr|super-resolution/i;
const IMAGE_INPAINTING_ENDPOINTS = /inpaint|outpaint|\/fill\b|eraser/i;
const IMAGE_EDIT_ENDPOINTS =
  /\/edit|img2img|image-to-image|face-swap|rembg|background\/remove|remove-background|try-on|cat-vton|kontext/i;

const KNOWN_IMAGE_ENDPOINTS = [
  IMAGE_PATTERNS,
  IMAGE_UPSCALE_ENDPOINTS,
  IMAGE_INPAINTING_ENDPOINTS,
  IMAGE_EDIT_ENDPOINTS,
];

const VIDEO_UPSCALE_ENDPOINTS = /upscal/i;
const VIDEO_EXTEND_ENDPOINTS = /extend/i;
const VIDEO_EDIT_ENDPOINTS = /video-to-video|\/edit|vace/i;

export function detectFromEndpointId(endpointId: string): OperationType {
  if (AUDIO_PATTERNS.test(endpointId)) return "AUDIO";
  if (CHAT_PATTERNS.test(endpointId)) return "CHAT";
  if (VIDEO_PATTERNS.test(endpointId)) return "VIDEO";
  if (KNOWN_IMAGE_ENDPOINTS.some((pattern) => pattern.test(endpointId))) return "IMAGE";

  const logger = getLogger();
  logger.warn("Unknown fal.ai endpoint type, defaulting to IMAGE", { endpointId });
  return "IMAGE";
}

export function detectImageSubtype(endpointId: string): ImageOperationSubtype {
  if (TEXT_TO_IMAGE_ENDPOINTS.test(endpointId)) return "generation";
  if (IMAGE_UPSCALE_ENDPOINTS.test(endpointId)) return "upscale";
  if (IMAGE_INPAINTING_ENDPOINTS.test(endpointId)) return "inpainting";
  if (IMAGE_EDIT_ENDPOINTS.test(endpointId)) return "edit";
  return "generation";
}

export function detectVideoSubtype(endpointId: string): VideoOperationSubtype {
  if (VIDEO_UPSCALE_ENDPOINTS.test(endpointId)) return "upscale";
  if (VIDEO_EXTEND_ENDPOINTS.test(endpointId)) return "extend";
  if (VIDEO_EDIT_ENDPOINTS.test(endpointId)) return "edit";
  return "generation";
}

function getPathname(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    const queryIndex = url.indexOf("?");
    return queryIndex >= 0 ? url.slice(0, queryIndex) : url;
  }
}

export function correctFromResponse(initialType: OperationType, response: unknown): OperationType {
  if (!response || typeof response !== "object") return initialType;

  const res = response as Record<string, unknown>;
  const fileUrlPath =
    typeof res.file_url === "string" ? getPathname(res.file_url).toLowerCase() : "";

  if (res.video || fileUrlPath.endsWith(".mp4")) return "VIDEO";

  if (res.audio_url || res.audio || fileUrlPath.endsWith(".mp3") || fileUrlPath.endsWith(".wav"))
    return "AUDIO";

  if (res.images && Array.isArray(res.images)) return "IMAGE";

  if (res.usage && typeof res.usage === "object") return "CHAT";

  return initialType;
}

export function detectMediaType(endpointId: string, response?: unknown): OperationType {
  const estimated = detectFromEndpointId(endpointId);
  if (!response) return estimated;
  return correctFromResponse(estimated, response);
}
