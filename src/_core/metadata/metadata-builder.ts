import { SKIP_REASONS, Subscriber, UsageMetadata } from "../types/index.js";
import { getJobContext } from "../jobs/job-context.js";
import { ENV_VARS } from "../constants.js";
import { getLogger } from "../config/manager.js";
import { resolveConfig } from "../config/call-config.js";
import { getCredentialAlias } from "./trace-fields.js";
import { readableText } from "../enforcement/identity.js";
import { truncateString } from "../prompt/extraction.js";
import {
  getErrorMessage,
  getErrorStatus,
  isAbortError,
  isHttpStatusCode,
  type SdkAbortError,
} from "../resilience/error-handler.js";

interface MetadataFieldConfig {
  source: keyof UsageMetadata;
  target?: string;
  transform?: (value: unknown) => unknown;
}

interface MetadataFieldRule {
  accepts: (value: unknown) => boolean;
  description: string;
}

const MAX_ERROR_REASON_LENGTH = 255;
const BACKEND_SQUAD_COLUMN_MAX_LENGTH = 256;
const BACKEND_AGENT_VERSION_COLUMN_MAX_LENGTH = 64;
const BACKEND_CREDENTIAL_NAME_COLUMN_MAX_LENGTH = 255;
const BACKEND_IMAGE_SOURCE_TRANSACTION_ID_COLUMN_MAX_LENGTH = 100;
const BACKEND_VIDEO_SOURCE_TRANSACTION_ID_COLUMN_MAX_LENGTH = 255;

const ERROR_CODE_RULE: MetadataFieldRule = {
  accepts: isHttpStatusCode,
  description: "an integer between 100 and 599",
};

const BILLING_SKIPPED_RULE: MetadataFieldRule = {
  accepts: (value) => typeof value === "boolean",
  description: "a boolean",
};

export const SERVICE_TIER_RULE: MetadataFieldRule = {
  accepts: (value) => typeof value === "string" && value !== "",
  description: "a non-empty string",
};

function boundedStringRule(maxLength: number): MetadataFieldRule {
  return {
    accepts: (value) => typeof value === "string" && value !== "" && value.length <= maxLength,
    description: `a non-empty string of at most ${maxLength} characters`,
  };
}

const SQUAD_FIELD_RULE = boundedStringRule(BACKEND_SQUAD_COLUMN_MAX_LENGTH);
const AGENT_VERSION_RULE = boundedStringRule(BACKEND_AGENT_VERSION_COLUMN_MAX_LENGTH);
const CREDENTIAL_ALIAS_RULE = boundedStringRule(BACKEND_CREDENTIAL_NAME_COLUMN_MAX_LENGTH);

const SKIP_REASON_RULE: MetadataFieldRule = {
  accepts: (value) => (SKIP_REASONS as readonly unknown[]).includes(value),
  description: `one of ${SKIP_REASONS.join(", ")}`,
};

function acceptOrDrop(field: string, rule: MetadataFieldRule, value: unknown): unknown {
  if (rule.accepts(value)) return value;
  getLogger().warn(`${field} is not ${rule.description}. Dropping it.`, { field });
  return undefined;
}

const CALL_OUTCOME_FIELD_MAP: MetadataFieldConfig[] = [
  {
    source: "errorReason",
    transform: (value) =>
      typeof value === "string" && value.trim()
        ? truncateString(value, MAX_ERROR_REASON_LENGTH).value
        : undefined,
  },
  {
    source: "errorCode",
    transform: (value) => acceptOrDrop("errorCode", ERROR_CODE_RULE, value),
  },
  {
    source: "billingSkipped",
    transform: (value) => acceptOrDrop("billingSkipped", BILLING_SKIPPED_RULE, value),
  },
  {
    source: "skipReason",
    transform: (value) => acceptOrDrop("skipReason", SKIP_REASON_RULE, value),
  },
];

const SERVICE_TIER_FIELD_MAP: MetadataFieldConfig[] = [
  {
    source: "requestedServiceTier",
    transform: (value) => acceptOrDrop("requestedServiceTier", SERVICE_TIER_RULE, value),
  },
  {
    source: "actualServiceTier",
    transform: (value) => acceptOrDrop("actualServiceTier", SERVICE_TIER_RULE, value),
  },
];

