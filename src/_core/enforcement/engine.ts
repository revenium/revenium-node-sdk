import { stripReveniumServicePrefix } from "../base-url.js";
import { resolveConfig } from "../config/call-config.js";
import { getConfig, getLogger } from "../config/manager.js";
import { isMalformedApiKey } from "../config/validator.js";
import { sendableApiKeyOrWarn } from "../metering/metering-context.js";
import {
  DEFAULT_REVENIUM_BASE_URL,
  DEFAULT_CONFIG,
  ENFORCEMENT_CONFIG,
  API_ENDPOINTS,
  ENV_VARS,
  HTTP_TOO_MANY_REQUESTS,
  RETRY_CONFIG,
} from "../constants.js";
import {
  executeWithEnforcementCircuitBreaker,
  forgetEnforcementCircuitBreaker,
  resetEnforcementCircuitBreakers,
} from "../resilience/circuit-breaker.js";
import {
  EnforcementRequestRejectedError,
  getErrorMessage,
  RequestProcessingError,
} from "../resilience/error-handler.js";
import { isRequestRejection, parseRetryAfter } from "../resilience/retry.js";
import type { ReveniumConfig } from "../types/index.js";
import {
  CachedEnforcementSnapshot,
  EnforcementGroupEntry,
  EnforcementRule,
  EnforcementSnapshot,
  emptyEnforcementSnapshot,
  getSnapshot,
  setRules,
  clearCache,
  forgetRules,
  getRules,
  getRulesAgeMs,
  isFreshRuleAge,
} from "./cache.js";
import { unevaluableFilters, type EnforcementFilter } from "./filters.js";
import { normalizeIdentityKey } from "./identity.js";
import { clearMeteringBlocks, liftBlocksNotReportedBy } from "./metering-blocks.js";
import { resolvePollIntervalMs } from "./poll-interval.js";

interface RuleScope {
  key: string;
  rulesUrl: string;
  reveniumApiKey: string;
}

interface ScopePoller {
  scope: RuleScope;
  timer: ReturnType<typeof setTimeout> | undefined;
  backoffDelayMs: number | null;
  initialLoad: Promise<void>;
  latestLoad: Promise<void>;
  lastUsedAt: number;
  reportedUnevaluableFilters: ReadonlySet<string>;
  reportedUnreadableRules: ReadonlySet<string>;
}

interface UnreadableRule {
  ruleId?: number | string;
  name?: string;
  action?: string;
  periodType?: string;
}

interface ParsedEnforcementRules extends EnforcementSnapshot {
  unreadableRules: UnreadableRule[];
}

const pollers = new Map<string, ScopePoller>();
let polling = false;
let warnedMissingTeamId = false;
let pollIntervalMs: number = ENFORCEMENT_CONFIG.DEFAULT_POLL_INTERVAL;

const MAX_RULE_AGE_SECONDS = ENFORCEMENT_CONFIG.MAX_RULE_AGE / 1000;
const IDLE_SCOPE_RETIREMENT_MS = ENFORCEMENT_CONFIG.MAX_RULE_AGE;

export const MISSING_TEAM_ID_HINT = `Set ${ENV_VARS.TEAM_ID} or pass reveniumTeamId (teamId on fal.ai) in config. ${ENV_VARS.TEAM_ID} is not read when reveniumApiKey differs from ${ENV_VARS.REVENIUM_API_KEY}.`;

export function buildEnforcementRulesUrl(baseUrl: string, reveniumTeamId: string): string {
  const host = stripReveniumServicePrefix(baseUrl);
  return `${host}${API_ENDPOINTS.ENFORCEMENT_RULES}/${encodeURIComponent(reveniumTeamId)}`;
}

export function resolveEnforcementBaseUrl(config: ReveniumConfig): string {
  return config.reveniumEnforcementBaseUrl || config.reveniumBaseUrl || DEFAULT_REVENIUM_BASE_URL;
}

export function ruleScopeOf(config: ReveniumConfig | null): RuleScope | null {
  if (!config?.reveniumTeamId || isMalformedApiKey(config.reveniumApiKey)) return null;

  const rulesUrl = buildEnforcementRulesUrl(
    resolveEnforcementBaseUrl(config),
    config.reveniumTeamId,
  );
  return {
    key: JSON.stringify([rulesUrl, config.reveniumApiKey]),
    rulesUrl,
    reveniumApiKey: config.reveniumApiKey,
  };
}

