import { randomUUID } from "crypto";
import { getLogger } from "../_core/config/manager.js";
import { resolveConfig, runWithCallConfig } from "../_core/config/call-config.js";
import {
  trackUsageAsync,
  trackEmbeddingsUsageAsync,
  extractMetadataFromHeaders,
  mergeCallMetadata,
  extractUsageFromResponse,
  buildLiteLLMEnforcementCriteria,
  MIDDLEWARE_SOURCE,
} from "./tracking.js";
import { claimMetering, getCallUsageMetadata } from "../_core/metering/metering-context.js";
import { enforceCostControls } from "../_core/enforcement/evaluator.js";
import { StreamingResponseParser, resetStreamUsageWarning } from "./sse-parser.js";
import { createUsageChunkFilter } from "./usage-chunk-filter.js";
import type {
  LiteLLMConfig,
  LiteLLMUsageMetadata,
  RequestBody,
  RequestContext,
  LiteLLMChatCompletionRequest,
  LiteLLMChatCompletionResponse,
  LiteLLMEmbeddingRequest,
  LiteLLMEmbeddingResponse,
} from "./types.js";

const SUPPORTED_ENDPOINTS = [
  "/chat/completions",
  "/v1/chat/completions",
  "/embeddings",
  "/v1/embeddings",
];

const SERVED_DEPLOYMENT_HEADER = "x-litellm-model-name";

let litellmConfig: LiteLLMConfig | null = null;
let isPatched = false;
let originalFetch: typeof globalThis.fetch | null = null;

export function getLiteLLMConfig(): LiteLLMConfig | null {
  return litellmConfig;
}

export function setLiteLLMConfig(config: LiteLLMConfig): void {
  litellmConfig = config;
}

function isLiteLLMProxyRequest(url: string): boolean {
  if (!litellmConfig) return false;
  try {
    const requestUrl = new URL(url);
    const proxyUrl = new URL(litellmConfig.litellmProxyUrl);

    const isSameHost = requestUrl.hostname === proxyUrl.hostname;
    const isSamePort =
      requestUrl.port === proxyUrl.port ||
      ((requestUrl.port === "80" || requestUrl.port === "443") && proxyUrl.port === "");

    let isCorrectEndpoint = false;
    if (SUPPORTED_ENDPOINTS.some((endpoint) => proxyUrl.pathname.endsWith(endpoint))) {
      isCorrectEndpoint = requestUrl.pathname === proxyUrl.pathname;
    } else {
      isCorrectEndpoint = SUPPORTED_ENDPOINTS.some((endpoint) =>
        requestUrl.pathname.endsWith(endpoint),
      );
    }
    return isSameHost && isSamePort && isCorrectEndpoint;
  } catch {
    return false;
  }
}

async function parseRequestBody<T>(requestContext: RequestContext): Promise<T | null> {
  if (!requestContext.body) return null;
  try {
    const bodyText =
      typeof requestContext.body === "string"
        ? requestContext.body
        : await new Response(requestContext.body as string | Blob | ReadableStream).text();
    return JSON.parse(bodyText);
  } catch {
    return null;
  }
}

function extractRequestBody(body: RequestBody): LiteLLMChatCompletionRequest | undefined {
  try {
    if (typeof body === "string") {
      return JSON.parse(body);
    } else if (typeof body === "object" && body !== null && "model" in body && "messages" in body) {
      return body as unknown as LiteLLMChatCompletionRequest;
    }
  } catch {
    // skip
  }
  return undefined;
}

async function handleNonStreamingResponse(
  response: Response,
  requestContext: RequestContext,
  requestId: string,
  duration: number,
  model: string,
  responseFormat?: any,
): Promise<void> {
  const logger = getLogger();
  try {
    const responseData = (await response.json()) as LiteLLMChatCompletionResponse;
    const servedDeployment = response.headers.get(SERVED_DEPLOYMENT_HEADER) ?? undefined;
    const usage = extractUsageFromResponse(responseData, model, servedDeployment);
    const requestBody = extractRequestBody(requestContext.body);

    trackUsageAsync({
      ...usage,
      requestId,
      model,
      duration,
      usageMetadata: requestContext.metadata,
      isStreamed: false,
      responseFormat,
      request: requestBody,
      response: responseData,
      systemFingerprint: responseData.system_fingerprint ?? undefined,
      actualServiceTier: responseData.service_tier ?? undefined,
      enforcementScope: requestContext.enforcementScope,
    });
  } catch (error) {
    logger.error("Error processing non-streaming response", {
      error: error instanceof Error ? error.message : String(error),
      requestId,
    });
  }
}