function sourceLineageFieldMap(maxLength: number): MetadataFieldConfig[] {
  const rule = boundedStringRule(maxLength);
  return [
    {
      source: "sourceTransactionId",
      transform: (value) => acceptOrDrop("sourceTransactionId", rule, value),
    },
  ];
}

const IMAGE_LINEAGE_FIELD_MAP = sourceLineageFieldMap(
  BACKEND_IMAGE_SOURCE_TRANSACTION_ID_COLUMN_MAX_LENGTH,
);
const VIDEO_LINEAGE_FIELD_MAP = sourceLineageFieldMap(
  BACKEND_VIDEO_SOURCE_TRANSACTION_ID_COLUMN_MAX_LENGTH,
);

const MULTI_AGENT_FIELD_MAP: MetadataFieldConfig[] = [
  {
    source: "squadId",
    transform: (value) => acceptOrDrop("squadId", SQUAD_FIELD_RULE, value),
  },
  {
    source: "squadName",
    transform: (value) => acceptOrDrop("squadName", SQUAD_FIELD_RULE, value),
  },
  {
    source: "squadRole",
    transform: (value) => acceptOrDrop("squadRole", SQUAD_FIELD_RULE, value),
  },
  {
    source: "agentVersion",
    transform: (value) => acceptOrDrop("agentVersion", AGENT_VERSION_RULE, value),
  },
];

const METADATA_FIELD_MAP: MetadataFieldConfig[] = [
  { source: "traceId" },
  { source: "taskType" },
  { source: "agent" },
  ...MULTI_AGENT_FIELD_MAP,
  { source: "organizationName" },
  { source: "productName" },
  { source: "subscriptionId" },
  {
    source: "responseQualityScore",
    transform: (value: unknown) => {
      if (typeof value === "number") return Math.max(0, Math.min(1, value));
      return value;
    },
  },
  { source: "agenticJobId" },
  { source: "agenticJobName" },
  { source: "agenticJobType" },
  { source: "agenticJobVersion" },
  { source: "retryNumber" },
  { source: "environment" },
  { source: "region" },
  { source: "parentTransactionId" },
  { source: "transactionName" },
  { source: "traceType" },
  { source: "traceName" },
  { source: "ticketId" },
  { source: "operationSubtype" },
  ...CALL_OUTCOME_FIELD_MAP,
  { source: "mediationLatency" },
  { source: "systemFingerprint" },
  { source: "temperature" },
  { source: "modelHost" },
  ...SERVICE_TIER_FIELD_MAP,
  { source: "idempotencyKey" },
];

const SKILL_FIELD_MAP: Record<string, (keyof UsageMetadata)[]> = {
  skillName: ["skillName", "skill_name"],
  skillSource: ["skillSource", "skill_source"],
  skillKind: ["skillKind", "skill_kind"],
  skillPluginName: ["skillPluginName", "skill_plugin_name"],
  skillMarketplaceName: ["skillMarketplaceName", "skill_marketplace_name"],
  skillInvocationTrigger: ["skillInvocationTrigger", "skill_invocation_trigger"],
};

const SKILL_FIELD_MAX_LENGTHS: Record<string, number> = {
  skillName: 256, // mirrors the backend skill name column limit
  skillSource: 50, // mirrors the backend skill source column limit
  skillKind: 50, // mirrors the backend skill kind column limit
  skillPluginName: 256, // mirrors the backend skill plugin name column limit
  skillMarketplaceName: 256, // mirrors the backend skill marketplace name column limit
  skillInvocationTrigger: 32, // mirrors the backend skill invocation trigger column limit
};

interface PromptContextField {
  aliases: (keyof UsageMetadata)[];
  rule: MetadataFieldRule;
}

const IDENTIFIER_CHARACTERS = "A-Za-z0-9_-";
const QUALIFIED_IDENTIFIER_CHARACTERS = "A-Za-z0-9._:-";
const SLUG_CHARACTERS = "A-Za-z0-9._-";
const PROMPT_TAG_MAX_LENGTH = 16;
const INFERENCE_GEO_MAX_LENGTH = 16;
const PROMPT_ID_MAX_LENGTH = 64;
const PROMPT_ORIGIN_MAX_LENGTH = 128;
const PROMPT_LENGTH_MAX = 2_147_483_647;
const CCR_SESSION_ID_MAX_LENGTH = 128;
const CALL_SURFACE_MAX_LENGTH = 64;
const CODING_ASSISTANT_LABEL_MAX_LENGTH = 100;
const SUBSCRIBER_EMAIL_SOURCE_MAX_LENGTH = 20;