export function enforcementRequestHeaders(apiKey: string): Record<string, string> {
  return {
    Accept: "application/json",
    "x-api-key": apiKey.trim(),
  };
}

const ACTIONS: ReadonlySet<string> = new Set(["BLOCK", "THROTTLE", "WARN_ONLY"]);
const PERIODS: ReadonlySet<string> = new Set(["DAILY", "WEEKLY", "MONTHLY", "QUARTERLY"]);

function toNumber(v: unknown): number | null {
  // Jackson BigDecimal serialization can flip between number and string
  // (`WRITE_BIGDECIMAL_AS_PLAIN`). Accept both.
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function parseGroupBreakdown(value: unknown): EnforcementGroupEntry[] | undefined {
  if (!Array.isArray(value)) return undefined;

  const entries: EnforcementGroupEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const s = item as Record<string, unknown>;
    const currentValue = toNumber(s.currentValue);

    if (
      typeof s.groupValue !== "string" ||
      currentValue === null ||
      typeof s.breached !== "boolean"
    )
      continue;

    entries.push({
      groupValue: s.groupValue,
      displayName: typeof s.displayName === "string" ? s.displayName : undefined,
      currentValue,
      breached: s.breached,
    });
  }
  return entries;
}

function isReadableFilterValue(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

// An IN list the SDK cannot read whole has to stay unevaluable: dropping its bad
// entries would leave an empty list, which constrains nothing and would make a
// breached cap refuse every call.
function parseFilterValues(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  return value.every((entry) => typeof entry === "string") ? (value as string[]) : null;
}

function parseFilters(value: unknown): EnforcementFilter[] {
  if (!Array.isArray(value)) return [];

  return value.map((item) => {
    const s = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const values = parseFilterValues(s.values);
    const unevaluable = !isReadableFilterValue(s.value) || values === null;
    return {
      dimension: typeof s.dimension === "string" ? s.dimension : "",
      operator: typeof s.operator === "string" ? s.operator : "",
      value: typeof s.value === "string" ? s.value : undefined,
      values: values ?? [],
      ...(unevaluable && { unevaluable: true }),
    };
  });
}

function unevaluableFilterKey(
  ruleId: number,
  filters: readonly { dimension: string; operator: string }[],
): string {
  return JSON.stringify([ruleId, filters]);
}

// The poller runs every 30s, so a rule keeps its warning to the poll that first
// saw it and is reported again only once its unevaluable rows change.
function reportUnevaluableFilters(
  rules: readonly EnforcementRule[],
  previouslyReported: ReadonlySet<string>,
): ReadonlySet<string> {
  const reported = new Set<string>();
  for (const rule of rules) {
    const resolvedByDepartmentBlocks =
      rule.departmentId !== undefined && rule.groupBy === undefined;
    const unevaluable = unevaluableFilters(rule.filters, resolvedByDepartmentBlocks);
    if (unevaluable.length === 0) continue;

    const filters = unevaluable.map(({ dimension, operator }) => ({ dimension, operator }));
    const key = unevaluableFilterKey(rule.ruleId, filters);
    reported.add(key);
    if (previouslyReported.has(key)) continue;

    getLogger().warn(
      "Cost control carries filters this SDK cannot evaluate; it blocks nobody client-side and stays enforced server-side",
      { ruleId: rule.ruleId, filters },
    );
  }
  return reported;
}

function reportUnreadableRules(
  rules: readonly UnreadableRule[],
  previouslyReported: ReadonlySet<string>,
): ReadonlySet<string> {
  const reported = new Set<string>();
  for (const rule of rules) {
    const key = JSON.stringify([rule.ruleId ?? rule.name, rule.action, rule.periodType]);
    const alreadyReported = previouslyReported.has(key) || reported.has(key);
    reported.add(key);
    if (alreadyReported) continue;

    getLogger().warn(
      "Cost control skipped: this SDK version cannot read it, so it is not checked before calls. Check for a newer @revenium/middleware version",
      { ...rule },
    );
  }
  return reported;
}

function describeUnreadableRule(source: Record<string, unknown>): UnreadableRule {
  const { ruleId, name, action, periodType } = source;
  return {
    ruleId: typeof ruleId === "string" || typeof ruleId === "number" ? ruleId : undefined,
    name: typeof name === "string" ? name : undefined,
    action: typeof action === "string" ? action : undefined,
    periodType: typeof periodType === "string" ? periodType : undefined,
  };
}

function parseNormalizedNumberMap(
  source: Record<string, unknown>,
  name: string,
  accepts: (value: number) => boolean,
): Map<string, number> {
  const map = new Map<string, number>();
  const raw = source[name];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return map;

  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = toNumber(value);
    if (parsed === null || !accepts(parsed)) continue;
    map.set(normalizeIdentityKey(key), parsed);
  }
  return map;
}

