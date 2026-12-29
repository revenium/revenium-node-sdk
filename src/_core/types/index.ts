export interface Credential {
  name: string;
  value?: string;
}

export interface Subscriber {
  id?: string;
  email?: string;
  credential?: Credential;
}

export const SKIP_REASONS = [
  "FREE_TIER",
  "RATE_LIMITED",
  "QUOTA_EXCEEDED",
  "CONTENT_POLICY_VIOLATION",
  "CAPACITY_UNAVAILABLE",
  "SERVICE_UNAVAILABLE",
] as const;

export type SkipReason = (typeof SKIP_REASONS)[number];

export const PRIORITY_TIERS = ["best_effort", "on_demand", "committed"] as const;

export type PriorityTier = (typeof PRIORITY_TIERS)[number];

export interface UsageMetadata {
  subscriber?: Subscriber;
  organizationName?: string;
  /** @deprecated Use organizationName instead */
  organizationId?: string;
  productName?: string;
  /** @deprecated Use productName instead */
  productId?: string;
  subscriptionId?: string;
  taskType?: string;
  traceId?: string;
  responseQualityScore?: number;
  agent?: string;
  squadId?: string;
  squadName?: string;
  squadRole?: string;
  agentVersion?: string;
  capturePrompts?: boolean;
  agenticJobId?: string;
  agenticJobName?: string;
  agenticJobType?: string;
  agenticJobVersion?: string;
  retryNumber?: number;
  environment?: string;
  region?: string;
  parentTransactionId?: string;
  transactionName?: string;
  traceType?: string;
  traceName?: string;
  ticketId?: string;
  operationSubtype?: string;
  errorReason?: string;
  errorCode?: number;
  billingSkipped?: boolean;
  skipReason?: SkipReason;
  credentialAlias?: string;
  mediationLatency?: number;
  systemFingerprint?: string;
  temperature?: number;
  inferenceGeo?: string;
  modelHost?: string;
  requestedServiceTier?: string;
  actualServiceTier?: string;
  idempotencyKey?: string;
  sourceTransactionId?: string;
  skillName?: string;
  skillSource?: string;
  skillKind?: string;
  skillPluginName?: string;
  skillMarketplaceName?: string;
  skillInvocationTrigger?: string;
  /** snake_case aliases for the skill fields above. */
  skill_name?: string;
  skill_source?: string;
  skill_kind?: string;
  skill_plugin_name?: string;
  skill_marketplace_name?: string;
  skill_invocation_trigger?: string;
  effort?: string;
  promptId?: string;
  promptLength?: number;
  querySource?: string;
  speed?: string;
  subagentType?: string;
  prompt_id?: string;
  prompt_length?: number;
  query_source?: string;
  subagent_type?: string;
  ccrSessionId?: string;
  clientSurface?: string;
  codingAssistantAccountUuid?: string;
  entrypoint?: string;
  subscriptionTier?: string;
  subscriberEmailSource?: string;
  ccr_session_id?: string;
  client_surface?: string;
  coding_assistant_account_uuid?: string;
  subscription_tier?: string;
  subscriber_email_source?: string;
}

export type OperationType =
  | "CHAT"
  | "GENERATE"
  | "EMBED"
  | "CLASSIFY"
  | "SUMMARIZE"
  | "TRANSLATE"
  | "IMAGE"
  | "AUDIO"
  | "VIDEO"
  | "OTHER";

export type SummaryFormat = "human" | "json";

export interface ReveniumConfig {
  reveniumApiKey: string;
  reveniumWriteApiKey?: string;
  reveniumBaseUrl?: string;
  debug?: boolean;
  printSummary?: boolean | SummaryFormat;
  reveniumTeamId?: string;
  reveniumEnforcementBaseUrl?: string;
  agentVersion?: string;
  capturePrompts?: boolean;
  maxPromptSize?: number;
  failSilent?: boolean;
  maxRetries?: number;
  bufferMaxSize?: number;
  bufferFlushIntervalMs?: number;
}

export type WithUsageMetadata<T> = T & {
  usageMetadata?: UsageMetadata;
};

export type Config = ReveniumConfig;