function tokenRule(characters: string, maxLength: number): MetadataFieldRule {
  const pattern = new RegExp(`^[${characters}]{1,${maxLength}}$`);
  return {
    accepts: (value) => typeof value === "string" && pattern.test(value),
    description: `a string matching ${pattern.source}`,
  };
}

const PROMPT_TAG_RULE = tokenRule(IDENTIFIER_CHARACTERS, PROMPT_TAG_MAX_LENGTH);
export const INFERENCE_GEO_RULE = tokenRule(IDENTIFIER_CHARACTERS, INFERENCE_GEO_MAX_LENGTH);
const PROMPT_ID_RULE = tokenRule(IDENTIFIER_CHARACTERS, PROMPT_ID_MAX_LENGTH);
const PROMPT_ORIGIN_RULE = tokenRule(QUALIFIED_IDENTIFIER_CHARACTERS, PROMPT_ORIGIN_MAX_LENGTH);

const CCR_SESSION_ID_RULE = tokenRule(IDENTIFIER_CHARACTERS, CCR_SESSION_ID_MAX_LENGTH);
const CALL_SURFACE_RULE = tokenRule(SLUG_CHARACTERS, CALL_SURFACE_MAX_LENGTH);
const CODING_ASSISTANT_LABEL_RULE = boundedStringRule(CODING_ASSISTANT_LABEL_MAX_LENGTH);
const SUBSCRIBER_EMAIL_SOURCE_RULE = boundedStringRule(SUBSCRIBER_EMAIL_SOURCE_MAX_LENGTH);

const PROMPT_LENGTH_RULE: MetadataFieldRule = {
  accepts: (value) =>
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= PROMPT_LENGTH_MAX,
  description: `an integer between 0 and ${PROMPT_LENGTH_MAX}`,
};

const PROMPT_CONTEXT_FIELDS: Record<string, PromptContextField> = {
  effort: { aliases: ["effort"], rule: PROMPT_TAG_RULE },
  promptId: { aliases: ["promptId", "prompt_id"], rule: PROMPT_ID_RULE },
  promptLength: { aliases: ["promptLength", "prompt_length"], rule: PROMPT_LENGTH_RULE },
  querySource: { aliases: ["querySource", "query_source"], rule: PROMPT_ORIGIN_RULE },
  speed: { aliases: ["speed"], rule: PROMPT_TAG_RULE },
  inferenceGeo: { aliases: ["inferenceGeo"], rule: INFERENCE_GEO_RULE },
  subagentType: { aliases: ["subagentType", "subagent_type"], rule: PROMPT_ORIGIN_RULE },
  ccrSessionId: { aliases: ["ccrSessionId", "ccr_session_id"], rule: CCR_SESSION_ID_RULE },
  clientSurface: { aliases: ["clientSurface", "client_surface"], rule: CALL_SURFACE_RULE },
  codingAssistantAccountUuid: {
    aliases: ["codingAssistantAccountUuid", "coding_assistant_account_uuid"],
    rule: CODING_ASSISTANT_LABEL_RULE,
  },
  entrypoint: { aliases: ["entrypoint"], rule: CALL_SURFACE_RULE },
  subscriptionTier: {
    aliases: ["subscriptionTier", "subscription_tier"],
    rule: CODING_ASSISTANT_LABEL_RULE,
  },
  subscriberEmailSource: {
    aliases: ["subscriberEmailSource", "subscriber_email_source"],
    rule: SUBSCRIBER_EMAIL_SOURCE_RULE,
  },
};

function truncateToLimit(value: unknown, maxLength: number): unknown {
  if (typeof value === "string" && value.length > maxLength) return value.slice(0, maxLength);
  return value;
}

