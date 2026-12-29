import { randomUUID } from "crypto";
import { ToolEventPayload } from "../types/tool-metering.js";
import { getLogger } from "../config/manager.js";
import { resolveConfig } from "../config/call-config.js";
import { loadConfigFromEnv } from "../config/loader.js";
import { sendableApiKeyOrWarn } from "../metering/metering-context.js";
import { buildReveniumUrl } from "../metering/url-builder.js";
import {
  DEFAULT_REVENIUM_BASE_URL,
  API_ENDPOINTS,
  DEFAULT_CONFIG,
  ENV_VARS,
} from "../constants.js";
import { executeWithMeteringCircuitBreaker } from "../resilience/circuit-breaker.js";
import { withRetry, HttpError, parseRetryAfter } from "../resilience/retry.js";
import { withMeteringTimeout } from "../resilience/request-timeout.js";
import { getMeteringBuffer, shouldBufferError } from "../metering/buffer.js";

export async function sendToolEvent(payload: ToolEventPayload): Promise<void> {
  const config = resolveConfig() ?? loadConfigFromEnv();
  const logger = getLogger();

  if (!config) {
    logger.warn(
      `Revenium API key is not configured, skipping tool event tracking: set ${ENV_VARS.REVENIUM_API_KEY} or call Initialize() with reveniumApiKey`,
    );
    return;
  }

  const apiKey = sendableApiKeyOrWarn(config.reveniumApiKey);
  if (apiKey === null) return;

  const url = buildReveniumUrl(
    config.reveniumBaseUrl || DEFAULT_REVENIUM_BASE_URL,
    API_ENDPOINTS.TOOL_EVENTS,
  );

  const { idempotencyKey, ...body } = payload;
  const resolvedIdempotencyKey = idempotencyKey ?? randomUUID();

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "x-api-key": apiKey,
    "Idempotency-Key": resolvedIdempotencyKey,
  };
  const serializedBody = JSON.stringify(body);

  logger.debug("Sending tool event to Revenium", {
    url,
    toolId: payload.toolId,
    transactionId: payload.transactionId,
  });

  const postOnce = (): Promise<void> =>
    withMeteringTimeout(async (signal) => {
      const response = await fetch(url, { method: "POST", headers, body: serializedBody, signal });

      if (!response.ok) {
        const responseText = await response.text();
        logger.error("Tool event API error", {
          status: response.status,
          body: responseText,
        });
        throw new HttpError(
          `Revenium tool event API error: ${response.status} ${response.statusText}`,
          response.status,
          parseRetryAfter(response.headers.get("Retry-After")),
        );
      }
    });

  try {
    await executeWithMeteringCircuitBreaker((isProbe) =>
      withRetry(postOnce, isProbe ? 0 : DEFAULT_CONFIG.MAX_RETRIES),
    );
    logger.debug("Tool event sent successfully", {
      transactionId: payload.transactionId,
      toolId: payload.toolId,
    });
  } catch (error) {
    if (shouldBufferError(error)) {
      getMeteringBuffer().push({ url, headers, body: serializedBody, createdAt: Date.now() });
    }
    throw error;
  }
}
