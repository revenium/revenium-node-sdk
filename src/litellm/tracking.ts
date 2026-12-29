import { getLogger } from "../_core/config/manager.js";
import { resolveConfig } from "../_core/config/call-config.js";
import { DEFAULT_CONFIG } from "../_core/constants.js";
import { sendToRevenium } from "../_core/metering/api-client.js";
import { getErrorMessage } from "../_core/resilience/error-handler.js";
import { mapStopReason } from "../_core/stop-reason-mapper.js";
import { printUsageSummary } from "../_core/prompt/summary-printer.js";
import { extractPrompts } from "../_core/prompt/extraction.js";
import { readServiceTier, readTemperature } from "../_core/metering/provider-call-fields.js";
import {
  buildEnforcementCriteria,
  type EnforcementCriteria,
} from "../_core/enforcement/evaluator.js";
import {
  getEnvironment,
  getRegion,
  getTraceType,
  getTraceName,
  getParentTransactionId,
  getTransactionName,
  getRetryNumber,
  detectOperationSubtype,
  getTicketId,
  normalizeTicketId,
} from "../_core/metadata/trace-fields.js";
import {
  resolveSkillFields,
  resolveAgenticJobFields,
  resolveAgenticJobFieldsSilently,
  resolvePromptContextFields,
  resolveCallOutcomeFields,
  resolveServiceTierFields,
  resolveMultiAgentFields,
  subscriberWithCredentialAlias,
} from "../_core/metadata/metadata-builder.js";
import {
  extractModelSource,
  extractProvider,
  extractModelName,
  extractModelHost,
} from "./provider-mapper.js";
import { extractUsageTokens, type ExtractedUsageTokens } from "./usage.js";
import type { ReveniumPayload, Subscriber, UsageMetadata } from "../_core/types/index.js";
import type {
  LiteLLMUsageMetadata,
  LiteLLMChatCompletionRequest,
  LiteLLMChatCompletionResponse,
} from "./types.js";
import { getLiteLLMConfig } from "./http-client.js";

export const MIDDLEWARE_SOURCE = "revenium-litellm-node";

function buildSubscriber(metadata?: LiteLLMUsageMetadata): Subscriber | undefined {
  if (!metadata) return undefined;

  const { subscriberId, subscriberEmail, subscriberCredentialName, subscriberCredential } =
    metadata;

  const subscriber: Subscriber = { ...metadata.subscriber };
  if (subscriberId) subscriber.id = subscriberId;
  if (subscriberEmail) subscriber.email = subscriberEmail;
  if (subscriberCredentialName && (subscriberCredential || !subscriber.credential)) {
    subscriber.credential = { name: subscriberCredentialName, value: subscriberCredential };
  }

  return Object.keys(subscriber).length ? subscriber : undefined;
}

export function buildLiteLLMEnforcementCriteria(
  metadata: LiteLLMUsageMetadata | undefined,
  requestedModel: string,
): EnforcementCriteria {
  return buildEnforcementCriteria(
    { ...metadata, subscriber: buildSubscriber(metadata) },
    extractModelName(requestedModel),
    extractProvider(requestedModel),
    resolveAgenticJobFieldsSilently(metadata),
  );
}

