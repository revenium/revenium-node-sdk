import {
  clearCache,
  setRules,
  type EnforcementRule,
  type EnforcementSnapshot,
} from "../../../src/_core/enforcement/cache";
import {
  buildEnforcementCriteria,
  enforcePreCallRules,
} from "../../../src/_core/enforcement/evaluator";
import { ENV_VARS } from "../../../src/_core/constants";
import { getConfig, resetConfig, setConfig } from "../../../src/_core/config/manager";
import { ruleScopeOf } from "../../../src/_core/enforcement/engine";
import { buildMetadataFields } from "../../../src/_core/metadata/metadata-builder";
import { runWithJobContext } from "../../../src/_core/jobs/job-context";
import { CostLimitExceeded } from "../../../src/_core/resilience/error-handler";
import { createReveniumConfig } from "../../helpers/fixtures";

const perPersonRule: EnforcementRule = {
  ruleId: 201,
  threshold: 5,
  currentValue: 8.5,
  periodType: "DAILY",
  action: "BLOCK",
  breached: true,
  shadowMode: false,
  filters: [],
  groupBy: "SUBSCRIBER",
  groupBreakdown: [
    { groupValue: "alice@example.com", currentValue: 7.5, breached: true },
    { groupValue: "bob@example.com", currentValue: 1, breached: false },
  ],
};

const departmentRule: EnforcementRule = {
  ruleId: 301,
  threshold: 5,
  currentValue: 7.5,
  periodType: "DAILY",
  action: "BLOCK",
  breached: true,
  shadowMode: false,
  filters: [],
  groupBy: "SUBSCRIBER",
  departmentId: 173,
};

const pooledRule: EnforcementRule = {
  ruleId: 101,
  threshold: 10,
  currentValue: 42.5,
  periodType: "DAILY",
  action: "BLOCK",
  breached: true,
  shadowMode: false,
  filters: [],
};

function snapshotOf(rules: EnforcementRule[], departments?: Partial<EnforcementSnapshot>): void {
  setRules(ruleScopeOf(getConfig())!.key, {
    rules,
    departmentBlocks: departments?.departmentBlocks ?? new Map(),
    departmentBlockBalances: departments?.departmentBlockBalances ?? new Map(),
  });
}