const AGENTIC_JOB_ENV_VARS = {
  agenticJobId: ENV_VARS.AGENTIC_JOB_ID,
  agenticJobName: ENV_VARS.AGENTIC_JOB_NAME,
  agenticJobType: ENV_VARS.AGENTIC_JOB_TYPE,
  agenticJobVersion: ENV_VARS.AGENTIC_JOB_VERSION,
} as const;

type AgenticJobFields = Partial<Pick<UsageMetadata, keyof typeof AGENTIC_JOB_ENV_VARS>>;

const AGENTIC_JOB_FIELDS = Object.keys(AGENTIC_JOB_ENV_VARS) as (keyof AgenticJobFields)[];

const AGENTIC_JOB_ID_MAX_LENGTH = 255;

const AGENTIC_JOB_ID_PATTERN = new RegExp(
  `^(?!types$|conversion-funnel$)[a-zA-Z0-9][a-zA-Z0-9._-]{0,${AGENTIC_JOB_ID_MAX_LENGTH - 1}}$`,
);

type AgenticJobSource = typeof ENV_VARS.AGENTIC_JOB_ID | "job context" | "usage metadata";

function getJobFieldsFromEnv(): AgenticJobFields {
  const result: AgenticJobFields = {};

  for (const field of AGENTIC_JOB_FIELDS) {
    const value = process.env[AGENTIC_JOB_ENV_VARS[field]];
    if (value) result[field] = value;
  }

  return result;
}

function isAcceptedAgenticJobId(agenticJobId: string): boolean {
  return AGENTIC_JOB_ID_PATTERN.test(agenticJobId);
}

export function normalizeAgenticJobId(
  agenticJobId: string | undefined,
  source: AgenticJobSource,
): string | undefined {
  if (!agenticJobId) return undefined;

  if (!isAcceptedAgenticJobId(agenticJobId)) {
    getLogger().warn(
      `agenticJobId is not a string matching ${AGENTIC_JOB_ID_PATTERN.source}. Dropping it.`,
      { agenticJobId: String(agenticJobId).slice(0, AGENTIC_JOB_ID_MAX_LENGTH), source },
    );
    return undefined;
  }

  return agenticJobId;
}

function pickAgenticJobFields(source: AgenticJobFields): AgenticJobFields {
  const fields: AgenticJobFields = {};

  for (const field of AGENTIC_JOB_FIELDS) {
    const value = source[field];
    if (value) fields[field] = value;
  }

  return fields;
}

function collectAgenticJobFields(
  usageMetadata: UsageMetadata | undefined,
  acceptsJobId: (agenticJobId: string, source: AgenticJobSource) => boolean,
): AgenticJobFields {
  const sources: [AgenticJobSource, AgenticJobFields][] = [
    [ENV_VARS.AGENTIC_JOB_ID, getJobFieldsFromEnv()],
    ["job context", getJobContext()],
    ["usage metadata", usageMetadata ?? {}],
  ];
  const candidates = sources.map(([source, sourceFields]) => {
    const fields = pickAgenticJobFields(sourceFields);
    const hasRejectedId =
      fields.agenticJobId !== undefined && !acceptsJobId(fields.agenticJobId, source);
    return { fields, hasRejectedId };
  });
  const hasAcceptedId = candidates.some(
    ({ fields, hasRejectedId }) => fields.agenticJobId && !hasRejectedId,
  );
  const resolved: AgenticJobFields = {};

  for (const { fields, hasRejectedId } of candidates) {
    if (!hasRejectedId) {
      Object.assign(resolved, fields);
    } else if (!hasAcceptedId) {
      const { agenticJobId, ...descriptors } = fields;
      Object.assign(resolved, descriptors);
    }
  }

  return resolved;
}

export function resolveAgenticJobFields(usageMetadata?: UsageMetadata): AgenticJobFields {
  return collectAgenticJobFields(
    usageMetadata,
    (agenticJobId, source) => normalizeAgenticJobId(agenticJobId, source) !== undefined,
  );
}

export function resolveAgenticJobFieldsSilently(usageMetadata?: UsageMetadata): AgenticJobFields {
  return collectAgenticJobFields(usageMetadata, isAcceptedAgenticJobId);
}