export async function sendReveniumMetrics(
  data: ExtractedUsageTokens & {
    requestId: string;
    model: string;
    duration: number;
    finishReason: string | null;
    usageMetadata?: LiteLLMUsageMetadata;
    isStreamed?: boolean;
    timeToFirstToken?: number;
    operationType?: "CHAT" | "EMBED";
    responseFormat?: any;
    request?: LiteLLMChatCompletionRequest;
    response?: LiteLLMChatCompletionResponse;
    systemFingerprint?: string;
    actualServiceTier?: string;
    enforcementScope?: EnforcementCriteria;
  },
): Promise<"key-unusable" | void> {
  const logger = getLogger();
  const litellmConfig = getLiteLLMConfig();

  if (!litellmConfig) {
    logger.warn("LiteLLM configuration not found, skipping tracking");
    return;
  }

  const now = new Date().toISOString();
  const requestTime = new Date(Date.now() - data.duration).toISOString();
  const operationType = data.operationType || "CHAT";
  const isEmbedding = operationType === "EMBED";

  const subscriber = subscriberWithCredentialAlias(
    buildSubscriber(data.usageMetadata),
    data.usageMetadata,
  );
  const region = data.usageMetadata?.region || (await getRegion()) || undefined;

  const attributes: Record<string, unknown> = {};
  if (data.responseFormat) {
    if (typeof data.responseFormat === "object" && data.responseFormat !== null) {
      const formatType = data.responseFormat.type;
      if (formatType) {
        attributes.response_format_type = formatType;
        if (formatType === "json_schema") {
          const schemaName = data.responseFormat.json_schema?.name;
          if (schemaName) {
            attributes.response_format_schema_name = schemaName;
          }
        }
      }
    } else {
      attributes.response_format = data.responseFormat;
    }
  }

  const promptData =
    data.request && data.response
      ? extractPrompts(
          data.request.messages,
          data.response.choices?.[0]?.message?.content || undefined,
          data.usageMetadata,
        )
      : null;

  const payload: ReveniumPayload = {
    stopReason: isEmbedding ? "END" : mapStopReason(data.finishReason, logger),
    costType: "AI",
    isStreamed: isEmbedding ? false : data.isStreamed || false,
    operationType,
    inputTokenCount: data.promptTokens,
    outputTokenCount: isEmbedding ? 0 : data.completionTokens,
    reasoningTokenCount: data.reasoningTokens,
    cacheCreationTokenCount: data.cacheCreationTokens,
    cacheCreation5mTokenCount: data.cacheCreation5mTokens,
    cacheCreation1hTokenCount: data.cacheCreation1hTokens,
    cacheCreation12hTokenCount: data.cacheCreation12hTokens,
    cacheReadTokenCount: data.cachedTokens,
    totalTokenCount: data.totalTokens,
    inputTokenCost: data.inputTokenCost,
    outputTokenCost: data.outputTokenCost,
    totalCost: data.totalCost,
    model: extractModelName(data.model),
    modelSource: extractModelSource(data.model),
    transactionId: data.requestId,
    responseTime: now,
    requestDuration: Math.round(data.duration),
    provider: extractProvider(data.model),
    requestTime,
    completionStartTime: isEmbedding
      ? now
      : data.isStreamed && data.timeToFirstToken
        ? new Date(Date.now() - (data.duration - data.timeToFirstToken)).toISOString()
        : now,
    timeToFirstToken: isEmbedding ? 0 : data.timeToFirstToken || Math.round(data.duration),
    middlewareSource: MIDDLEWARE_SOURCE,
    traceId: data.usageMetadata?.traceId,
    taskType: data.usageMetadata?.taskType,
    agent: data.usageMetadata?.agent,
    organizationName:
      data.usageMetadata?.organizationName ||
      data.usageMetadata?.organizationId ||
      litellmConfig.organizationName ||
      litellmConfig.organizationId,
    productName: data.usageMetadata?.productName || data.usageMetadata?.productId,
    subscriber,
    subscriptionId: data.usageMetadata?.subscriptionId,
    responseQualityScore: data.usageMetadata?.responseQualityScore,
    environment: data.usageMetadata?.environment || getEnvironment() || undefined,
    operationSubtype: data.usageMetadata?.operationSubtype || detectOperationSubtype() || undefined,
    retryNumber: data.usageMetadata?.retryNumber ?? getRetryNumber() ?? undefined,
    parentTransactionId:
      data.usageMetadata?.parentTransactionId || getParentTransactionId() || undefined,
    transactionName: data.usageMetadata?.transactionName || getTransactionName() || undefined,
    region,
    traceType: data.usageMetadata?.traceType || getTraceType() || undefined,
    traceName: data.usageMetadata?.traceName || getTraceName() || undefined,
    ...resolveAgenticJobFields(data.usageMetadata),
    ticketId: data.usageMetadata?.ticketId || getTicketId() || undefined,
    temperature: data.usageMetadata?.temperature ?? readTemperature(data.request?.temperature),
    systemFingerprint: data.usageMetadata?.systemFingerprint ?? data.systemFingerprint,
    mediationLatency: data.usageMetadata?.mediationLatency,
    modelHost: data.usageMetadata?.modelHost ?? extractModelHost(data.model),
    requestedServiceTier: readServiceTier(data.request?.service_tier),
    actualServiceTier: readServiceTier(data.actualServiceTier),
    ...resolveServiceTierFields(data.usageMetadata),
    ...resolveMultiAgentFields(data.usageMetadata),
    ...resolveSkillFields(data.usageMetadata),
    ...resolvePromptContextFields(data.usageMetadata),
    ...resolveCallOutcomeFields(data.usageMetadata),
    attributes: Object.keys(attributes).length > 0 ? attributes : undefined,
    systemPrompt: promptData?.systemPrompt,
    inputMessages: promptData?.inputMessages,
    outputResponse: promptData?.outputResponse,
    promptsTruncated: promptData?.promptsTruncated,
  };

  try {
    return await sendToRevenium(payload, data.enforcementScope);
  } finally {
    printUsageSummary(payload);
  }
}