describe("enforcePreCallRules", () => {
  beforeEach(() => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
  });

  afterEach(() => {
    clearCache();
    resetConfig();
  });

  it("lets a non-breached person through a per-person rule", () => {
    snapshotOf([perPersonRule]);

    expect(() => enforcePreCallRules({ subscriberEmail: "bob@example.com" })).not.toThrow();
  });

  it("blocks the breached person with their own figure", () => {
    snapshotOf([perPersonRule]);

    expect(() => enforcePreCallRules({ subscriberEmail: "alice@example.com" })).toThrow(
      "Cost limit exceeded: $7.50 of $5.00 daily limit reached",
    );
  });

  it("lets a person outside the department through a department-scoped rule", () => {
    snapshotOf([departmentRule], {
      departmentBlocks: new Map([["bob@example.com", 301]]),
      departmentBlockBalances: new Map([["bob@example.com", 6.25]]),
    });

    expect(() => enforcePreCallRules({ subscriberEmail: "carol@example.com" })).not.toThrow();
  });

  it("blocks a listed person with their own department balance", () => {
    snapshotOf([departmentRule], {
      departmentBlocks: new Map([["bob@example.com", 301]]),
      departmentBlockBalances: new Map([["bob@example.com", 6.25]]),
    });

    expect(() => enforcePreCallRules({ subscriberEmail: "  BOB@example.com " })).toThrow(
      "Cost limit exceeded: $6.25 of $5.00 daily limit reached",
    );
  });

  it("blocks a listed person whose subscriber id differs in case from the block key", () => {
    snapshotOf([departmentRule], {
      departmentBlocks: new Map([["user-abc", 301]]),
      departmentBlockBalances: new Map([["user-abc", 6.25]]),
    });

    expect(() => enforcePreCallRules({ subscriberId: "User-ABC" })).toThrow(
      "Cost limit exceeded: $6.25 of $5.00 daily limit reached",
    );
  });

  it("still blocks on a pooled rule with the rule-level figure", () => {
    snapshotOf([pooledRule]);

    let thrown: unknown;
    try {
      enforcePreCallRules({ subscriberEmail: "carol@example.com" });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(CostLimitExceeded);
    expect((thrown as CostLimitExceeded).currentValue).toBe(42.5);
  });

  it("matches a caller resolved by subscriber id", () => {
    snapshotOf([
      {
        ...perPersonRule,
        groupBreakdown: [{ groupValue: "sub-42", currentValue: 7.5, breached: true }],
      },
    ]);

    expect(() => enforcePreCallRules({ subscriberId: "sub-42" })).toThrow(
      "Cost limit exceeded: $7.50 of $5.00 daily limit reached",
    );
  });

  it("blocks on a breached key even when another key of the same caller is clear", () => {
    snapshotOf([
      {
        ...perPersonRule,
        groupBreakdown: [
          { groupValue: "sub-42", currentValue: 1, breached: false },
          { groupValue: "alice@example.com", currentValue: 7.5, breached: true },
        ],
      },
    ]);

    expect(() =>
      enforcePreCallRules({ subscriberId: "sub-42", subscriberEmail: "alice@example.com" }),
    ).toThrow("Cost limit exceeded: $7.50 of $5.00 daily limit reached");
  });

  it("keeps the breached row when one group value appears twice", () => {
    snapshotOf([
      {
        ...perPersonRule,
        groupBreakdown: [
          { groupValue: "alice@example.com", currentValue: 7.5, breached: true },
          { groupValue: "alice@example.com", currentValue: 1, breached: false },
        ],
      },
    ]);

    expect(() => enforcePreCallRules({ subscriberEmail: "alice@example.com" })).toThrow(
      "Cost limit exceeded: $7.50 of $5.00 daily limit reached",
    );
  });

  it("blocks a breached person on a per-person rule that also carries a departmentId", () => {
    snapshotOf([{ ...perPersonRule, departmentId: 173 }]);

    expect(() => enforcePreCallRules({ subscriberEmail: "alice@example.com" })).toThrow(
      "Cost limit exceeded: $7.50 of $5.00 daily limit reached",
    );
  });

  it("lets a non-breached person through a per-person rule that also carries a departmentId", () => {
    snapshotOf([{ ...perPersonRule, departmentId: 173 }]);

    expect(() => enforcePreCallRules({ subscriberEmail: "bob@example.com" })).not.toThrow();
  });

  it("lets everyone through a grouped rule the server sent no breakdown for", () => {
    snapshotOf([{ ...perPersonRule, groupBreakdown: undefined }]);

    expect(() => enforcePreCallRules({ subscriberEmail: "alice@example.com" })).not.toThrow();
  });

  it("lets everyone through a grouped rule whose breakdown is empty", () => {
    snapshotOf([{ ...perPersonRule, groupBreakdown: [] }]);

    expect(() => enforcePreCallRules({ subscriberEmail: "alice@example.com" })).not.toThrow();
  });

  it("never throws in shadow mode or on WARN_ONLY and THROTTLE", () => {
    const observationOnly: EnforcementRule[] = [
      { ...perPersonRule, ruleId: 1, shadowMode: true },
      { ...perPersonRule, ruleId: 2, action: "WARN_ONLY" },
      { ...perPersonRule, ruleId: 3, action: "THROTTLE" },
    ];

    for (const rule of observationOnly) {
      snapshotOf([rule]);
      expect(() => enforcePreCallRules({ subscriberEmail: "alice@example.com" })).not.toThrow();
    }
  });

  it("fails open for an unresolvable caller on a scoped rule", () => {
    snapshotOf([perPersonRule]);

    expect(() => enforcePreCallRules({})).not.toThrow();
  });

  it("passes when a department block references a rule missing from the snapshot", () => {
    snapshotOf([departmentRule], {
      departmentBlocks: new Map([["bob@example.com", 999]]),
      departmentBlockBalances: new Map([["bob@example.com", 6.25]]),
    });

    expect(() => enforcePreCallRules({ subscriberEmail: "bob@example.com" })).not.toThrow();
  });

  it("passes when no rules are cached", () => {
    snapshotOf([]);

    expect(() => enforcePreCallRules({ subscriberEmail: "alice@example.com" })).not.toThrow();
  });

  it("skips a breached rule whose filters do not cover the call", () => {
    snapshotOf([
      {
        ...pooledRule,
        filters: [{ dimension: "PROVIDER", operator: "IS", value: "anthropic", values: [] }],
      },
    ]);

    expect(() => enforcePreCallRules({ provider: "OpenAI" })).not.toThrow();
  });

  it("acts on a breached rule whose filters cover the call", () => {
    snapshotOf([
      {
        ...pooledRule,
        filters: [{ dimension: "PROVIDER", operator: "IS", value: "openai", values: [] }],
      },
    ]);

    expect(() => enforcePreCallRules({ provider: "OpenAI" })).toThrow(CostLimitExceeded);
  });

  it("still blocks a department-scoped rule that carries filters", () => {
    snapshotOf(
      [
        {
          ...departmentRule,
          filters: [{ dimension: "DEPARTMENT", operator: "IS", value: "173", values: [] }],
        },
      ],
      {
        departmentBlocks: new Map([["bob@example.com", 301]]),
        departmentBlockBalances: new Map([["bob@example.com", 6.25]]),
      },
    );

    expect(() => enforcePreCallRules({ subscriberEmail: "bob@example.com" })).toThrow(
      "Cost limit exceeded: $6.25 of $5.00 daily limit reached",
    );
  });

  it("applies the evaluable filters of a department-scoped rule", () => {
    snapshotOf(
      [
        {
          ...departmentRule,
          filters: [
            { dimension: "DEPARTMENT", operator: "IS", value: "173", values: [] },
            { dimension: "PROVIDER", operator: "IS", value: "anthropic", values: [] },
          ],
        },
      ],
      {
        departmentBlocks: new Map([["bob@example.com", 301]]),
        departmentBlockBalances: new Map([["bob@example.com", 6.25]]),
      },
    );

    expect(() =>
      enforcePreCallRules({ subscriberEmail: "bob@example.com", provider: "OpenAI" }),
    ).not.toThrow();
    expect(() =>
      enforcePreCallRules({ subscriberEmail: "bob@example.com", provider: "Anthropic" }),
    ).toThrow("Cost limit exceeded: $6.25 of $5.00 daily limit reached");
  });

  it("blocks nobody on a department-scoped rule carrying a row it cannot evaluate", () => {
    snapshotOf(
      [
        {
          ...departmentRule,
          filters: [
            { dimension: "DEPARTMENT", operator: "IS", value: "173", values: [] },
            { dimension: "WORKSPACE", operator: "IS", value: "w1", values: [] },
          ],
        },
      ],
      {
        departmentBlocks: new Map([["bob@example.com", 301]]),
        departmentBlockBalances: new Map([["bob@example.com", 6.25]]),
      },
    );

    expect(() =>
      enforcePreCallRules({ subscriberEmail: "bob@example.com", provider: "OpenAI" }),
    ).not.toThrow();
  });

  it("blocks a breached job-type rule only for that job type", () => {
    snapshotOf([
      {
        ...pooledRule,
        filters: [{ dimension: "JOB_TYPE", operator: "IS", value: "batch", values: [] }],
      },
    ]);

    expect(() => enforcePreCallRules({ agenticJobType: "Batch" })).toThrow(CostLimitExceeded);
    expect(() => enforcePreCallRules({ agenticJobType: "nightly" })).not.toThrow();
    expect(() => enforcePreCallRules({})).not.toThrow();
  });
});

