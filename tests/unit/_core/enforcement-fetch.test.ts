import {
  getConfig,
  initializeConfig,
  resetConfig,
  setConfig,
  setLogger,
} from "../../../src/_core/config/manager";
import { runWithCallConfig } from "../../../src/_core/config/call-config";
import { CIRCUIT_BREAKER_CONFIG, ENFORCEMENT_CONFIG, ENV_VARS } from "../../../src/_core/constants";
import {
  ruleScopeOf,
  startEnforcementPolling,
  stopEnforcementPolling,
  waitForInitialRules,
} from "../../../src/_core/enforcement/engine";
import { getRules, getSnapshot } from "../../../src/_core/enforcement/cache";
import { enforceCostControls, enforcePreCallRules } from "../../../src/_core/enforcement/evaluator";
import { applyMeteringReply } from "../../../src/_core/enforcement/metering-blocks";
import { CostLimitExceeded } from "../../../src/_core/resilience/error-handler";
import {
  CircuitState,
  getEnforcementCircuitBreaker,
  resetEnforcementCircuitBreakers,
} from "../../../src/_core/resilience/circuit-breaker";
import type { Logger, ReveniumConfig } from "../../../src/_core/types/index";
import { resetMeteringWarnings } from "../../../src/_core/metering/metering-context";
import {
  captureFailure,
  countWarnings,
  keyWithInside,
  leakedKeyParts,
  ONE_NOT_RECORDED_WARNING,
} from "../../helpers/fixtures";

const TEAM_ID = "Ol3wbl";
const rulesUrlOf = (teamId: string) =>
  `https://api.revenium.ai/profitstream/v2/api/ai/enforcement-rules/${teamId}`;
const EXPECTED_URL = rulesUrlOf(TEAM_ID);

function buildRule(ruleId: number) {
  return {
    ruleId,
    name: `rule-${ruleId}`,
    threshold: 0.01,
    currentValue: 1,
    periodType: "DAILY",
    action: "BLOCK",
    breached: true,
    shadowMode: false,
  };
}

function respondWith(status: number, body?: unknown, retryAfter?: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `status ${status}`,
    headers: { get: (name: string) => (name === "Retry-After" ? (retryAfter ?? null) : null) },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(""),
  } as unknown as Response;
}

