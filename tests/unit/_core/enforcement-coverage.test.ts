import * as packageRoot from "../../../src";
import { getConfig, resetConfig, setConfig, setLogger } from "../../../src/_core/config/manager";
import { CIRCUIT_BREAKER_CONFIG, DEFAULT_CONFIG, ENV_VARS } from "../../../src/_core/constants";
import { getEnforcementCoverage } from "../../../src/_core/enforcement/coverage";
import { ruleScopeOf } from "../../../src/_core/enforcement/engine";
import {
  CircuitState,
  getEnforcementCircuitBreaker,
  resetEnforcementCircuitBreakers,
} from "../../../src/_core/resilience/circuit-breaker";
import { ConfigurationError, ReveniumApiError } from "../../../src/_core/resilience/error-handler";
import type { CoveragePeriodEndAction, CoverageStackRow, CoverageStackSection } from "../../../src";
import {
  captureFailure,
  createHeaderCheckingFetch,
  createHungFetch,
  createMockFetch,
  createRecordingLogger,
  createReveniumConfig,
  keyWithInside,
  leakedKeyParts,
} from "../../helpers/fixtures";

const TEAM_ID = "Ol3wbl";
const API_KEY = "hak_test";
const READ_API_KEY = "rev_read";
const RULES_URL = `https://api.revenium.ai/profitstream/v2/api/ai/enforcement-rules/${TEAM_ID}`;
const COVERAGE_URL = `${RULES_URL}/coverage`;

const COVERAGE_BODY = {
  subject: { query: "alice+ops@example.com", notes: [] },
  verdict: {
    state: "BLOCKED",
    blockingRules: [],
    asOf: "2026-12-15T10:00:00Z",
    nothingCanBlockReasons: [],
    unreadRuleCount: 0,
    nearest: null,
  },
  stack: [{ ruleId: "mN3xpQz", clearOptions: [{ option: "RAISE_LIMIT", allowed: false }] }],
  whoCanHelp: { departmentAdmins: [], accountAdministrators: [{ name: "Dana" }] },
};

const FORBIDDEN_BODY = { status: 403, error: "Forbidden" };

type IsPlainString<T> =
  (<V>() => V extends T ? 1 : 2) extends <V>() => V extends string ? 1 : 2 ? true : false;

const STACK_SECTIONS = {
  BLOCKING_NOW: true,
  ENFORCED_UNDER_LIMIT: true,
  WARN_ONLY: true,
  SHADOW: true,
  ALERTS: true,
  SWITCHED_OFF: true,
} satisfies Record<CoverageStackSection, true>;

const PERIOD_END_ACTIONS = {
  RESTORE_LIMIT: true,
  RETURN_TO_SHARED_LIMIT: true,
} satisfies Record<CoveragePeriodEndAction, true>;

const SHADOW_ROW: CoverageStackRow = {
  ruleId: "mN3xpQz",
  kind: "CAP",
  name: "Ops monthly cap",
  section: "SHADOW",
  status: "WOULD_BLOCK",
  locked: false,
  whyApplies: { reason: "IN_DEPARTMENT", departmentId: 173, departmentName: "Ops" },
  enforcedBy: "SDK",
  measures: "PER_DEPARTMENT",
  metricType: "TOTAL_COST",
  limit: 500,
  warnLimit: 400,
  periodType: "MONTHLY",
  windowStart: "2026-12-01T00:00:00Z",
  windowEnd: "2026-12-31T23:59:59.999999999Z",
  action: "BLOCK",
  denyMessage: null,
  hardLimitUntil: "2027-01-01T00:00:00Z",
  hardLimitAfter: 250,
  periodEndAction: "RESTORE_LIMIT",
  periodEndsAt: "2027-01-01T00:00:00Z",
};