async function handleStreamingResponse(
  response: Response,
  requestContext: RequestContext,
  requestId: string,
  duration: number,
  model: string,
  responseFormat?: any,
): Promise<void> {
  const logger = getLogger();
  const requestBody = extractRequestBody(requestContext.body);

  if (!response.body) {
    logger.debug("LiteLLM streamed chat answered without a body", { requestId, model });
    return;
  }

  try {
    const streamParser = new StreamingResponseParser(
      requestId,
      model,
      requestContext,
      duration,
      responseFormat,
      requestBody,
      response.headers.get(SERVED_DEPLOYMENT_HEADER) ?? undefined,
    );
    await streamParser.parseStream(response.body);
  } catch (error) {
    logger.error("Error parsing streaming response", {
      error: error instanceof Error ? error.message : String(error),
      requestId,
    });
  }
}

async function handleEmbeddingResponse(
  response: Response,
  requestContext: RequestContext,
  requestId: string,
  duration: number,
  model: string,
): Promise<void> {
  const logger = getLogger();
  try {
    const responseData = (await response.json()) as LiteLLMEmbeddingResponse;
    const usage = responseData.usage;

    trackEmbeddingsUsageAsync({
      requestId,
      model,
      promptTokens: usage.prompt_tokens,
      totalTokens: usage.total_tokens,
      duration,
      usageMetadata: requestContext.metadata,
      enforcementScope: requestContext.enforcementScope,
    });
  } catch (error) {
    logger.error("Error processing embeddings response", {
      error: error instanceof Error ? error.message : String(error),
      requestId,
    });
  }
}

async function handleSuccessfulResponse(
  requestContext: RequestContext,
  responseClone: Response,
  requestId: string,
  duration: number,
): Promise<void> {
  const logger = getLogger();
  try {
    const url = new URL(requestContext.url);
    const isEmbeddingsEndpoint =
      url.pathname.endsWith("/embeddings") || url.pathname.endsWith("/v1/embeddings");

    if (isEmbeddingsEndpoint) {
      const requestData = await parseRequestBody<LiteLLMEmbeddingRequest>(requestContext);
      const model = requestData?.model || "unknown";
      await handleEmbeddingResponse(responseClone, requestContext, requestId, duration, model);
    } else {
      const requestData = await parseRequestBody<LiteLLMChatCompletionRequest>(requestContext);
      const isStreaming = requestData?.stream === true;
      const model = requestData?.model || "unknown";
      const responseFormat = requestData?.response_format;

      if (isStreaming) {
        await handleStreamingResponse(
          responseClone,
          requestContext,
          requestId,
          duration,
          model,
          responseFormat,
        );
      } else {
        await handleNonStreamingResponse(
          responseClone,
          requestContext,
          requestId,
          duration,
          model,
          responseFormat,
        );
      }
    }
  } catch (error) {
    logger.error("Error handling LiteLLM response", {
      error: error instanceof Error ? error.message : String(error),
      requestId,
    });
  }
}

function withOrganizationDefaults(
  metadata: LiteLLMUsageMetadata,
  config: LiteLLMConfig,
): LiteLLMUsageMetadata {
  return {
    ...metadata,
    organizationName:
      metadata.organizationName ||
      metadata.organizationId ||
      config.organizationName ||
      config.organizationId,
  };
}

function acceptsStreamOptions(streamOptions: unknown): boolean {
  return (
    streamOptions == null || (typeof streamOptions === "object" && !Array.isArray(streamOptions))
  );
}

function isStreamWithoutRequestedUsage(
  body: RequestBody,
  requestBody: LiteLLMChatCompletionRequest | undefined,
): requestBody is LiteLLMChatCompletionRequest {
  return (
    typeof body === "string" &&
    requestBody?.stream === true &&
    acceptsStreamOptions(requestBody.stream_options) &&
    requestBody.stream_options?.include_usage !== true
  );
}