export function parseEnforcementRulesResponse(data: unknown): ParsedEnforcementRules {
  // Server shape is `{ rules: [...] }`; accept a bare array too for forward compatibility.
  const envelope: Record<string, unknown> =
    !Array.isArray(data) && data && typeof data === "object"
      ? (data as Record<string, unknown>)
      : {};
  const raw: unknown = Array.isArray(data) ? data : envelope.rules;
  if (!Array.isArray(raw)) {
    throw new RequestProcessingError("Enforcement rules response holds no list of rules");
  }

  const parsed: EnforcementRule[] = [];
  const unreadableRules: UnreadableRule[] = [];
  for (const item of raw) {
    const s = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;

    const ruleId = s.ruleId;
    const threshold = toNumber(s.threshold);
    const currentValue = toNumber(s.currentValue);
    const action = s.action;
    const periodType = s.periodType;
    const breached = s.breached;

    if (
      typeof ruleId !== "number" ||
      threshold === null ||
      currentValue === null ||
      typeof action !== "string" ||
      !ACTIONS.has(action) ||
      typeof periodType !== "string" ||
      !PERIODS.has(periodType) ||
      typeof breached !== "boolean"
    ) {
      unreadableRules.push(describeUnreadableRule(s));
      continue;
    }

    const rule: EnforcementRule = {
      ruleId,
      name: typeof s.name === "string" ? s.name : undefined,
      threshold,
      currentValue,
      periodType: periodType as EnforcementRule["periodType"],
      action: action as EnforcementRule["action"],
      breached,
      shadowMode: typeof s.shadowMode === "boolean" ? s.shadowMode : false,
      filters: parseFilters(s.filters),
      groupBy: typeof s.groupBy === "string" ? s.groupBy : undefined,
      departmentId: typeof s.departmentId === "number" ? s.departmentId : undefined,
      groupBreakdown: parseGroupBreakdown(s.groupBreakdown),
    };

    parsed.push(rule);
  }

  return {
    rules: parsed,
    unreadableRules,
    departmentBlocks: parseNormalizedNumberMap(
      envelope,
      "departmentBudgetBlocks",
      Number.isInteger,
    ),
    departmentBlockBalances: parseNormalizedNumberMap(
      envelope,
      "departmentBudgetBlockBalances",
      Number.isFinite,
    ),
  };
}

function warnMissingTeamIdOnce(): void {
  if (warnedMissingTeamId) return;
  warnedMissingTeamId = true;
  getLogger().warn(
    `No team id configured, so cost controls are off and provider calls pass through. ${MISSING_TEAM_ID_HINT}`,
  );
}

function scopeToPoll(config: ReveniumConfig): RuleScope | null {
  const scope = ruleScopeOf(config);
  if (!config.reveniumTeamId) warnMissingTeamIdOnce();
  sendableApiKeyOrWarn(config.reveniumApiKey);
  return scope;
}

function isActive(poller: ScopePoller): boolean {
  return pollers.get(poller.scope.key) === poller;
}

function loadRules(poller: ScopePoller): Promise<void> {
  poller.latestLoad = poller.latestLoad.then(() =>
    fetchRules(poller).catch((error: unknown) => reportFetchFailure(poller.scope.key, error)),
  );
  return poller.latestLoad;
}

function isProcessScope(scope: RuleScope): boolean {
  return ruleScopeOf(getConfig())?.key === scope.key;
}

function isIdle(poller: ScopePoller): boolean {
  return performance.now() - poller.lastUsedAt > IDLE_SCOPE_RETIREMENT_MS;
}