export function resolveSkillFields(usageMetadata?: UsageMetadata): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (!usageMetadata) return result;

  for (const [targetField, aliases] of Object.entries(SKILL_FIELD_MAP)) {
    const alias = aliases.find((source) => usageMetadata[source] !== undefined);
    if (alias) {
      result[targetField] = truncateToLimit(
        usageMetadata[alias],
        SKILL_FIELD_MAX_LENGTHS[targetField],
      );
    }
  }

  return result;
}

export function resolvePromptContextFields(usageMetadata?: UsageMetadata): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (!usageMetadata) return result;

  for (const [field, { aliases, rule }] of Object.entries(PROMPT_CONTEXT_FIELDS)) {
    const alias = aliases.find((source) => usageMetadata[source] != null);
    if (!alias) continue;

    const value = acceptOrDrop(field, rule, usageMetadata[alias]);
    if (value !== undefined) result[field] = value;
  }

  return result;
}

function withoutAgenticJobFields(usageMetadata?: UsageMetadata): UsageMetadata {
  const otherFields: UsageMetadata = { ...usageMetadata };
  for (const field of AGENTIC_JOB_FIELDS) delete otherFields[field];
  return otherFields;
}

export function mergeAgenticJobFields(
  usageMetadata?: UsageMetadata,
  jobFields: AgenticJobFields = resolveAgenticJobFields(usageMetadata),
): UsageMetadata {
  return { ...withoutAgenticJobFields(usageMetadata), ...jobFields };
}

export function mergeCollectedMetadata(
  submittedMetadata?: UsageMetadata,
  collectedMetadata?: UsageMetadata,
): UsageMetadata {
  const collectedJobId = submittedMetadata?.agenticJobId
    ? collectedMetadata?.agenticJobId
    : resolveAgenticJobFieldsSilently(collectedMetadata).agenticJobId;
  const submitted = collectedJobId ? withoutAgenticJobFields(submittedMetadata) : submittedMetadata;
  return { ...submitted, ...collectedMetadata };
}

function resolveMappedFields(
  fieldMap: MetadataFieldConfig[],
  usageMetadata: UsageMetadata,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const config of fieldMap) {
    const value = usageMetadata[config.source];
    if (value === undefined) continue;

    const transformedValue = config.transform ? config.transform(value) : value;
    if (transformedValue === undefined) continue;

    result[config.target || config.source] = transformedValue;
  }

  return result;
}

export function resolveCallOutcomeFields(usageMetadata?: UsageMetadata): Record<string, unknown> {
  return usageMetadata ? resolveMappedFields(CALL_OUTCOME_FIELD_MAP, usageMetadata) : {};
}

export function resolveServiceTierFields(usageMetadata?: UsageMetadata): Record<string, unknown> {
  return usageMetadata ? resolveMappedFields(SERVICE_TIER_FIELD_MAP, usageMetadata) : {};
}

export function resolveImageLineageFields(usageMetadata?: UsageMetadata): Record<string, unknown> {
  return usageMetadata ? resolveMappedFields(IMAGE_LINEAGE_FIELD_MAP, usageMetadata) : {};
}

export function resolveVideoLineageFields(usageMetadata?: UsageMetadata): Record<string, unknown> {
  return usageMetadata ? resolveMappedFields(VIDEO_LINEAGE_FIELD_MAP, usageMetadata) : {};
}

function withConfiguredAgentVersion(usageMetadata?: UsageMetadata | null): UsageMetadata {
  const agentVersion =
    usageMetadata?.agentVersion ??
    resolveConfig()?.agentVersion ??
    (process.env[ENV_VARS.AGENT_VERSION] || undefined);
  return { ...usageMetadata, agentVersion };
}

export function resolveMultiAgentFields(usageMetadata?: UsageMetadata): Record<string, unknown> {
  return resolveMappedFields(MULTI_AGENT_FIELD_MAP, withConfiguredAgentVersion(usageMetadata));
}

function isSupplied(value: unknown): boolean {
  return typeof value === "string" ? readableText(value) !== null : value != null;
}

function identifiesSubscriber(subscriber: Subscriber | undefined): boolean {
  const credential = subscriber?.credential;
  return [subscriber?.id, subscriber?.email, credential?.name, credential?.value].some(isSupplied);
}

function readCredentialAlias(usageMetadata: UsageMetadata | undefined): unknown {
  const alias = usageMetadata?.credentialAlias ?? getCredentialAlias();
  return typeof alias === "string" ? alias.trim() : alias;
}

