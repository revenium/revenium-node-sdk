import type { UsageMetadata, OperationType } from "../_core/types/index.js";
import type { EnforcementCriteria } from "../_core/enforcement/evaluator.js";

export interface FalConfig {
  falApiKey?: string;
  reveniumApiKey: string;
  reveniumWriteApiKey?: string;
  reveniumBaseUrl?: string;
  organizationName?: string;
  /** @deprecated Use organizationName instead. Wire-emit uses organizationName only. */
  organizationId?: string;
  debug?: boolean;
  printSummary?: boolean | "human" | "json";
  teamId?: string;
  agentVersion?: string;
  capturePrompts?: boolean;
  maxPromptSize?: number;
  failSilent?: boolean;
  maxRetries?: number;
  bufferMaxSize?: number;
}

export type FalUsageMetadata = UsageMetadata;

export interface FalTrackingData {
  endpointId: string;
  operationType: OperationType;
  startTime: number;
  duration: number;
  input: Record<string, unknown>;
  result: Record<string, unknown>;
  isStreamed: boolean;
  requestId?: string;
  queued?: boolean;
  usageMetadata?: FalUsageMetadata;
  enforcementScope?: EnforcementCriteria;
  onDelivered?: () => void;
  onDeliveryFailure?: () => void;
}

export interface FalImage {
  url: string;
  width?: number;
  height?: number;
  content_type?: string;
}

export interface FalImageResult {
  images?: FalImage[];
  image?: FalImage;
  timings?: Record<string, number>;
  seed?: number;
  has_nsfw_concepts?: boolean[];
}

export interface FalVideoResult {
  video?: { url: string; content_type?: string; file_name?: string; file_size?: number };
  file_url?: string;
  duration?: number | string;
  timings?: Record<string, number>;
}

export interface FalAudioResult {
  audio_url?: string;
  audio?: { url: string; content_type?: string };
  file_url?: string;
  duration?: number | string;
  text?: string;
  chunks?: Array<{ timestamp?: [number | null, number | null]; text?: string }>;
  inferred_languages?: string[];
  timings?: Record<string, number>;
}

export interface FalChatResult {
  output?: string;
  reasoning?: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    cost?: number;
  };
}