function withRequestedStreamUsage(
  requestBody: LiteLLMChatCompletionRequest,
  headers: Headers,
): RequestInit {
  const outgoingHeaders = new Headers(headers);
  outgoingHeaders.delete("content-length");
  return {
    headers: outgoingHeaders,
    body: JSON.stringify({
      ...requestBody,
      stream_options: { ...requestBody.stream_options, include_usage: true },
    }),
  };
}

function withoutUsageOnlyChunks(response: Response): Response {
  if (!response.body) return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  const filtered = new Response(response.body.pipeThrough(createUsageChunkFilter()), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  return Object.defineProperties(filtered, {
    url: { value: response.url },
    redirected: { value: response.redirected },
    type: { value: response.type },
  });
}

function createPatchedFetch(): typeof fetch {
  return async function patchedFetch(input: any, init?: RequestInit): Promise<Response> {
    const logger = getLogger();
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    if (!litellmConfig || !isLiteLLMProxyRequest(url)) {
      if (!originalFetch) throw new Error("Original fetch function not available");
      return originalFetch(input, init);
    }

    const rawHeaders = init?.headers ? Object.fromEntries(new Headers(init.headers)) : {};
    const body = (init?.body as RequestBody) || null;
    const requestBody = extractRequestBody(body);
    const metadata = withOrganizationDefaults(
      mergeCallMetadata(extractMetadataFromHeaders(rawHeaders), getCallUsageMetadata()),
      litellmConfig,
    );

    const enforcementScope = buildLiteLLMEnforcementCriteria(
      metadata,
      requestBody?.model || "unknown",
    );
    await enforceCostControls(enforcementScope);

    const requestContext: RequestContext = {
      url,
      method: init?.method || "GET",
      headers: rawHeaders,
      body,
      startTime: Date.now(),
      metadata,
      enforcementScope,
    };

    const callConfig = resolveConfig();
    const requestId = randomUUID();

    try {
      const headers = new Headers(init?.headers);
      if (litellmConfig.litellmApiKey)
        headers.set("Authorization", `Bearer ${litellmConfig.litellmApiKey}`);

      if (!originalFetch) throw new Error("Original fetch function not available");

      const injectsUsage = isStreamWithoutRequestedUsage(body, requestBody);
      const outgoing = injectsUsage ? withRequestedStreamUsage(requestBody, headers) : { headers };
      const response = await originalFetch(input, { ...init, ...outgoing });

      if (response.ok && requestContext.method === "POST") {
        const duration = Date.now() - requestContext.startTime;
        const meteringResponse = response.clone();
        claimMetering(MIDDLEWARE_SOURCE);
        void runWithCallConfig(callConfig, () =>
          handleSuccessfulResponse(requestContext, meteringResponse, requestId, duration),
        );
      }

      return injectsUsage && response.ok ? withoutUsageOnlyChunks(response) : response;
    } catch (error) {
      logger.error("LiteLLM Proxy request error", {
        error: error instanceof Error ? error.message : String(error),
        requestId,
      });
      throw error;
    }
  };
}

export function patchHttpClient(): boolean {
  const logger = getLogger();
  if (isPatched) return true;

  if (typeof globalThis.fetch !== "function") {
    logger.error("Global fetch function not available");
    return false;
  }

  try {
    originalFetch = globalThis.fetch;
    globalThis.fetch = createPatchedFetch();
    isPatched = true;
    return true;
  } catch (error) {
    logger.error("Failed to patch HTTP client", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export function unpatchHttpClient(): boolean {
  const logger = getLogger();
  if (!isPatched) return true;

  if (!originalFetch) {
    logger.error("Original fetch function not stored");
    return false;
  }

  try {
    globalThis.fetch = originalFetch;
    isPatched = false;
    return true;
  } catch (error) {
    logger.error("Failed to unpatch HTTP client", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export function isHttpClientPatched(): boolean {
  return isPatched;
}

export function resetHttpClientManager(): void {
  if (isPatched && originalFetch) {
    globalThis.fetch = originalFetch;
  }
  isPatched = false;
  originalFetch = null;
  litellmConfig = null;
  resetStreamUsageWarning();
}