function applyCredentialAlias(
  subscriber: Subscriber | undefined,
  usageMetadata: UsageMetadata | undefined,
  acceptsAlias: (alias: unknown) => alias is string,
): Subscriber | undefined {
  if (identifiesSubscriber(subscriber)) return subscriber;

  const alias = readCredentialAlias(usageMetadata);
  if (!isSupplied(alias) || !acceptsAlias(alias)) return subscriber;

  return { ...subscriber, credential: { ...subscriber?.credential, name: alias } };
}

export function subscriberWithCredentialAlias(
  subscriber: Subscriber | undefined,
  usageMetadata: UsageMetadata | undefined,
): Subscriber | undefined {
  return applyCredentialAlias(
    subscriber,
    usageMetadata,
    (alias): alias is string =>
      acceptOrDrop("credentialAlias", CREDENTIAL_ALIAS_RULE, alias) !== undefined,
  );
}

export function subscriberWithCredentialAliasSilently(
  subscriber: Subscriber | undefined,
  usageMetadata: UsageMetadata | undefined,
): Subscriber | undefined {
  return applyCredentialAlias(subscriber, usageMetadata, (alias): alias is string =>
    CREDENTIAL_ALIAS_RULE.accepts(alias),
  );
}

export function buildMetadataFields(usageMetadata?: UsageMetadata): Record<string, unknown> {
  const merged = mergeAgenticJobFields(withConfiguredAgentVersion(usageMetadata));
  const result = resolveMappedFields(METADATA_FIELD_MAP, merged);

  const subscriber = subscriberWithCredentialAlias(merged.subscriber, merged);
  if (subscriber !== undefined) result.subscriber = subscriber;

  if (merged.organizationName || merged.organizationId) {
    result.organizationName = merged.organizationName || merged.organizationId;
  }

  if (merged.productName || merged.productId) {
    result.productName = merged.productName || merged.productId;
  }

  Object.assign(result, resolveSkillFields(merged));

  return result;
}

export function validateMetadata(
  usageMetadata?: UsageMetadata,
  requiredFields: (keyof UsageMetadata)[] = [],
): { isValid: boolean; missingFields: string[]; warnings: string[] } {
  const missingFields: string[] = [];
  const warnings: string[] = [];

  if (!usageMetadata && requiredFields.length > 0) {
    return {
      isValid: false,
      missingFields: requiredFields as string[],
      warnings: ["No metadata provided"],
    };
  }

  if (usageMetadata) {
    for (const field of requiredFields) {
      if (!usageMetadata[field]) missingFields.push(String(field));
    }

    if (usageMetadata.responseQualityScore) {
      const score = usageMetadata.responseQualityScore;
      if (typeof score !== "number" || score < 0 || score > 1) {
        warnings.push("responseQualityScore should be a number between 0.0 and 1.0");
      }
    }

    if (usageMetadata.subscriber?.email && !usageMetadata.subscriber.email.includes("@")) {
      warnings.push("subscriber.email does not appear to be a valid email address");
    }
  }

  return { isValid: missingFields.length === 0, missingFields, warnings };
}

export function mergeMetadata(...sources: (UsageMetadata | undefined)[]): UsageMetadata {
  const result: UsageMetadata = {};
  for (const source of sources.reverse()) {
    if (source) Object.assign(result, source);
  }
  return result;
}

export function resolveCallMetadata<T extends object>(
  params: T & { usageMetadata?: UsageMetadata },
  explicit?: UsageMetadata,
): { metadata: UsageMetadata | undefined; cleanParams: Omit<T, "usageMetadata"> } {
  const { usageMetadata, ...cleanParams } = params;
  return { metadata: explicit ?? usageMetadata, cleanParams };
}

export function withProviderError(
  usageMetadata: UsageMetadata | undefined,
  error: unknown,
  sdkAbortError?: SdkAbortError,
): UsageMetadata | undefined {
  if (error === undefined || isAbortError(error, sdkAbortError)) return usageMetadata;
  return {
    ...usageMetadata,
    errorReason: getErrorMessage(error),
    errorCode: getErrorStatus(error) ?? usageMetadata?.errorCode,
  };
}
