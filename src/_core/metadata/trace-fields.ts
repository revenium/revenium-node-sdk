import { getLogger } from "../config/manager.js";
import { ENV_VARS } from "../constants.js";
import { getErrorMessage } from "../resilience/error-handler.js";

const TICKET_ID_MAX_LENGTH = 256;
const REGION_ENV_KEYS = [
  "REVENIUM_REGION",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AZURE_REGION",
  "GCP_REGION",
  "GOOGLE_CLOUD_REGION",
] as const;
const INSTANCE_METADATA_URL = "http://169.254.169.254/latest";
const INSTANCE_REGION_URL = `${INSTANCE_METADATA_URL}/meta-data/placement/region`;
const INSTANCE_TOKEN_URL = `${INSTANCE_METADATA_URL}/api/token`;
const INSTANCE_TOKEN_TTL_SECONDS = "60";
const HTTP_UNAUTHORIZED = 401;
const REGION_PATTERN = /^[a-z0-9-]{1,63}$/i;

let cachedRegion: string | null = null;
let regionCached = false;

export function resetRegionCache(): void {
  cachedRegion = null;
  regionCached = false;
}

export function getEnvironment(): string | null {
  const logger = getLogger();
  const env =
    process.env.REVENIUM_ENVIRONMENT || process.env.NODE_ENV || process.env.DEPLOYMENT_ENV || null;

  if (env && env.length > 255) {
    logger.warn("environment exceeds max length of 255 characters. Truncating.");
    return env.substring(0, 255).trim();
  }

  return env ? env.trim() : null;
}

async function fetchInstanceRegionWithToken(signal: AbortSignal): Promise<Response> {
  const tokenResponse = await fetch(INSTANCE_TOKEN_URL, {
    method: "PUT",
    headers: { "X-aws-ec2-metadata-token-ttl-seconds": INSTANCE_TOKEN_TTL_SECONDS },
    signal,
  });
  if (!tokenResponse.ok) return tokenResponse;

  const token = (await tokenResponse.text()).trim();
  return fetch(INSTANCE_REGION_URL, { headers: { "X-aws-ec2-metadata-token": token }, signal });
}

async function readInstanceRegion(signal: AbortSignal): Promise<string | null> {
  const tokenlessResponse = await fetch(INSTANCE_REGION_URL, { signal });
  const response =
    tokenlessResponse.status === HTTP_UNAUTHORIZED
      ? await fetchInstanceRegionWithToken(signal)
      : tokenlessResponse;
  if (!response.ok) return null;

  const region = (await response.text()).trim();
  return REGION_PATTERN.test(region) ? region : null;
}

export async function getRegion(): Promise<string | null> {
  if (regionCached) {
    return cachedRegion;
  }

  const envRegion = REGION_ENV_KEYS.map((key) => process.env[key]?.trim()).find(Boolean);

  if (envRegion) {
    cachedRegion = envRegion;
    regionCached = true;
    return cachedRegion;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 1000);
  try {
    cachedRegion = await readInstanceRegion(controller.signal);
  } catch (error) {
    getLogger().debug("Region lookup from the instance metadata service failed", {
      error: getErrorMessage(error),
    });
    cachedRegion = null;
  } finally {
    clearTimeout(timeoutId);
    controller.abort();
  }
  regionCached = true;
  return cachedRegion;
}

export function getCredentialAlias(): string | null {
  return process.env.REVENIUM_CREDENTIAL_ALIAS || null;
}

export function getTraceType(): string | null {
  const logger = getLogger();
  const traceType = process.env.REVENIUM_TRACE_TYPE;

  if (!traceType) return null;

  if (!/^[a-zA-Z0-9_-]+$/.test(traceType)) {
    logger.warn(
      `Invalid trace_type format: ${traceType}. Must be alphanumeric with hyphens/underscores only.`,
    );
    return null;
  }

  if (traceType.length > 128) {
    logger.warn("trace_type exceeds max length of 128 characters. Truncating.");
    return traceType.substring(0, 128);
  }

  return traceType;
}

export function getTraceName(): string | null {
  const logger = getLogger();
  const traceName = process.env.REVENIUM_TRACE_NAME;

  if (!traceName) return null;

  if (traceName.length > 256) {
    logger.warn("trace_name exceeds max length of 256 characters. Truncating.");
    return traceName.substring(0, 256);
  }

  return traceName;
}

export function normalizeTicketId(ticketId?: string): string | undefined {
  if (!ticketId) return undefined;

  if (ticketId.length > TICKET_ID_MAX_LENGTH) {
    getLogger().warn(
      `ticket_id exceeds max length of ${TICKET_ID_MAX_LENGTH} characters. Truncating.`,
      {
        length: ticketId.length,
        maxLength: TICKET_ID_MAX_LENGTH,
      },
    );
    return ticketId.substring(0, TICKET_ID_MAX_LENGTH);
  }

  return ticketId;
}

export function getTicketId(): string | null {
  return normalizeTicketId(process.env[ENV_VARS.TICKET_ID]) ?? null;
}

export function detectOperationSubtype(requestBody?: any): string | null {
  if (requestBody && (requestBody.tools || requestBody.functions)) {
    return "function_call";
  }
  return null;
}

export function getParentTransactionId(): string | null {
  return process.env.REVENIUM_PARENT_TRANSACTION_ID || null;
}

export function getTransactionName(): string | null {
  return process.env.REVENIUM_TRANSACTION_NAME || null;
}

export function getRetryNumber(): number {
  const retryNum = process.env.REVENIUM_RETRY_NUMBER;
  if (retryNum) {
    const parsed = parseInt(retryNum, 10);
    return isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}