describe("buildEnforcementCriteria", () => {
  beforeEach(() => {
    delete process.env.REVENIUM_CREDENTIAL_ALIAS;
  });

  afterEach(() => {
    delete process.env[ENV_VARS.AGENTIC_JOB_TYPE];
    delete process.env.REVENIUM_CREDENTIAL_ALIAS;
  });

  it("checks the credential alias the metered record carries", () => {
    process.env.REVENIUM_CREDENTIAL_ALIAS = "env-alias";

    expect(buildEnforcementCriteria(undefined, "gpt-4o", "OpenAI").credential).toBe("env-alias");
    expect(
      buildEnforcementCriteria({ subscriber: { id: "user-1" } }, "gpt-4o", "OpenAI").credential,
    ).toBeUndefined();
    expect(buildMetadataFields({ subscriber: { id: "user-1" } }).subscriber).toEqual({
      id: "user-1",
    });
  });

  it("drops a credential alias longer than 255 characters without a second warning", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    process.env.REVENIUM_CREDENTIAL_ALIAS = "a".repeat(256);

    expect(buildEnforcementCriteria(undefined, "gpt-4o", "OpenAI").credential).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();

    process.env.REVENIUM_CREDENTIAL_ALIAS = "a".repeat(255);

    expect(buildEnforcementCriteria(undefined, "gpt-4o", "OpenAI").credential).toBe(
      "a".repeat(255),
    );
  });

  it("reads the job type from REVENIUM_AGENTIC_JOB_TYPE", () => {
    process.env[ENV_VARS.AGENTIC_JOB_TYPE] = "env-type";

    expect(buildEnforcementCriteria(undefined, "gpt-4o", "OpenAI").agenticJobType).toBe("env-type");
  });

  it("prefers the job context over REVENIUM_AGENTIC_JOB_TYPE", () => {
    process.env[ENV_VARS.AGENTIC_JOB_TYPE] = "env-type";

    expect(
      runWithJobContext(
        { agenticJobType: "context-type" },
        () => buildEnforcementCriteria(undefined, "gpt-4o", "OpenAI").agenticJobType,
      ),
    ).toBe("context-type");
  });

  it("prefers usage metadata over the job context", () => {
    expect(
      runWithJobContext(
        { agenticJobType: "context-type" },
        () =>
          buildEnforcementCriteria({ agenticJobType: "call-type" }, "gpt-4o", "OpenAI")
            .agenticJobType,
      ),
    ).toBe("call-type");
  });

  it.each([
    {
      scenario: "a rejected per-call job id without fallback",
      metadata: { agenticJobId: "run/42", agenticJobType: "batch" },
      context: {},
      expectedJobId: undefined,
      expectedJobType: "batch",
    },
    {
      scenario: "a rejected per-call job id and an accepted job context id",
      metadata: { agenticJobId: "run/42", agenticJobType: "batch" },
      context: { agenticJobId: "context-job" },
      expectedJobId: "context-job",
      expectedJobType: undefined,
    },
    {
      scenario: "a rejected job context id and null usage metadata",
      metadata: null as unknown as undefined,
      context: { agenticJobId: "run/42", agenticJobType: "batch" },
      expectedJobId: undefined,
      expectedJobType: "batch",
    },
  ])(
    "reads the job type the metered record carries with $scenario",
    ({ metadata, context, expectedJobId, expectedJobType }) => {
      jest.spyOn(console, "warn").mockImplementation(() => undefined);

      runWithJobContext(context, () => {
        const record = buildMetadataFields(metadata);

        expect(buildEnforcementCriteria(metadata, "gpt-4o", "OpenAI").agenticJobType).toBe(
          expectedJobType,
        );
        expect(record.agenticJobType).toBe(expectedJobType);
        expect(record.agenticJobId).toBe(expectedJobId);
      });
    },
  );

  it("leaves the rejected job id warning to the metered record", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const metadata = { agenticJobId: "run/42", agenticJobType: "batch" };

    buildEnforcementCriteria(metadata, "gpt-4o", "OpenAI");
    expect(warn).not.toHaveBeenCalled();

    buildMetadataFields(metadata);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