function retire(poller: ScopePoller): void {
  pollers.delete(poller.scope.key);
  forgetRules(poller.scope.key);
  forgetEnforcementCircuitBreaker(poller.scope.key);
}

function continuePolling(poller: ScopePoller): void {
  if (!isActive(poller)) return;

  if (isIdle(poller) && !isProcessScope(poller.scope)) {
    retire(poller);
    return;
  }
  scheduleNextPoll(poller);
}

async function loadThenSchedule(poller: ScopePoller): Promise<void> {
  try {
    await loadRules(poller);
  } finally {
    continuePolling(poller);
  }
}

function registerScope(scope: RuleScope): ScopePoller {
  const poller: ScopePoller = {
    scope,
    timer: undefined,
    backoffDelayMs: null,
    initialLoad: Promise.resolve(),
    latestLoad: Promise.resolve(),
    lastUsedAt: performance.now(),
    reportedUnevaluableFilters: new Set(),
    reportedUnreadableRules: new Set(),
  };
  pollers.set(scope.key, poller);
  poller.initialLoad = loadThenSchedule(poller);
  return poller;
}

function loadScopeOf(config: ReveniumConfig | null): void {
  if (!config) {
    getLogger().debug("No config available, skipping enforcement rules fetch");
    return;
  }

  const scope = scopeToPoll(config);
  if (!scope) return;

  const poller = pollers.get(scope.key);
  if (poller) {
    poller.initialLoad = loadRules(poller);
    return;
  }
  registerScope(scope);
}

export function startEnforcementPolling(): void {
  const logger = getLogger();

  if (polling) {
    loadScopeOf(getConfig());
    logger.debug(
      "Enforcement polling already running; cost controls refetched for the current config",
    );
    return;
  }

  polling = true;
  pollIntervalMs = resolvePollIntervalMs(process.env[ENV_VARS.ENFORCEMENT_POLL_INTERVAL], logger);
  loadScopeOf(getConfig());

  logger.debug("Enforcement polling started", {
    intervalMs: pollIntervalMs,
  });
}

export function stopEnforcementPolling(): void {
  clearMeteringBlocks();
  if (!polling) return;

  polling = false;
  for (const poller of pollers.values()) {
    clearTimeout(poller.timer);
  }
  pollers.clear();
  clearCache();
  resetEnforcementCircuitBreakers();
  warnedMissingTeamId = false;
  getLogger().debug("Enforcement polling stopped");
}

function useScope(scope: RuleScope): ScopePoller {
  const poller = pollers.get(scope.key) ?? registerScope(scope);
  poller.lastUsedAt = performance.now();
  return poller;
}

export function waitForInitialRules(): Promise<void> {
  if (!polling) return Promise.resolve();

  const config = resolveConfig();
  const scope = config && scopeToPoll(config);
  if (!scope) return Promise.resolve();

  return useScope(scope).initialLoad;
}

export function rulesSnapshotForCall(): CachedEnforcementSnapshot {
  const scope = ruleScopeOf(resolveConfig());
  if (scope && polling) useScope(scope);
  return getSnapshot(scope?.key ?? null);
}

function scheduleNextPoll(poller: ScopePoller): void {
  const jitter = pollIntervalMs * ENFORCEMENT_CONFIG.POLL_JITTER_RATIO * (Math.random() * 2 - 1);
  const delay = poller.backoffDelayMs ?? pollIntervalMs + jitter;
  poller.backoffDelayMs = null;

  poller.timer = setTimeout(() => {
    loadThenSchedule(poller).catch((error: unknown) =>
      getLogger().error("Enforcement rules poll failed", { error: getErrorMessage(error) }),
    );
  }, delay);

  // Allow the process to exit even if the timer is running
  if (poller.timer && typeof poller.timer === "object" && "unref" in poller.timer) {
    poller.timer.unref();
  }
}

function applySnapshot(
  poller: ScopePoller,
  snapshot: EnforcementSnapshot,
  fetchStartedAt: number,
): void {
  if (!isActive(poller)) return;

  setRules(poller.scope.key, snapshot);
  liftBlocksNotReportedBy(poller.scope.reveniumApiKey, snapshot, fetchStartedAt);
}

function reportFetchFailure(scopeKey: string, error: unknown): void {
  getLogger().warn(`Enforcement rules fetch failed; ${describeCacheImpact(scopeKey)}.`, {
    error: error instanceof Error ? error.message : String(error),
  });
}