describe("getEnforcementCoverage", () => {
  let fetchMock: jest.Mock;

  function respondWith(response: Parameters<typeof createMockFetch>[0]): void {
    fetchMock = createMockFetch(response);
    global.fetch = fetchMock as unknown as typeof fetch;
  }

  function requestedSearch(): string {
    return new URL(fetchMock.mock.calls[0][0]).search;
  }

  beforeEach(() => {
    resetEnforcementCircuitBreakers();
    setConfig(createReveniumConfig({ reveniumApiKey: API_KEY, reveniumTeamId: TEAM_ID }));
    respondWith({ jsonBody: COVERAGE_BODY });
  });

  afterEach(() => {
    jest.useRealTimers();
    resetConfig();
    resetEnforcementCircuitBreakers();
    jest.restoreAllMocks();
  });

  it("asks for a person's coverage with the encoded subscriber and returns the whole body", async () => {
    const coverage = await getEnforcementCoverage({ subscriber: "alice+ops@example.com" });

    expect(fetchMock).toHaveBeenCalledWith(
      `${COVERAGE_URL}?subscriber=alice%2Bops%40example.com`,
      expect.objectContaining({
        method: "GET",
        headers: { Accept: "application/json", "x-api-key": API_KEY },
      }),
    );
    expect(coverage).toEqual(COVERAGE_BODY);
  });

  it("returns a Shadow stack row with its period-end fields unchanged", async () => {
    respondWith({ jsonBody: { ...COVERAGE_BODY, stack: [SHADOW_ROW] } });

    const coverage = await getEnforcementCoverage({ subscriber: "alice@example.com" });

    expect(coverage.stack[0]).toEqual(SHADOW_ROW);
  });

  it("returns every current section and period-end action and still accepts values added later", async () => {
    const currentRows = Object.keys(STACK_SECTIONS).flatMap((section) =>
      Object.keys(PERIOD_END_ACTIONS).map((periodEndAction) => ({
        ...SHADOW_ROW,
        section,
        periodEndAction,
      })),
    );
    const laterRow: CoverageStackRow = {
      ...SHADOW_ROW,
      section: "SECTION_ADDED_LATER",
      periodEndAction: "ACTION_ADDED_LATER",
    };
    const stack: CoverageStackRow[] = [...currentRows, laterRow];
    respondWith({ jsonBody: { ...COVERAGE_BODY, stack } });

    const coverage = await getEnforcementCoverage({ subscriber: "alice@example.com" });

    expect(coverage.stack).toEqual(stack);
  });

  it("keeps the known sections and period-end actions distinct from a plain string so editors still suggest them", () => {
    const sectionIsPlainString: IsPlainString<CoverageStackRow["section"]> = false;
    const periodEndActionIsPlainString: IsPlainString<
      Exclude<CoverageStackRow["periodEndAction"], null | undefined>
    > = false;

    expect([sectionIsPlainString, periodEndActionIsPlainString]).toEqual([false, false]);
  });

  it("sends the API key passed in options instead of the configured one", async () => {
    await getEnforcementCoverage({ subscriber: "alice@example.com" }, { apiKey: READ_API_KEY });

    expect(fetchMock.mock.calls[0][1].headers).toEqual({
      Accept: "application/json",
      "x-api-key": READ_API_KEY,
    });
  });

  it("asks for a department's coverage with the rule and the blocked-now page", async () => {
    await getEnforcementCoverage({ departmentId: 173, rule: "mN3xpQz", blockedNowOffset: 25 });

    expect(requestedSearch()).toBe("?departmentId=173&rule=mN3xpQz&blockedNowOffset=25");
  });

  it("asks for a person's coverage with the rule a block named", async () => {
    await getEnforcementCoverage({ subscriber: "alice@example.com", rule: "mN3xpQz" });

    expect(requestedSearch()).toBe("?subscriber=alice%40example.com&rule=mN3xpQz");
  });

  it("asks for a department alone", async () => {
    await getEnforcementCoverage({ departmentId: 173 });

    expect(fetchMock.mock.calls[0][0]).toBe(`${COVERAGE_URL}?departmentId=173`);
  });

  it("keeps a blocked-now offset of zero", async () => {
    await getEnforcementCoverage({ departmentId: 173, blockedNowOffset: 0 });

    expect(requestedSearch()).toBe("?departmentId=173&blockedNowOffset=0");
  });

  it("reads coverage from the enforcement base URL when one is configured", async () => {
    setConfig(
      createReveniumConfig({
        reveniumApiKey: API_KEY,
        reveniumTeamId: TEAM_ID,
        reveniumEnforcementBaseUrl: "https://api.dev.hcapp.io/profitstream",
      }),
    );

    await getEnforcementCoverage({ subscriber: "alice@example.com" });

    expect(fetchMock.mock.calls[0][0]).toMatch(
      /^https:\/\/api\.dev\.hcapp\.io\/profitstream\/v2\/api\/ai\/enforcement-rules\//,
    );
  });

  it("rejects a 403 naming the key scope first, with the body and without the subscriber in its context", async () => {
    respondWith({ ok: false, status: 403, statusText: "Forbidden", jsonBody: FORBIDDEN_BODY });

    const rejection = getEnforcementCoverage({ subscriber: "alice@example.com" });

    await expect(rejection).rejects.toBeInstanceOf(ReveniumApiError);
    await expect(rejection).rejects.toMatchObject({
      statusCode: 403,
      responseBody: JSON.stringify(FORBIDDEN_BODY),
      context: { url: RULES_URL },
      message: expect.stringMatching(/metering-only key is refused.*options\.apiKey.*Check limits/),
    });
  });

  it("rejects any other failure with the status alone", async () => {
    respondWith({ ok: false, status: 500, statusText: "Internal Server Error" });

    await expect(getEnforcementCoverage({ subscriber: "alice@example.com" })).rejects.toMatchObject(
      {
        statusCode: 500,
        message: "Enforcement coverage request failed: 500 Internal Server Error",
      },
    );
  });

  it("propagates a network failure as the fetch error", async () => {
    const networkFailure = new TypeError("fetch failed");
    fetchMock.mockRejectedValue(networkFailure);

    await expect(getEnforcementCoverage({ subscriber: "alice@example.com" })).rejects.toBe(
      networkFailure,
    );
  });

  it("aborts a read Revenium never answers at the API timeout and rejects with the fetch abort error", async () => {
    jest.useFakeTimers();
    fetchMock = createHungFetch();
    global.fetch = fetchMock as unknown as typeof fetch;

    const outcome = expect(
      getEnforcementCoverage({ subscriber: "alice@example.com" }),
    ).rejects.toMatchObject({ name: "AbortError" });
    await jest.advanceTimersByTimeAsync(DEFAULT_CONFIG.API_TIMEOUT);

    await outcome;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a 2xx body that is not JSON with the parse error", async () => {
    const parseError = new SyntaxError("Unexpected token '<'");
    respondWith({ json: () => Promise.reject(parseError) });

    await expect(getEnforcementCoverage({ subscriber: "alice@example.com" })).rejects.toBe(
      parseError,
    );
  });

  it("is exported from the package root with the error it rejects with", () => {
    expect(packageRoot.getEnforcementCoverage).toBe(getEnforcementCoverage);
    expect(packageRoot.ReveniumApiError).toBe(ReveniumApiError);
  });

  it("keeps the enforcement circuit breaker closed after repeated coverage failures", async () => {
    respondWith({ ok: false, status: 500 });

    for (let attempt = 0; attempt <= CIRCUIT_BREAKER_CONFIG.FAILURE_THRESHOLD; attempt++) {
      await expect(
        getEnforcementCoverage({ subscriber: "alice@example.com" }),
      ).rejects.toMatchObject({ statusCode: 500 });
    }

    expect(fetchMock).toHaveBeenCalledTimes(CIRCUIT_BREAKER_CONFIG.FAILURE_THRESHOLD + 1);
    expect(getEnforcementCircuitBreaker(ruleScopeOf(getConfig())!.key).getState()).toBe(
      CircuitState.CLOSED,
    );
  });

  it("rejects with a ConfigurationError naming the team id and calls nothing when none is configured", async () => {
    setConfig(createReveniumConfig({ reveniumApiKey: API_KEY }));

    const rejection = getEnforcementCoverage({ subscriber: "alice@example.com" });

    await expect(rejection).rejects.toBeInstanceOf(ConfigurationError);
    await expect(rejection).rejects.toThrow(ENV_VARS.TEAM_ID);
    await expect(rejection).rejects.toThrow("teamId on fal.ai");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects with a ConfigurationError naming initializeConfig and calls nothing before the SDK is configured", async () => {
    resetConfig();

    const rejection = getEnforcementCoverage({ subscriber: "alice@example.com" });

    await expect(rejection).rejects.toBeInstanceOf(ConfigurationError);
    await expect(rejection).rejects.toThrow("initializeConfig()");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("getEnforcementCoverage with a malformed key", () => {
  afterEach(() => {
    resetConfig();
  });

  it("refuses a malformed options.apiKey and returns no part of it", async () => {
    const { logger, entries } = createRecordingLogger();
    setConfig(createReveniumConfig({ reveniumTeamId: TEAM_ID }));
    setLogger(logger);
    const fetchMock = createHeaderCheckingFetch();
    global.fetch = fetchMock;

    const error = await captureFailure(() =>
      getEnforcementCoverage({ subscriber: "alice@example.com" }, { apiKey: keyWithInside("\n") }),
    );

    expect(error?.name).toBe("ConfigurationError");
    expect(leakedKeyParts(error, entries)).toEqual([]);
    expect(fetchMock.mock.calls.length).toBe(0);
  });
});
