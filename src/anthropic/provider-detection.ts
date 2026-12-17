import { getLogger } from "../_core/config/manager.js";
import { PROVIDER_LABELS } from "../_core/constants.js";
import { sanitizeCredentials } from "../_core/prompt/extraction.js";
import { MODEL_HOSTS, type ModelHost } from "../_core/metering/provider-call-fields.js";

export type AnthropicProvider =
  | typeof PROVIDER_LABELS.ANTHROPIC
  | typeof PROVIDER_LABELS.FOUNDRY
  | typeof PROVIDER_LABELS.AWS
  | typeof PROVIDER_LABELS.GOOGLE;

export interface AnthropicRoute {
  provider: AnthropicProvider;
  modelHost?: ModelHost;
}

export const DIRECT_ANTHROPIC_PROVIDER: AnthropicProvider = PROVIDER_LABELS.ANTHROPIC;

const DIRECT_ANTHROPIC_ROUTE: AnthropicRoute = { provider: DIRECT_ANTHROPIC_PROVIDER };
const FOUNDRY_ROUTE: AnthropicRoute = {
  provider: PROVIDER_LABELS.FOUNDRY,
  modelHost: MODEL_HOSTS.FOUNDRY,
};
const BEDROCK_ROUTE: AnthropicRoute = {
  provider: PROVIDER_LABELS.AWS,
  modelHost: MODEL_HOSTS.BEDROCK,
};
const VERTEX_ROUTE: AnthropicRoute = {
  provider: PROVIDER_LABELS.GOOGLE,
  modelHost: MODEL_HOSTS.VERTEX,
};
const GOOGLE_CLOUD_ROUTE: AnthropicRoute = { provider: PROVIDER_LABELS.GOOGLE };

const FOUNDRY_HOST = "services.ai.azure.com";
const BEDROCK_HOST = /^bedrock-(runtime(-fips)?|mantle)\.[a-z0-9-]+\.(amazonaws\.com|api\.aws)$/;
const VERTEX_HOST = /^(([a-z0-9-]+-)?aiplatform|aiplatform\.[a-z0-9-]+\.rep)\.googleapis\.com$/;
const GOOGLE_CLOUD_HOST = "claude.googleapis.com";

function isFoundryHost(hostname: string): boolean {
  return hostname === FOUNDRY_HOST || hostname.endsWith(`.${FOUNDRY_HOST}`);
}

function routeForHost(hostname: string): AnthropicRoute {
  if (isFoundryHost(hostname)) return FOUNDRY_ROUTE;
  if (BEDROCK_HOST.test(hostname)) return BEDROCK_ROUTE;
  if (VERTEX_HOST.test(hostname)) return VERTEX_ROUTE;
  if (hostname === GOOGLE_CLOUD_HOST) return GOOGLE_CLOUD_ROUTE;
  return DIRECT_ANTHROPIC_ROUTE;
}

export function detectAnthropicRoute(baseUrl?: string): AnthropicRoute {
  if (!baseUrl) return DIRECT_ANTHROPIC_ROUTE;

  try {
    return routeForHost(new URL(baseUrl).hostname.toLowerCase());
  } catch {
    getLogger().debug(
      `Anthropic base URL could not be parsed, metering as ${DIRECT_ANTHROPIC_PROVIDER}: ${sanitizeCredentials(baseUrl)}`,
    );
    return DIRECT_ANTHROPIC_ROUTE;
  }
}