export function trackUsageAsync(trackingData: Parameters<typeof sendReveniumMetrics>[0]): void {
  const logger = getLogger();

  const isFailSilent = (): boolean => resolveConfig()?.failSilent ?? DEFAULT_CONFIG.FAIL_SILENT;

  sendReveniumMetrics(trackingData)
    .then((delivery) => {
      if (delivery !== "key-unusable") {
        logger.debug("Revenium tracking completed successfully", {
          requestId: trackingData.requestId,
        });
        return;
      }

      if (isFailSilent()) return;

      logger.error("Revenium tracking failed", {
        error: "the Revenium API key is malformed",
        requestId: trackingData.requestId,
      });
    })
    .catch((error) => {
      const details = {
        error: getErrorMessage(error),
        requestId: trackingData.requestId,
      };

      if (isFailSilent()) {
        logger.warn("Revenium tracking failed", details);
        return;
      }

      logger.error("Revenium tracking failed", details);
    });
}

export function trackEmbeddingsUsageAsync(data: {
  requestId: string;
  model: string;
  promptTokens: number;
  totalTokens: number;
  duration: number;
  usageMetadata?: LiteLLMUsageMetadata;
  enforcementScope?: EnforcementCriteria;
}): void {
  trackUsageAsync({
    ...data,
    completionTokens: 0,
    finishReason: "stop",
    isStreamed: false,
    timeToFirstToken: 0,
    operationType: "EMBED",
  });
}

function parseIntegerHeader(value?: string): number | undefined {
  if (!value) return undefined;

  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) ? parsed : undefined;
}

function parseStrictIntegerHeader(value?: string): number | undefined {
  if (!value) return undefined;

  return /^\d+$/.test(value.trim()) ? Number(value) : Number.NaN;
}

export function mergeCallMetadata(
  headerMetadata: LiteLLMUsageMetadata,
  callMetadata?: UsageMetadata,
): LiteLLMUsageMetadata {
  if (!callMetadata) return headerMetadata;

  const definedCallFields = Object.fromEntries(
    Object.entries(callMetadata).filter(([, value]) => value !== undefined),
  );

  return { ...headerMetadata, ...definedCallFields };
}

export function extractMetadataFromHeaders(headers: Record<string, string>): LiteLLMUsageMetadata {
  return {
    subscriberId: headers["x-revenium-subscriber-id"],
    productName: headers["x-revenium-product-name"] || headers["x-revenium-product-id"],
    organizationName:
      headers["x-revenium-organization-name"] || headers["x-revenium-organization-id"],
    traceId: headers["x-revenium-trace-id"],
    taskType: headers["x-revenium-task-type"],
    agent: headers["x-revenium-agent"],
    squadId: headers["x-revenium-squad-id"],
    squadName: headers["x-revenium-squad-name"],
    squadRole: headers["x-revenium-squad-role"],
    agentVersion: headers["x-revenium-agent-version"],
    subscriberEmail: headers["x-revenium-subscriber-email"],
    subscriptionId: headers["x-revenium-subscription-id"],
    subscriberCredentialName: headers["x-revenium-subscriber-credential-name"],
    subscriberCredential: headers["x-revenium-subscriber-credential"],
    environment: headers["x-revenium-environment"],
    operationSubtype: headers["x-revenium-operation-subtype"],
    retryNumber: parseIntegerHeader(headers["x-revenium-retry-number"]),
    parentTransactionId: headers["x-revenium-parent-transaction-id"],
    transactionName: headers["x-revenium-transaction-name"],
    region: headers["x-revenium-region"],
    credentialAlias: headers["x-revenium-credential-alias"],
    traceType: headers["x-revenium-trace-type"],
    traceName: headers["x-revenium-trace-name"],
    ticketId: normalizeTicketId(headers["x-revenium-ticket-id"]),
    agenticJobId: headers["x-revenium-agentic-job-id"],
    agenticJobName: headers["x-revenium-agentic-job-name"],
    agenticJobType: headers["x-revenium-agentic-job-type"],
    agenticJobVersion: headers["x-revenium-agentic-job-version"],
    skillName: headers["x-revenium-skill-name"],
    skillSource: headers["x-revenium-skill-source"],
    skillKind: headers["x-revenium-skill-kind"],
    skillPluginName: headers["x-revenium-skill-plugin-name"],
    skillMarketplaceName: headers["x-revenium-skill-marketplace-name"],
    skillInvocationTrigger: headers["x-revenium-skill-invocation-trigger"],
    effort: headers["x-revenium-effort"],
    promptId: headers["x-revenium-prompt-id"],
    promptLength: parseStrictIntegerHeader(headers["x-revenium-prompt-length"]),
    querySource: headers["x-revenium-query-source"],
    speed: headers["x-revenium-speed"],
    subagentType: headers["x-revenium-subagent-type"],
    capturePrompts: headers["x-revenium-capture-prompts"]
      ? headers["x-revenium-capture-prompts"].toLowerCase() === "true"
      : undefined,
  };
}

export function extractUsageFromResponse(
  response: LiteLLMChatCompletionResponse,
  model: string,
  servedDeployment?: string,
): ExtractedUsageTokens & { finishReason: string | null } {
  return {
    ...extractUsageTokens(response.usage, model, response.model, servedDeployment),
    finishReason: response.choices?.[0]?.finish_reason || null,
  };
}
