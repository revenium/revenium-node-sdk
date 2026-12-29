import { getConfig } from "../config/manager.js";
import { requireSendableApiKey } from "../config/validator.js";
import { API_ENDPOINTS, DEFAULT_CONFIG, HTTP_FORBIDDEN } from "../constants.js";
import { ConfigurationError, ReveniumApiError } from "../resilience/error-handler.js";
import type {
  EnforcementCoverage,
  EnforcementCoverageOptions,
  EnforcementCoverageQuery,
} from "../types/enforcement-coverage.js";
import {
  buildEnforcementRulesUrl,
  enforcementRequestHeaders,
  MISSING_TEAM_ID_HINT,
  resolveEnforcementBaseUrl,
} from "./engine.js";

type KeysOfUnion<T> = T extends unknown ? keyof T : never;
type CoverageParam = KeysOfUnion<EnforcementCoverageQuery>;

const COVERAGE_PARAMS = {
  subscriber: true,
  departmentId: true,
  rule: true,
  blockedNowOffset: true,
} satisfies Record<CoverageParam, true>;

function buildCoverageSearch(query: EnforcementCoverageQuery): string {
  const fields: Partial<Record<CoverageParam, string | number>> = query;
  const params = new URLSearchParams();
  for (const name of Object.keys(COVERAGE_PARAMS) as CoverageParam[]) {
    const value = fields[name];
    if (value !== undefined) params.append(name, String(value));
  }
  return params.toString();
}

function describeFailure(response: Response): string {
  const failure = `Enforcement coverage request failed: ${response.status} ${response.statusText}`;
  return response.status === HTTP_FORBIDDEN
    ? `${failure}. The API key needs read access to cost controls, and a metering-only key is refused: pass a read key as options.apiKey. A 403 also comes back when Check limits is not enabled for the team or the key cannot read this person or department.`
    : failure;
}

export async function getEnforcementCoverage(
  query: EnforcementCoverageQuery,
  options: EnforcementCoverageOptions = {},
): Promise<EnforcementCoverage> {
  const config = getConfig();
  if (!config) {
    throw new ConfigurationError(
      "Revenium is not configured, so enforcement coverage cannot be read. Call initializeConfig() or initialize a provider before reading it.",
    );
  }
  if (!config.reveniumTeamId) {
    throw new ConfigurationError(
      `No team id configured, so enforcement coverage cannot be read. ${MISSING_TEAM_ID_HINT}`,
    );
  }

  const apiKey = requireSendableApiKey(options.apiKey ?? config.reveniumApiKey);

  const rulesUrl = buildEnforcementRulesUrl(
    resolveEnforcementBaseUrl(config),
    config.reveniumTeamId,
  );
  const url = `${rulesUrl}${API_ENDPOINTS.ENFORCEMENT_COVERAGE_SUFFIX}?${buildCoverageSearch(query)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DEFAULT_CONFIG.API_TIMEOUT);

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: enforcementRequestHeaders(apiKey),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new ReveniumApiError(
        describeFailure(response),
        response.status,
        await response.text(),
        { url: rulesUrl },
      );
    }

    return (await response.json()) as EnforcementCoverage;
  } finally {
    clearTimeout(timeout);
  }
}