function describeCacheImpact(scopeKey: string): string {
  const ageMs = getRulesAgeMs(scopeKey);
  if (ageMs === null) return "cost controls are not loaded and provider calls pass through";

  const refreshed = `the cost controls refreshed ${Math.ceil(ageMs / 1000)} s ago`;
  if (!isFreshRuleAge(ageMs)) {
    return `${refreshed} are older than ${MAX_RULE_AGE_SECONDS} s and no longer applied, so provider calls pass through`;
  }
  return getRules(scopeKey).length > 0
    ? `${refreshed} remain in use until they are ${MAX_RULE_AGE_SECONDS} s old`
    : `${refreshed} hold no rules, so provider calls pass through`;
}

function reportRejectedRequest(scopeKey: string, error: EnforcementRequestRejectedError): void {
  const context = {
    url: error.url,
    status: error.status,
    statusText: error.statusText,
  };

  if (error.status === HTTP_TOO_MANY_REQUESTS) {
    getLogger().warn(
      `Enforcement rules endpoint is rate limiting the SDK; ${describeCacheImpact(scopeKey)}. Polling backs off until the limit clears.`,
      context,
    );
    return;
  }

  getLogger().warn(
    `Enforcement rules endpoint rejected the request; ${describeCacheImpact(scopeKey)}. Set ${ENV_VARS.ENFORCEMENT_BASE_URL} to the Revenium host serving the enforcement API, and verify the API key and team id of the organization in the url: ${ENV_VARS.REVENIUM_API_KEY} and ${ENV_VARS.TEAM_ID}, or reveniumApiKey and reveniumTeamId (teamId on fal.ai) in config.`,
    context,
  );
}

function applyBackoff(poller: ScopePoller, retryAfterSeconds: number | undefined): void {
  const cappedSeconds = Math.min(
    retryAfterSeconds ?? RETRY_CONFIG.MAX_RETRY_AFTER_SECONDS,
    RETRY_CONFIG.MAX_RETRY_AFTER_SECONDS,
  );
  poller.backoffDelayMs = Math.max(cappedSeconds * 1000, pollIntervalMs);
}

async function fetchRules(poller: ScopePoller): Promise<void> {
  const { scope } = poller;
  const url = scope.rulesUrl;
  const logger = getLogger();

  logger.debug("Fetching enforcement rules", { url });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DEFAULT_CONFIG.API_TIMEOUT);
  poller.backoffDelayMs = null;

  try {
    await executeWithEnforcementCircuitBreaker(scope.key, async () => {
      const fetchStartedAt = performance.now();
      const response = await fetch(url, {
        method: "GET",
        headers: enforcementRequestHeaders(scope.reveniumApiKey),
        signal: controller.signal,
      });

      if (response.status === 204) {
        applySnapshot(poller, emptyEnforcementSnapshot(), fetchStartedAt);
        poller.reportedUnreadableRules = new Set();
        logger.debug("Enforcement rules: no rules configured (204)");
        return;
      }

      if (isRequestRejection(response.status)) {
        throw new EnforcementRequestRejectedError(
          url,
          response.status,
          response.statusText,
          parseRetryAfter(response.headers.get("Retry-After")),
        );
      }

      if (!response.ok) {
        throw new Error(`Enforcement rules API error: ${response.status} ${response.statusText}`);
      }

      const data: unknown = await response.json();
      const snapshot = parseEnforcementRulesResponse(data);
      poller.reportedUnevaluableFilters = reportUnevaluableFilters(
        snapshot.rules,
        poller.reportedUnevaluableFilters,
      );
      poller.reportedUnreadableRules = reportUnreadableRules(
        snapshot.unreadableRules,
        poller.reportedUnreadableRules,
      );
      applySnapshot(poller, snapshot, fetchStartedAt);
      logger.debug("Enforcement rules updated", { ruleCount: snapshot.rules.length });
    });
  } catch (error) {
    if (!(error instanceof EnforcementRequestRejectedError)) throw error;

    if (error.status === HTTP_TOO_MANY_REQUESTS) {
      applyBackoff(poller, error.retryAfterSeconds);
    }
    reportRejectedRequest(scope.key, error);
  } finally {
    clearTimeout(timeout);
  }
}