describe("enforcement rules fetch", () => {
  let warn: jest.Mock;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    process.env[ENV_VARS.REVENIUM_API_KEY] = "hak_test";
    process.env[ENV_VARS.REVENIUM_BASE_URL] = "https://api.revenium.ai";
    process.env[ENV_VARS.TEAM_ID] = TEAM_ID;
    delete process.env[ENV_VARS.ENFORCEMENT_BASE_URL];

    resetConfig();
    resetEnforcementCircuitBreakers();
    initializeConfig();

    warn = jest.fn();
    const logger: Logger = { debug: jest.fn(), info: jest.fn(), warn, error: jest.fn() };
    setLogger(logger);

    jest.spyOn(Math, "random").mockReturnValue(0.5);

    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    stopEnforcementPolling();
    resetConfig();
    resetEnforcementCircuitBreakers();
    jest.useRealTimers();
    jest.restoreAllMocks();
    delete process.env[ENV_VARS.REVENIUM_API_KEY];
    delete process.env[ENV_VARS.REVENIUM_BASE_URL];
    delete process.env[ENV_VARS.TEAM_ID];
    delete process.env[ENV_VARS.ENFORCEMENT_POLL_INTERVAL];
  });

  async function pollOnce(): Promise<void> {
    await jest.advanceTimersByTimeAsync(ENFORCEMENT_CONFIG.DEFAULT_POLL_INTERVAL);
  }

  function configuredScopeKey(): string {
    return ruleScopeOf(getConfig())!.key;
  }

  it("requests the served enforcement address with README-only configuration", async () => {
    fetchMock.mockResolvedValue(respondWith(200, { rules: [buildRule(1), buildRule(2)] }));

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalledWith(
      EXPECTED_URL,
      expect.objectContaining({
        headers: { Accept: "application/json", "x-api-key": "hak_test" },
      }),
    );
    expect(getRules(configuredScopeKey())).toHaveLength(2);
  });

  it("warns that provider calls pass through when no team id is configured", async () => {
    setConfig({ ...getConfig()!, reveniumTeamId: undefined });

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    const [message] = warn.mock.calls[0];
    expect(message).toContain("provider calls pass through");
    expect(message).toContain("reveniumTeamId");
    expect(message).toContain(ENV_VARS.TEAM_ID);
  });

  it("asks for no rules, warns once and lets calls through when the key is malformed", async () => {
    resetMeteringWarnings();
    setConfig({ ...getConfig()!, reveniumApiKey: keyWithInside("\n") });

    startEnforcementPolling();
    const failure = await captureFailure(() => enforceCostControls({ model: "gpt-4" }));
    await pollOnce();

    expect(failure?.name).toBeUndefined();
    expect(fetchMock.mock.calls.length).toBe(0);
    expect(leakedKeyParts(warn.mock.calls)).toEqual([]);
    expect(countWarnings(warn.mock.calls.map((call) => ["warn", ...call]))).toEqual(
      ONE_NOT_RECORDED_WARNING,
    );
  });

  it("asks for the rules under the trimmed key", async () => {
    const workingKey = keyWithInside("");
    setConfig({ ...getConfig()!, reveniumApiKey: `\u00a0${workingKey}\u00a0` });
    fetchMock.mockResolvedValue(respondWith(204));

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);

    const sentTrimmed = fetchMock.mock.calls.map(
      ([, init]) => init.headers["x-api-key"] === workingKey,
    );
    expect(sentTrimmed).toEqual([true]);
  });

  it("caches an empty rule set on 204 without warning", async () => {
    fetchMock.mockResolvedValue(respondWith(204));

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalledWith(EXPECTED_URL, expect.anything());
    expect(getRules(configuredScopeKey())).toHaveLength(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it("reports a 404 as a configuration problem on every poll and keeps the breaker closed", async () => {
    fetchMock.mockResolvedValueOnce(respondWith(200, { rules: [buildRule(1)] }));

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);
    expect(getRules(configuredScopeKey())).toHaveLength(1);

    fetchMock.mockResolvedValue(respondWith(404));
    await pollOnce();
    await pollOnce();

    expect(warn).toHaveBeenCalledTimes(2);
    for (const call of warn.mock.calls) {
      expect(call[1]).toMatchObject({ url: EXPECTED_URL, status: 404 });
    }
    expect(getRules(configuredScopeKey())).toHaveLength(1);
    expect(getEnforcementCircuitBreaker(configuredScopeKey()).getState()).toBe(CircuitState.CLOSED);
  });

  it("warns that cached rules stay in use when a 403 follows a successful poll", async () => {
    fetchMock.mockResolvedValueOnce(respondWith(200, { rules: [buildRule(1)] }));

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);

    fetchMock.mockResolvedValue(respondWith(403));
    await pollOnce();

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("refreshed 30 s ago remain in use until they are 300 s old"),
      expect.objectContaining({ status: 403 }),
    );
  });

  it("warns with the refresh age when a 403 follows an empty 204 rule set", async () => {
    fetchMock.mockResolvedValueOnce(respondWith(204));

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);

    fetchMock.mockResolvedValue(respondWith(403));
    await pollOnce();

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("refreshed 30 s ago hold no rules, so provider calls pass through"),
      expect.objectContaining({ status: 403 }),
    );
  });

  async function outliveRulesWhileRefreshesFail(): Promise<void> {
    fetchMock.mockResolvedValueOnce(respondWith(200, { rules: [buildRule(1)] }));

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);
    expect(() => enforcePreCallRules({})).toThrow(CostLimitExceeded);

    fetchMock.mockResolvedValue(respondWith(503));
    await jest.advanceTimersByTimeAsync(
      ENFORCEMENT_CONFIG.MAX_RULE_AGE + ENFORCEMENT_CONFIG.DEFAULT_POLL_INTERVAL,
    );
  }

  it("stops applying cached rules once they are older than MAX_RULE_AGE while refreshes fail", async () => {
    await outliveRulesWhileRefreshesFail();

    expect(getSnapshot(configuredScopeKey()).rules).toHaveLength(0);
    expect(() => enforcePreCallRules({})).not.toThrow();
  });

  it("a successful refresh after the bound restores enforcement", async () => {
    await outliveRulesWhileRefreshesFail();
    expect(() => enforcePreCallRules({})).not.toThrow();

    fetchMock.mockResolvedValue(respondWith(200, { rules: [buildRule(1)] }));
    await pollOnce();

    expect(() => enforcePreCallRules({})).toThrow(CostLimitExceeded);
  });

  it("warns that expired rules no longer apply when a 5xx follows the bound", async () => {
    await outliveRulesWhileRefreshesFail();

    expect(warn).toHaveBeenLastCalledWith(
      expect.stringContaining("older than 300 s and no longer applied"),
      expect.objectContaining({ error: expect.stringContaining("503") }),
    );
  });

  it("warns that calls pass through when a 401 arrives with an empty cache", async () => {
    fetchMock.mockResolvedValue(respondWith(401));

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("provider calls pass through"),
      expect.objectContaining({ status: 401 }),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("reveniumTeamId"),
      expect.objectContaining({ status: 401 }),
    );
  });

  it("ignores rules that arrive after polling stopped", async () => {
    let answerFetch: (response: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (answerFetch = resolve)));
    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);
    const scopeKey = configuredScopeKey();

    stopEnforcementPolling();
    answerFetch(respondWith(200, { rules: [buildRule(1)] }));
    await jest.advanceTimersByTimeAsync(0);

    expect(getRules(scopeKey)).toHaveLength(0);
  });

  it("refetches on configure only after the scope's pending fetch, so the newer rules win", async () => {
    const answers: Array<(response: Response) => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => answers.push(resolve)));
    startEnforcementPolling();
    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    answers[0](respondWith(204));
    await jest.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    answers[1](respondWith(200, { rules: [buildRule(1)] }));
    await jest.advanceTimersByTimeAsync(0);
    expect(getRules(configuredScopeKey())).toHaveLength(1);
  });

  it("backs off polling for the Retry-After window on 429", async () => {
    fetchMock.mockResolvedValue(respondWith(429, undefined, "60"));

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await pollOnce();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(31_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("rate limiting"),
      expect.objectContaining({ status: 429 }),
    );
  });

  it("drops the backoff once the endpoint recovers", async () => {
    fetchMock.mockResolvedValueOnce(respondWith(429, undefined, "60"));
    fetchMock.mockResolvedValue(respondWith(200, { rules: [buildRule(1)] }));

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);

    await jest.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await pollOnce();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("refreshes on the default interval without the variable and on the configured one with it", async () => {
    fetchMock.mockResolvedValue(respondWith(204));

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(29_900);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(100);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    stopEnforcementPolling();
    fetchMock.mockClear();
    process.env[ENV_VARS.ENFORCEMENT_POLL_INTERVAL] = "10";

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(9_900);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(100);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a 429 never polls sooner than the configured interval", async () => {
    process.env[ENV_VARS.ENFORCEMENT_POLL_INTERVAL] = "5";
    fetchMock.mockResolvedValue(respondWith(429, undefined, "1"));

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);

    await jest.advanceTimersByTimeAsync(4_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("warns once when the interval is raised to the minimum", async () => {
    process.env[ENV_VARS.ENFORCEMENT_POLL_INTERVAL] = "2";
    fetchMock.mockResolvedValue(respondWith(204));

    startEnforcementPolling();
    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);

    const intervalWarnings = warn.mock.calls.filter(([message]) =>
      String(message).includes(ENV_VARS.ENFORCEMENT_POLL_INTERVAL),
    );
    expect(intervalWarnings).toHaveLength(1);
  });

  it("rules still expire 300 s after the last successful fetch at a 5 s interval", async () => {
    process.env[ENV_VARS.ENFORCEMENT_POLL_INTERVAL] = "5";
    fetchMock.mockResolvedValueOnce(respondWith(200, { rules: [buildRule(1)] }));
    fetchMock.mockResolvedValue(respondWith(503));

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(294_000);
    expect(() => enforcePreCallRules({})).toThrow(CostLimitExceeded);

    await jest.advanceTimersByTimeAsync(2_000);
    expect(() => enforcePreCallRules({})).not.toThrow();
  });

  it("treats a 408 as a transient failure instead of a configuration problem", async () => {
    fetchMock.mockResolvedValue(respondWith(408));

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Enforcement rules fetch failed"),
      expect.objectContaining({ error: expect.stringContaining("408") }),
    );
    expect(getEnforcementCircuitBreaker(configuredScopeKey()).getStats().failureCount).toBe(1);
  });

  it.each([null, {}, { rules: "nope" }, "string"])(
    "keeps the held cost controls when a 200 reply holds no list of rules: %j",
    async (body) => {
      fetchMock.mockResolvedValueOnce(respondWith(200, { rules: [buildRule(1)] }));
      startEnforcementPolling();
      await jest.advanceTimersByTimeAsync(0);

      fetchMock.mockResolvedValue(respondWith(200, body));
      await pollOnce();

      expect(getRules(configuredScopeKey())).toHaveLength(1);
      expect(() => enforcePreCallRules({})).toThrow(CostLimitExceeded);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("remain in use until they are 300 s old"),
        { error: "Enforcement rules response holds no list of rules" },
      );
      expect(getEnforcementCircuitBreaker(configuredScopeKey()).getStats().failureCount).toBe(1);
    },
  );

  it("lets calls through when the first reply holds no list of rules", async () => {
    fetchMock.mockResolvedValue(respondWith(200, {}));

    startEnforcementPolling();
    const initialRules = waitForInitialRules();
    await jest.advanceTimersByTimeAsync(0);

    await expect(initialRules).resolves.toBeUndefined();
    expect(() => enforcePreCallRules({})).not.toThrow();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("provider calls pass through"),
      expect.anything(),
    );
  });

  it("clears the held cost controls when a 200 reply holds an empty list", async () => {
    fetchMock.mockResolvedValueOnce(respondWith(200, { rules: [buildRule(1)] }));
    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);

    fetchMock.mockResolvedValue(respondWith(200, { rules: [] }));
    await pollOnce();

    expect(getRules(configuredScopeKey())).toHaveLength(0);
    expect(warn).not.toHaveBeenCalled();
  });

  describe("rows a cost control carries that this SDK cannot evaluate", () => {
    async function serveRuleWithFilters(
      filters: unknown,
      overrides: Record<string, unknown> = {},
    ): Promise<void> {
      fetchMock.mockResolvedValue(
        respondWith(200, { rules: [{ ...buildRule(1), filters, ...overrides }] }),
      );
      startEnforcementPolling();
      await jest.advanceTimersByTimeAsync(0);
    }

    it("names the cost control and the rows it cannot evaluate", async () => {
      await serveRuleWithFilters([
        { dimension: "MODEL", operator: "IS", value: "gpt-4o", values: [] },
        { dimension: "COST_CENTRE", operator: "IS", value: "eu", values: [] },
      ]);

      expect(warn).toHaveBeenCalledWith(expect.stringContaining("cannot evaluate"), {
        ruleId: 1,
        filters: [{ dimension: "COST_CENTRE", operator: "IS" }],
      });
    });

    it("names the dimension of a row whose value it could not read", async () => {
      await serveRuleWithFilters([{ dimension: "MODEL", operator: "IS", value: 42 }], {
        ruleId: 11,
      });

      expect(warn).toHaveBeenCalledWith(expect.stringContaining("cannot evaluate"), {
        ruleId: 11,
        filters: [{ dimension: "MODEL", operator: "IS" }],
      });
    });

    it("stays quiet on a DEPARTMENT row the server resolves on a department block", async () => {
      await serveRuleWithFilters(
        [{ dimension: "DEPARTMENT", operator: "IS", value: "173", values: [] }],
        { ruleId: 12, departmentId: 173 },
      );

      expect(warn).not.toHaveBeenCalled();
    });

    it("reports a DEPARTMENT row on a rule no department block resolves", async () => {
      await serveRuleWithFilters(
        [{ dimension: "DEPARTMENT", operator: "IS", value: "173", values: [] }],
        { ruleId: 13 },
      );

      expect(warn).toHaveBeenCalledWith(expect.stringContaining("cannot evaluate"), {
        ruleId: 13,
        filters: [{ dimension: "DEPARTMENT", operator: "IS" }],
      });
    });

    it("reports a DEPARTMENT row on a grouped rule, which the per-person path evaluates", async () => {
      await serveRuleWithFilters(
        [{ dimension: "DEPARTMENT", operator: "IN", value: "173", values: [] }],
        { ruleId: 14, departmentId: 173, groupBy: "SUBSCRIBER" },
      );

      expect(warn).toHaveBeenCalledWith(expect.stringContaining("cannot evaluate"), {
        ruleId: 14,
        filters: [{ dimension: "DEPARTMENT", operator: "IN" }],
      });
    });

    it("warns once while the cost control keeps the same unevaluable rows", async () => {
      await serveRuleWithFilters(
        [{ dimension: "COST_CENTRE", operator: "CONTAINS", value: "eu", values: [] }],
        { ruleId: 15 },
      );
      await pollOnce();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  function unreadableWarnings(): any[][] {
    return warn.mock.calls.filter(([message]) => String(message).includes("cannot read it"));
  }

  describe("a cost control this SDK cannot read", () => {
    async function serveRules(rules: unknown[]): Promise<void> {
      fetchMock.mockResolvedValue(respondWith(200, { rules }));
      startEnforcementPolling();
      await jest.advanceTimersByTimeAsync(0);
    }

    it.each([
      [
        "warns once with its id and still enforces the readable cost controls",
        { periodType: "HOURLY" },
      ],
      ["warns once for an unknown action", { action: "PAUSE" }],
    ])("%s", async (_case, unreadable) => {
      await serveRules([{ ...buildRule(21), ...unreadable }, buildRule(1)]);
      await pollOnce();
      await pollOnce();

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(unreadableWarnings()).toHaveLength(1);
      expect(unreadableWarnings()[0][1]).toEqual({
        ruleId: 21,
        name: "rule-21",
        action: "BLOCK",
        periodType: "DAILY",
        ...unreadable,
      });
      expect(getRules(configuredScopeKey()).map((rule) => rule.ruleId)).toEqual([1]);
      expect(() => enforcePreCallRules({})).toThrow(CostLimitExceeded);
    });

    it("names a cost control whose id it cannot read", async () => {
      await serveRules([
        { ...buildRule(1), ruleId: null, name: "no-id" },
        { ...buildRule(1), ruleId: "mN3xpQz", name: "hashed-id" },
      ]);

      expect(unreadableWarnings().map(([, context]) => context)).toEqual([
        { ruleId: undefined, name: "no-id", action: "BLOCK", periodType: "DAILY" },
        { ruleId: "mN3xpQz", name: "hashed-id", action: "BLOCK", periodType: "DAILY" },
      ]);
    });

    it("warns again when the cost control becomes readable and then unreadable", async () => {
      const unreadable = { ...buildRule(21), periodType: "HOURLY" };
      await serveRules([unreadable]);

      fetchMock.mockResolvedValue(respondWith(200, { rules: [buildRule(21)] }));
      await pollOnce();
      fetchMock.mockResolvedValue(respondWith(200, { rules: [unreadable] }));
      await pollOnce();

      expect(unreadableWarnings()).toHaveLength(2);
    });

    it("warns again when the cost control returns after a reply with none configured", async () => {
      const unreadable = { ...buildRule(21), periodType: "HOURLY" };
      await serveRules([unreadable]);

      fetchMock.mockResolvedValue(respondWith(204));
      await pollOnce();
      fetchMock.mockResolvedValue(respondWith(200, { rules: [unreadable] }));
      await pollOnce();

      expect(unreadableWarnings()).toHaveLength(2);
    });

    it("warns once for several items it cannot name", async () => {
      await serveRules([null, "bad", buildRule(1)]);

      expect(unreadableWarnings()).toHaveLength(1);
      expect(getRules(configuredScopeKey())).toHaveLength(1);
    });
  });

  describe("with two Revenium organizations in one process", () => {
    const orgA: ReveniumConfig = {
      reveniumApiKey: "hak_org_A",
      reveniumBaseUrl: "https://api.revenium.ai",
      reveniumTeamId: "TA",
    };
    const orgB: ReveniumConfig = { ...orgA, reveniumApiKey: "hak_org_B", reveniumTeamId: "TB" };

    function configure(org: ReveniumConfig): void {
      setConfig(org);
      startEnforcementPolling();
    }

    function rulesRequestsFor(org: ReveniumConfig): unknown[] {
      return fetchMock.mock.calls.filter(
        ([url, init]) =>
          url === rulesUrlOf(org.reveniumTeamId!) &&
          init.headers["x-api-key"] === org.reveniumApiKey,
      );
    }

    function serveRulesByKey(rulesByKey: Record<string, unknown>): void {
      fetchMock.mockImplementation((_url: string, init: RequestInit) =>
        Promise.resolve(
          respondWith(200, rulesByKey[(init.headers as Record<string, string>)["x-api-key"]]),
        ),
      );
    }

    async function configureBoth(): Promise<void> {
      configure(orgA);
      configure(orgB);
      await jest.advanceTimersByTimeAsync(0);
    }

    it("keeps polling every configured organization with its own key", async () => {
      fetchMock.mockResolvedValue(respondWith(204));
      await configureBoth();
      fetchMock.mockClear();

      await pollOnce();
      await pollOnce();

      expect(rulesRequestsFor(orgA)).toHaveLength(2);
      expect(rulesRequestsFor(orgB)).toHaveLength(2);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it("stops polling an organization no call uses once its rules would have expired", async () => {
      fetchMock.mockResolvedValue(respondWith(200, { rules: [buildRule(1)] }));
      await configureBoth();

      await jest.advanceTimersByTimeAsync(
        ENFORCEMENT_CONFIG.MAX_RULE_AGE + ENFORCEMENT_CONFIG.DEFAULT_POLL_INTERVAL,
      );
      fetchMock.mockClear();
      await pollOnce();
      await pollOnce();

      expect(rulesRequestsFor(orgA)).toHaveLength(0);
      expect(getRules(ruleScopeOf(orgA)!.key)).toHaveLength(0);
      expect(rulesRequestsFor(orgB)).toHaveLength(2);
      expect(getRules(ruleScopeOf(orgB)!.key)).toHaveLength(1);
    });

    it("keeps polling an organization while its calls keep using it", async () => {
      fetchMock.mockResolvedValue(respondWith(204));
      await configureBoth();

      const pollsPastRuleAge =
        ENFORCEMENT_CONFIG.MAX_RULE_AGE / ENFORCEMENT_CONFIG.DEFAULT_POLL_INTERVAL + 2;
      for (let poll = 0; poll < pollsPastRuleAge; poll++) {
        await runWithCallConfig(orgA, () => waitForInitialRules());
        await pollOnce();
      }
      fetchMock.mockClear();
      await pollOnce();

      expect(rulesRequestsFor(orgA)).toHaveLength(1);
      expect(rulesRequestsFor(orgB)).toHaveLength(1);
    });

    it("polls an organization again from the first call after it stopped", async () => {
      fetchMock.mockResolvedValue(respondWith(200, { rules: [buildRule(1)] }));
      await configureBoth();
      await jest.advanceTimersByTimeAsync(
        ENFORCEMENT_CONFIG.MAX_RULE_AGE + ENFORCEMENT_CONFIG.DEFAULT_POLL_INTERVAL,
      );
      fetchMock.mockClear();

      await runWithCallConfig(orgA, () => waitForInitialRules());
      await pollOnce();

      expect(rulesRequestsFor(orgA)).toHaveLength(2);
      expect(getRules(ruleScopeOf(orgA)!.key)).toHaveLength(1);
    });

    it("registers an organization the first call runs under and waits for its rules", async () => {
      const orgC: ReveniumConfig = { ...orgA, reveniumApiKey: "hak_org_C", reveniumTeamId: "TC" };
      fetchMock.mockResolvedValue(respondWith(204));
      configure(orgA);
      await jest.advanceTimersByTimeAsync(0);
      fetchMock.mockClear();

      let answerFetch: (response: Response) => void = () => {};
      fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (answerFetch = resolve)));
      let loaded = false;
      const ready = runWithCallConfig(orgC, () => waitForInitialRules()).then(() => {
        loaded = true;
      });
      await jest.advanceTimersByTimeAsync(0);

      expect(rulesRequestsFor(orgC)).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(loaded).toBe(false);

      answerFetch(respondWith(200, { rules: [buildRule(1)] }));
      await ready;
      expect(getRules(ruleScopeOf(orgC)!.key)).toHaveLength(1);
    });

    it("stopping clears every organization", async () => {
      const rulesByKey: Record<string, unknown> = {
        [orgA.reveniumApiKey]: { rules: [buildRule(1)] },
        [orgB.reveniumApiKey]: { rules: [buildRule(2), buildRule(3)] },
      };
      serveRulesByKey(rulesByKey);
      await configureBoth();
      expect(getRules(ruleScopeOf(orgA)!.key)).toHaveLength(1);
      expect(getRules(ruleScopeOf(orgB)!.key)).toHaveLength(2);

      stopEnforcementPolling();

      expect(jest.getTimerCount()).toBe(0);
      expect(getRules(ruleScopeOf(orgA)!.key)).toHaveLength(0);
      expect(getRules(ruleScopeOf(orgB)!.key)).toHaveLength(0);
    });

    it("loads a healthy organization's rules after other organizations' hosts fail", async () => {
      const failingOrgs = Array.from(
        { length: CIRCUIT_BREAKER_CONFIG.FAILURE_THRESHOLD },
        (_, index): ReveniumConfig => ({
          ...orgA,
          reveniumApiKey: `hak_failing_${index}`,
          reveniumTeamId: `TF${index}`,
        }),
      );
      fetchMock.mockImplementation((_url: string, init: RequestInit) =>
        Promise.resolve(
          (init.headers as Record<string, string>)["x-api-key"].startsWith("hak_failing")
            ? respondWith(500)
            : respondWith(200, { rules: [buildRule(1)] }),
        ),
      );
      startEnforcementPolling();
      await jest.advanceTimersByTimeAsync(0);
      for (const org of failingOrgs) {
        await runWithCallConfig(org, () => waitForInitialRules());
      }

      await expect(runWithCallConfig(orgB, () => enforceCostControls({}))).rejects.toThrow(
        CostLimitExceeded,
      );
    });

    it("checks a call against the organization it started under when the process is reconfigured while its rules load", async () => {
      fetchMock.mockResolvedValue(respondWith(204));
      configure(orgB);
      await jest.advanceTimersByTimeAsync(0);

      let answerFetch: (response: Response) => void = () => {};
      fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (answerFetch = resolve)));
      setConfig(orgA);
      const call = enforceCostControls({});
      setConfig(orgB);
      answerFetch(respondWith(200, { rules: [buildRule(1)] }));

      await expect(call).rejects.toThrow(CostLimitExceeded);
    });

    it("starts loading an organization's rules from a call that does not wait for them", async () => {
      const orgC: ReveniumConfig = { ...orgA, reveniumApiKey: "hak_org_C", reveniumTeamId: "TC" };
      fetchMock.mockResolvedValue(respondWith(200, { rules: [buildRule(1)] }));
      configure(orgA);
      await jest.advanceTimersByTimeAsync(0);
      fetchMock.mockClear();

      expect(() => runWithCallConfig(orgC, () => enforcePreCallRules({}))).not.toThrow();
      await jest.advanceTimersByTimeAsync(0);

      expect(rulesRequestsFor(orgC)).toHaveLength(1);
      expect(() => runWithCallConfig(orgC, () => enforcePreCallRules({}))).toThrow(
        CostLimitExceeded,
      );
    });

    it("warns each organization once about rows it cannot evaluate across three polls", async () => {
      const unevaluableRule = (ruleId: number) => ({
        ...buildRule(ruleId),
        filters: [{ dimension: "COST_CENTRE", operator: "IS", value: "eu", values: [] }],
      });
      const rulesByKey: Record<string, unknown> = {
        [orgA.reveniumApiKey]: { rules: [unevaluableRule(15), unevaluableRule(16)] },
        [orgB.reveniumApiKey]: { rules: [unevaluableRule(15), unevaluableRule(17)] },
      };
      serveRulesByKey(rulesByKey);

      await configureBoth();
      await pollOnce();
      await pollOnce();

      const warnedRuleIds = warn.mock.calls
        .filter(([message]) => String(message).includes("cannot evaluate"))
        .map(([, context]) => context.ruleId);
      expect(rulesRequestsFor(orgA)).toHaveLength(3);
      expect(rulesRequestsFor(orgB)).toHaveLength(3);
      expect(warnedRuleIds.sort()).toEqual([15, 15, 16, 17]);
    });

    it("warns each organization once about a cost control it cannot read across three polls", async () => {
      const unreadableRule = (ruleId: number, organization: string) => ({
        ...buildRule(ruleId),
        name: `${organization}-${ruleId}`,
        periodType: "HOURLY",
      });
      serveRulesByKey({
        [orgA.reveniumApiKey]: { rules: [unreadableRule(21, "A"), unreadableRule(22, "A")] },
        [orgB.reveniumApiKey]: { rules: [unreadableRule(21, "B"), unreadableRule(23, "B")] },
      });

      await configureBoth();
      await pollOnce();
      await pollOnce();

      const warnedNames = warn.mock.calls
        .filter(([message]) => String(message).includes("cannot read it"))
        .map(([, context]) => context.name);
      expect(rulesRequestsFor(orgA)).toHaveLength(3);
      expect(rulesRequestsFor(orgB)).toHaveLength(3);
      expect(warnedNames.sort()).toEqual(["A-21", "A-22", "B-21", "B-23"]);
    });
  });

  it("keeps 5xx failures on the breaker when a 4xx follows", async () => {
    fetchMock.mockResolvedValueOnce(respondWith(500));

    startEnforcementPolling();
    await jest.advanceTimersByTimeAsync(0);
    expect(getEnforcementCircuitBreaker(configuredScopeKey()).getStats().failureCount).toBe(1);

    fetchMock.mockResolvedValue(respondWith(404));
    await pollOnce();

    expect(getEnforcementCircuitBreaker(configuredScopeKey()).getStats().failureCount).toBe(1);
  });

  describe("a block reported on a metering reply", () => {
    const scope = { subscriberId: "sub-1", model: "gpt-4o", provider: "OpenAI" };

    function stubCap(breachedSubscriber: boolean) {
      return {
        ...buildRule(7),
        name: "stub-cap",
        breached: false,
        groupBy: "SUBSCRIBER",
        groupBreakdown: [
          { groupValue: "someone-else", currentValue: 9, breached: breachedSubscriber },
        ],
      };
    }

    async function blockThenRefresh(rulesPayload: unknown): Promise<void> {
      applyMeteringReply("hak_test", scope, performance.now(), {
        enforcement: { action: "BLOCK", ruleName: "stub-cap", message: "Daily cap reached" },
      });
      expect(() => enforcePreCallRules(scope)).toThrow("Daily cap reached");

      fetchMock.mockResolvedValue(respondWith(200, rulesPayload));
      startEnforcementPolling();
      await jest.advanceTimersByTimeAsync(0);
    }

    it("a rules refresh that no longer reports the named rule breached lifts the block", async () => {
      await blockThenRefresh({ rules: [stubCap(false)] });

      expect(() => enforcePreCallRules(scope)).not.toThrow();
    });

    it("a refresh still reporting it breached keeps it", async () => {
      await blockThenRefresh({ rules: [stubCap(true)] });

      expect(() => enforcePreCallRules(scope)).toThrow("Daily cap reached");
    });

    it("a refresh with no rules configured lifts the block", async () => {
      applyMeteringReply("hak_test", scope, performance.now(), {
        enforcement: { action: "BLOCK", ruleName: "stub-cap", message: "Daily cap reached" },
      });
      fetchMock.mockResolvedValue(respondWith(204));

      startEnforcementPolling();
      await jest.advanceTimersByTimeAsync(0);

      expect(() => enforcePreCallRules(scope)).not.toThrow();
    });

    it("a refresh whose reply holds no list of rules keeps the block", async () => {
      await blockThenRefresh({});

      expect(() => enforcePreCallRules(scope)).toThrow("Daily cap reached");
    });

    it("keeps the block while another rule with the same name is still breached", async () => {
      await blockThenRefresh({ rules: [stubCap(false), { ...stubCap(true), ruleId: 8 }] });

      expect(() => enforcePreCallRules(scope)).toThrow("Daily cap reached");
    });

    it("a refresh that started before the block was sent leaves it in place", async () => {
      let answerFetch: (response: Response) => void = () => {};
      fetchMock.mockReturnValue(new Promise<Response>((resolve) => (answerFetch = resolve)));
      startEnforcementPolling();
      await jest.advanceTimersByTimeAsync(1);

      applyMeteringReply("hak_test", scope, performance.now(), {
        enforcement: { action: "BLOCK", ruleName: "stub-cap", message: "Daily cap reached" },
      });
      answerFetch(respondWith(200, { rules: [stubCap(false)] }));
      await jest.advanceTimersByTimeAsync(0);

      expect(getRules(configuredScopeKey())).toHaveLength(1);
      expect(() => enforcePreCallRules(scope)).toThrow("Daily cap reached");
    });

    it("stopping the poller clears the block", () => {
      applyMeteringReply("hak_test", scope, performance.now(), {
        enforcement: { action: "BLOCK", ruleName: "stub-cap", message: "Daily cap reached" },
      });

      stopEnforcementPolling();

      expect(() => enforcePreCallRules(scope)).not.toThrow();
    });

    it("falls back to the rule name when the directive message is empty", () => {
      applyMeteringReply("hak_test", scope, performance.now(), {
        enforcement: { action: "BLOCK", ruleName: "stub-cap", message: "" },
      });

      expect(() => enforcePreCallRules(scope)).toThrow("Cost limit exceeded: stub-cap");
    });

    describe("under another Revenium organization", () => {
      const otherOrg = { reveniumApiKey: "hak_other_org" };
      const enforceForOtherOrg = () =>
        runWithCallConfig(otherOrg, () => enforcePreCallRules(scope));

      beforeEach(() => {
        applyMeteringReply(otherOrg.reveniumApiKey, scope, performance.now(), {
          enforcement: { action: "BLOCK", ruleName: "stub-cap", message: "Daily cap reached" },
        });
      });

      it("refuses only that organization's calls", () => {
        expect(enforceForOtherOrg).toThrow("Daily cap reached");
        expect(() => enforcePreCallRules(scope)).not.toThrow();
      });

      it("is not lifted by a reply metered under this organization", () => {
        applyMeteringReply("hak_test", scope, performance.now(), {});

        expect(enforceForOtherOrg).toThrow("Daily cap reached");
      });

      it("is not lifted by a rules refresh for this organization's team", async () => {
        fetchMock.mockResolvedValue(respondWith(204));

        startEnforcementPolling();
        await jest.advanceTimersByTimeAsync(0);

        expect(enforceForOtherOrg).toThrow("Daily cap reached");
      });
    });
  });
});