export interface Logger {
  debug(message: string, meta?: Record<string, unknown> | string): void;
  info(message: string, meta?: Record<string, unknown> | string): void;
  warn(message: string, meta?: Record<string, unknown> | string): void;
  error(message: string, meta?: Record<string, unknown> | string | unknown): void;
}

export type PricingTier = "STANDARD" | "BATCH";

export interface ReveniumPayload {
  transactionId: string;
  operationType: OperationType;
  costType: "AI";
  model: string;
  provider: string;
  modelSource?: string;
  middlewareSource: string;
  requestTime: string;
  responseTime: string;
  requestDuration: number;
  completionStartTime: string;
  inputTokenCount: number | null;
  outputTokenCount: number | null;
  totalTokenCount: number | null;
  reasoningTokenCount: number | undefined;
  cacheCreationTokenCount: number | undefined;
  cacheReadTokenCount: number | undefined;
  cacheCreation5mTokenCount?: number | undefined;
  cacheCreation1hTokenCount?: number | undefined;
  cacheCreation12hTokenCount?: number | undefined;
  stopReason: string;
  isStreamed: boolean;
  timeToFirstToken?: number | undefined;
  pricingTier?: PricingTier;
  inputTokenCost?: number;
  outputTokenCost?: number;
  totalCost?: number;
  traceId?: string;
  taskType?: string;
  agent?: string;
  squadId?: string;
  squadName?: string;
  squadRole?: string;
  agentVersion?: string;
  organizationName?: string;
  productName?: string;
  subscriber?: Subscriber;
  subscriptionId?: string;
  responseQualityScore?: number;
  requestedImageCount?: number;
  actualImageCount?: number;
  durationSeconds?: number;
  requestedDurationSeconds?: number;
  videoJobId?: string;
  asyncOperation?: boolean;
  completionStatus?: "SUCCESS" | "PARTIAL_TIMEOUT" | "FAILED";
  resolution?: string;
  quality?: string;
  style?: string;
  format?: string;
  sourceImageProvided?: boolean;
  sourceTransactionId?: string;
  revisedPromptProvided?: boolean;
  characterCount?: number;
  billingUnit?: string;
  inputAudioTokenCount?: number;
  outputAudioTokenCount?: number;
  voice?: string;
  language?: string;
  responseFormat?: string;
  audioFormat?: string;
  sourceLanguage?: string;
  targetLanguage?: string;
  sampleRate?: number;
  isRealtime?: boolean;
  attributes?: Record<string, unknown>;
  environment?: string;
  operationSubtype?: string;
  errorReason?: string;
  errorCode?: number;
  billingSkipped?: boolean;
  skipReason?: SkipReason;
  retryNumber?: number;
  parentTransactionId?: string;
  transactionName?: string;
  region?: string;
  traceType?: string;
  traceName?: string;
  ticketId?: string;
  skillName?: string;
  skillSource?: string;
  skillKind?: string;
  skillPluginName?: string;
  skillMarketplaceName?: string;
  skillInvocationTrigger?: string;
  effort?: string;
  promptId?: string;
  promptLength?: number;
  querySource?: string;
  speed?: string;
  subagentType?: string;
  ccrSessionId?: string;
  clientSurface?: string;
  codingAssistantAccountUuid?: string;
  entrypoint?: string;
  subscriptionTier?: string;
  subscriberEmailSource?: string;
  agenticJobId?: string;
  agenticJobName?: string;
  agenticJobType?: string;
  agenticJobVersion?: string;
  idempotencyKey?: string;
  temperature?: number;
  systemFingerprint?: string;
  mediationLatency?: number;
  inferenceGeo?: string;
  modelHost?: string;
  requestedServiceTier?: string;
  actualServiceTier?: string;
  priorityTier?: PriorityTier;
  systemPrompt?: string;
  inputMessages?: string;
  outputResponse?: string;
  promptsTruncated?: boolean;
}

export type ProviderCallFields = Pick<
  ReveniumPayload,
  | "temperature"
  | "systemFingerprint"
  | "inferenceGeo"
  | "modelHost"
  | "requestedServiceTier"
  | "actualServiceTier"
>;
