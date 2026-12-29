import {
  buildMetadataFields,
  resolveAgenticJobFields,
  normalizeAgenticJobId,
  mergeCollectedMetadata,
  resolveImageLineageFields,
  resolveMultiAgentFields,
  resolveVideoLineageFields,
  withProviderError,
} from "../../../src/_core/metadata/metadata-builder";
import { resetConfig, setConfig } from "../../../src/_core/config/manager";
import { runWithCallConfig } from "../../../src/_core/config/call-config";
import { createReveniumConfig } from "../../helpers/fixtures";
import { runWithJobContext } from "../../../src/_core/jobs/job-context";
import type { UsageMetadata } from "../../../src/_core/types/index";

const METADATA_ENV_VARS = [
  "REVENIUM_AGENTIC_JOB_ID",
  "REVENIUM_AGENTIC_JOB_NAME",
  "REVENIUM_AGENTIC_JOB_TYPE",
  "REVENIUM_AGENTIC_JOB_VERSION",
  "REVENIUM_CREDENTIAL_ALIAS",
  "REVENIUM_AGENT_VERSION",
];

function clearMetadataEnv(): void {
  for (const name of METADATA_ENV_VARS) delete process.env[name];
}

beforeEach(clearMetadataEnv);
afterEach(clearMetadataEnv);

describe("buildMetadataFields", () => {
  it("passes through all new trace fields from usageMetadata", () => {
    const metadata: UsageMetadata = {
      retryNumber: 3,
      environment: "production",
      region: "us-east-1",
      parentTransactionId: "txn-parent-001",
      transactionName: "synthesis-retry",
      traceType: "workflow",
      traceName: "recommendation-pipeline",
      ticketId: "FRONT-1543",
      operationSubtype: "function_call",
      errorReason: "schema_validation_failed",
      credentialAlias: "prod-key-1",
      mediationLatency: 150,
      systemFingerprint: "fp_abc123",
      temperature: 0.7,
    };

    const result = buildMetadataFields(metadata);

    expect(result.retryNumber).toBe(3);
    expect(result.environment).toBe("production");
    expect(result.region).toBe("us-east-1");
    expect(result.parentTransactionId).toBe("txn-parent-001");
    expect(result.transactionName).toBe("synthesis-retry");
    expect(result.traceType).toBe("workflow");
    expect(result.traceName).toBe("recommendation-pipeline");
    expect(result.ticketId).toBe("FRONT-1543");
    expect(result.operationSubtype).toBe("function_call");
    expect(result.errorReason).toBe("schema_validation_failed");
    expect(result.credentialAlias).toBeUndefined();
    expect(result.subscriber).toEqual({ credential: { name: "prod-key-1" } });
    expect(result.mediationLatency).toBe(150);
    expect(result.systemFingerprint).toBe("fp_abc123");
    expect(result.temperature).toBe(0.7);
    expect(result.idempotencyKey).toBeUndefined();
  });

  it("names the subscriber credential from the alias without changing the caller's subscriber", () => {
    const subscriber = { credential: { name: "" } };
    const metadata: UsageMetadata = { subscriber, credentialAlias: "prod-key-1" };

    const result = buildMetadataFields(metadata);

    expect(result.subscriber).toEqual({ credential: { name: "prod-key-1" } });
    expect(metadata.subscriber).toBe(subscriber);
    expect(subscriber).toEqual({ credential: { name: "" } });
  });

  it("names the subscriber credential from the environment alias when no metadata is given", () => {
    process.env.REVENIUM_CREDENTIAL_ALIAS = " env-alias ";

    expect(buildMetadataFields()).toEqual({ subscriber: { credential: { name: "env-alias" } } });
  });

  it("passes through idempotencyKey from usageMetadata", () => {
    const result = buildMetadataFields({ idempotencyKey: "custom-key-123" });
    expect(result.idempotencyKey).toBe("custom-key-123");
  });

  it("preserves retryNumber: 0 as a valid value", () => {
    const metadata: UsageMetadata = { retryNumber: 0 };
    const result = buildMetadataFields(metadata);
    expect(result.retryNumber).toBe(0);
  });

  it("omits undefined fields from result", () => {
    const metadata: UsageMetadata = { environment: "staging" };
    const result = buildMetadataFields(metadata);
    expect(result.environment).toBe("staging");
    expect(result.retryNumber).toBeUndefined();
    expect(result.region).toBeUndefined();
  });

  it("preserves existing fields alongside new ones", () => {
    const metadata: UsageMetadata = {
      traceId: "trace-001",
      taskType: "synthesis",
      agent: "recommender",
      retryNumber: 1,
      parentTransactionId: "txn-parent-001",
    };

    const result = buildMetadataFields(metadata);

    expect(result.traceId).toBe("trace-001");
    expect(result.taskType).toBe("synthesis");
    expect(result.agent).toBe("recommender");
    expect(result.retryNumber).toBe(1);
    expect(result.parentTransactionId).toBe("txn-parent-001");
  });

  it("sends the record without a per-call job id the metering API would reject", () => {
    const result = buildMetadataFields({ agenticJobId: "order #42", agenticJobType: "batch" });

    expect(result).not.toHaveProperty("agenticJobId");
    expect(result.agenticJobType).toBe("batch");
  });

  it("does not pair a rejected per-call job's descriptors with the context job", () => {
    const result = runWithJobContext({ agenticJobId: "ctx-job", agenticJobType: "batch" }, () =>
      buildMetadataFields({ agenticJobId: "order #42", agenticJobName: "call-name" }),
    );

    expect(result).toEqual({ agenticJobId: "ctx-job", agenticJobType: "batch" });
  });

  it.each([
    {
      source: "REVENIUM_AGENTIC_JOB_ID",
      build: () => {
        process.env.REVENIUM_AGENTIC_JOB_ID = "order #42";
        process.env.REVENIUM_AGENTIC_JOB_TYPE = "batch";
        return buildMetadataFields({});
      },
    },
    {
      source: "job context",
      build: () =>
        runWithJobContext({ agenticJobId: "order #42", agenticJobType: "batch" }, () =>
          buildMetadataFields({}),
        ),
    },
    {
      source: "job context with null usage metadata",
      build: () =>
        runWithJobContext({ agenticJobId: "order #42", agenticJobType: "batch" }, () =>
          buildMetadataFields(null as unknown as UsageMetadata),
        ),
    },
  ])("sends the record without a job id rejected from $source", ({ build }) => {
    jest.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(build()).toEqual({ agenticJobType: "batch" });
  });

  it("sends accepted job ids unchanged and drops one a character past the accepted length", () => {
    jest.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(buildMetadataFields({ agenticJobId: "loan-app_123.v2" }).agenticJobId).toBe(
      "loan-app_123.v2",
    );
    expect(buildMetadataFields({ agenticJobId: "a".repeat(255) }).agenticJobId).toBe(
      "a".repeat(255),
    );
    expect(buildMetadataFields({ agenticJobId: "a".repeat(256) })).not.toHaveProperty(
      "agenticJobId",
    );
  });
});

describe("buildMetadataFields call outcome fields", () => {
  it("sends the error code and the caller's billing skip with its reason", () => {
    const result = buildMetadataFields({
      errorCode: 429,
      billingSkipped: true,
      skipReason: "RATE_LIMITED",
    });

    expect(result).toMatchObject({
      errorCode: 429,
      billingSkipped: true,
      skipReason: "RATE_LIMITED",
    });
  });

  it.each([
    { field: "skipReason", metadata: { skipReason: "rate_limited" } },
    { field: "errorCode", metadata: { errorCode: 4.5 } },
    { field: "billingSkipped", metadata: { billingSkipped: "true" } },
  ])(
    "drops an invalid $field with one warning naming it and keeps the record",
    ({ field, metadata }) => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

      const result = buildMetadataFields({
        ...(metadata as unknown as UsageMetadata),
        traceId: "trace-1",
      });

      expect(result).not.toHaveProperty(field);
      expect(result.traceId).toBe("trace-1");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(field), { field });
    },
  );

  it("cuts an error reason to the 255 characters the backend stores", () => {
    const result = buildMetadataFields({ errorReason: "x".repeat(300) });

    expect(result.errorReason).toBe("x".repeat(255));
  });

  it.each(["", "   "])("leaves out the blank error reason %p", (errorReason) => {
    const result = buildMetadataFields({ errorReason, traceId: "trace-1" });

    expect(result).not.toHaveProperty("errorReason");
    expect(result.traceId).toBe("trace-1");
  });

  it("leaves out an error reason that is not a string", () => {
    const result = buildMetadataFields({
      errorReason: { message: "boom" },
      traceId: "trace-1",
    } as unknown as UsageMetadata);

    expect(result).not.toHaveProperty("errorReason");
    expect(result.traceId).toBe("trace-1");
  });
});

describe.each([
  { builder: "buildMetadataFields", build: buildMetadataFields },
  { builder: "resolveMultiAgentFields", build: resolveMultiAgentFields },
])("$builder agentVersion sources", ({ build }) => {
  afterEach(resetConfig);

  it("takes the per-call agentVersion over the client config and the environment", () => {
    process.env.REVENIUM_AGENT_VERSION = "env-1";
    setConfig(createReveniumConfig({ agentVersion: "config-1" }));

    expect(build({ agentVersion: "call-1" }).agentVersion).toBe("call-1");
  });

  it("takes the client config over the environment when the call sets none", () => {
    process.env.REVENIUM_AGENT_VERSION = "env-1";
    setConfig(createReveniumConfig({ agentVersion: "global-1" }));
    const scoped = createReveniumConfig({ agentVersion: "client-1" });

    expect(build({}).agentVersion).toBe("global-1");
    expect(runWithCallConfig(scoped, () => build({}).agentVersion)).toBe("client-1");
  });

  it("falls back to REVENIUM_AGENT_VERSION", () => {
    process.env.REVENIUM_AGENT_VERSION = "env-1";

    expect(build(undefined).agentVersion).toBe("env-1");
  });

  it("omits agentVersion when no source sets it", () => {
    expect(build({ squadId: "research-squad" })).not.toHaveProperty("agentVersion");
  });

  it("drops an agentVersion from REVENIUM_AGENT_VERSION past 64 characters with a warning", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    process.env.REVENIUM_AGENT_VERSION = "v".repeat(65);

    expect(build({})).not.toHaveProperty("agentVersion");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("agentVersion"), expect.anything());
  });

  it("leaves agentVersion out without a warning when REVENIUM_AGENT_VERSION is blank", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    process.env.REVENIUM_AGENT_VERSION = "";

    expect(build({})).not.toHaveProperty("agentVersion");
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("buildMetadataFields multi-agent fields", () => {
  it("forwards squadId, squadName, squadRole and agentVersion", () => {
    const result = buildMetadataFields({
      squadId: "research-squad",
      squadName: "Research Squad",
      squadRole: "planner",
      agentVersion: "2.1.238",
    });

    expect(result).toMatchObject({
      squadId: "research-squad",
      squadName: "Research Squad",
      squadRole: "planner",
      agentVersion: "2.1.238",
    });
  });

  it("sends only the multi-agent fields the caller set", () => {
    const result = buildMetadataFields({ squadId: "research-squad" });

    expect(result.squadId).toBe("research-squad");
    for (const field of ["squadName", "squadRole", "agentVersion"]) {
      expect(result).not.toHaveProperty(field);
    }
  });

  it.each([
    { field: "squadId", maxLength: 256 },
    { field: "squadName", maxLength: 256 },
    { field: "squadRole", maxLength: 256 },
    { field: "agentVersion", maxLength: 64 },
  ])(
    "sends a $maxLength-character $field and drops a longer one with a warning",
    ({ field, maxLength }) => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      const whole = "s".repeat(maxLength);

      expect(buildMetadataFields({ [field]: whole })[field]).toBe(whole);
      expect(warn).not.toHaveBeenCalled();

      const result = buildMetadataFields({
        [field]: "s".repeat(maxLength + 1),
        traceId: "trace-1",
      });

      expect(result).not.toHaveProperty(field);
      expect(result.traceId).toBe("trace-1");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(field), { field });
    },
  );

  it.each([
    { field: "squadId", value: { id: "research-squad" } },
    { field: "squadName", value: ["Research Squad"] },
    { field: "squadRole", value: "" },
    { field: "agentVersion", value: 2 },
    { field: "agentVersion", value: "" },
  ])("drops $field set to $value with a warning", ({ field, value }) => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    const result = buildMetadataFields({ [field]: value, traceId: "trace-1" });

    expect(result).not.toHaveProperty(field);
    expect(result.traceId).toBe("trace-1");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(field), { field });
  });
});

function expectSourceTransactionDropped(
  resolveLineageFields: (usageMetadata?: UsageMetadata) => Record<string, unknown>,
  value: unknown,
): void {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

  expect(resolveLineageFields({ sourceTransactionId: value } as UsageMetadata)).toEqual({});
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("sourceTransactionId"), {
    field: "sourceTransactionId",
  });
}

describe("resolveImageLineageFields", () => {
  it("sends a 100-character source transaction whole only through the image lineage fields", () => {
    const sourceTransactionId = "s".repeat(100);

    expect(resolveImageLineageFields({ sourceTransactionId })).toEqual({ sourceTransactionId });
    expect(buildMetadataFields({ sourceTransactionId })).not.toHaveProperty("sourceTransactionId");
  });

  it.each([
    { description: "empty", value: "" },
    { description: "longer than 100 characters", value: "s".repeat(101) },
    { description: "a number", value: 42 },
  ])("drops a source transaction that is $description with a warning", ({ value }) => {
    expectSourceTransactionDropped(resolveImageLineageFields, value);
  });
});

describe("resolveVideoLineageFields", () => {
  it("sends a 255-character source transaction whole", () => {
    const sourceTransactionId = "s".repeat(255);

    expect(resolveVideoLineageFields({ sourceTransactionId })).toEqual({ sourceTransactionId });
  });

  it.each([
    { description: "empty", value: "" },
    { description: "longer than 255 characters", value: "s".repeat(256) },
    { description: "a number", value: 42 },
  ])("drops a source transaction that is $description with a warning", ({ value }) => {
    expectSourceTransactionDropped(resolveVideoLineageFields, value);
  });

  it("resolves to no fields without usage metadata", () => {
    expect(resolveVideoLineageFields()).toEqual({});
  });
});

describe("withProviderError", () => {
  it("records the provider's message and status over the caller's error fields", () => {
    const error = Object.assign(new Error("Rate limit reached"), { status: 429 });

    expect(
      withProviderError({ traceId: "trace-1", errorReason: "mine", errorCode: 500 }, error),
    ).toEqual({ traceId: "trace-1", errorReason: "Rate limit reached", errorCode: 429 });
  });

  it("records only the reason when the error carries no status", () => {
    const fields = buildMetadataFields(withProviderError(undefined, new Error("socket hang up")));

    expect(fields).toEqual({ errorReason: "socket hang up" });
  });

  it("keeps the caller's error code when the error carries no status", () => {
    expect(withProviderError({ errorCode: 503 }, new Error("socket hang up"))).toEqual({
      errorReason: "socket hang up",
      errorCode: 503,
    });
  });

  it.each([
    ["a user abort", Object.assign(new Error("Request was aborted."), { name: "AbortError" })],
    ["a user abort that is not an Error", { name: "AbortError", message: "aborted" }],
    ["no error", undefined],
  ])("returns the caller's metadata unchanged for %s", (_label, error) => {
    const metadata = { traceId: "trace-1", errorCode: 503 };

    expect(withProviderError(metadata, error)).toBe(metadata);
  });

  it("recognises the SDK's abort error after a bundler renamed its class", () => {
    class MinifiedAbortError extends Error {}
    const metadata = { traceId: "trace-1" };
    const abort = new MinifiedAbortError("Request was aborted.");

    expect(withProviderError(metadata, abort)).toMatchObject({
      errorReason: "Request was aborted.",
    });
    expect(withProviderError(metadata, abort, MinifiedAbortError)).toBe(metadata);
  });

  it("never marks the call as skipped from billing", () => {
    const error = Object.assign(new Error("Rate limit reached"), { status: 429 });

    expect(buildMetadataFields(withProviderError({}, error))).not.toHaveProperty("billingSkipped");
  });
});

describe("resolveAgenticJobFields", () => {
  it("reads the job fields from the environment when nothing else is set", () => {
    process.env.REVENIUM_AGENTIC_JOB_ID = "env-job";
    process.env.REVENIUM_AGENTIC_JOB_NAME = "env-name";

    expect(resolveAgenticJobFields()).toEqual({
      agenticJobId: "env-job",
      agenticJobName: "env-name",
    });
  });

  it("prefers the job context over the environment", () => {
    process.env.REVENIUM_AGENTIC_JOB_ID = "env-job";

    const resolved = runWithJobContext({ agenticJobId: "context-job" }, () =>
      resolveAgenticJobFields(),
    );

    expect(resolved).toEqual({ agenticJobId: "context-job" });
  });

  it("prefers per-call metadata over the job context", () => {
    const resolved = runWithJobContext(
      { agenticJobId: "context-job", agenticJobType: "batch" },
      () => resolveAgenticJobFields({ agenticJobId: "call-job" }),
    );

    expect(resolved).toEqual({ agenticJobId: "call-job", agenticJobType: "batch" });
  });

  it("returns no fields when no source supplies one", () => {
    expect(resolveAgenticJobFields({ traceId: "trace-001" })).toEqual({});
  });

  it("drops an environment job id the metering API would reject and keeps its descriptors when no other source has a job id", () => {
    process.env.REVENIUM_AGENTIC_JOB_ID = "run 77";
    process.env.REVENIUM_AGENTIC_JOB_NAME = "env-name";

    expect(resolveAgenticJobFields()).toEqual({ agenticJobName: "env-name" });
    expect(
      runWithJobContext({ agenticJobId: "context-job" }, () => resolveAgenticJobFields()),
    ).toEqual({ agenticJobId: "context-job" });
  });

  it.each([
    {
      source: "REVENIUM_AGENTIC_JOB_ID",
      resolve: () => {
        process.env.REVENIUM_AGENTIC_JOB_ID = "order #42";
        return resolveAgenticJobFields();
      },
    },
    {
      source: "job context",
      resolve: () =>
        runWithJobContext({ agenticJobId: "order #42" }, () => resolveAgenticJobFields()),
    },
    {
      source: "usage metadata",
      resolve: () => resolveAgenticJobFields({ agenticJobId: "order #42" }),
    },
  ])("names the rejected job id and its source from $source", ({ source, resolve }) => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    resolve();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("[a-zA-Z0-9][a-zA-Z0-9._-]");
    expect(warn.mock.calls[0][1]).toEqual({ agenticJobId: "order #42", source });
  });

  it("truncates the rejected job id it names to the accepted length", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

    resolveAgenticJobFields({ agenticJobId: `${"a".repeat(300)} b` });

    expect(warn.mock.calls[0][1]).toEqual({
      agenticJobId: "a".repeat(255),
      source: "usage metadata",
    });
  });

  it("drops a job context id the metering API would reject and falls back to the environment", () => {
    process.env.REVENIUM_AGENTIC_JOB_ID = "env-job";

    const resolved = runWithJobContext({ agenticJobId: "run 77", agenticJobType: "batch" }, () =>
      resolveAgenticJobFields(),
    );

    expect(resolved).toEqual({ agenticJobId: "env-job" });
  });

  it("drops the per-call job descriptors alongside a rejected per-call id", () => {
    const resolved = runWithJobContext(
      { agenticJobId: "context-job", agenticJobType: "batch" },
      () => resolveAgenticJobFields({ agenticJobId: "run 77", agenticJobName: "call-name" }),
    );

    expect(resolved).toEqual({ agenticJobId: "context-job", agenticJobType: "batch" });
  });

  it("keeps the job context when a call passes the field with no value", () => {
    const fields = runWithJobContext({ agenticJobName: "context-name" }, () =>
      buildMetadataFields({ agenticJobName: undefined }),
    );

    expect(fields).toMatchObject({ agenticJobName: "context-name" });
  });
});

describe("mergeCollectedMetadata", () => {
  it("replaces the submitted job fields as a unit when the collection names another job", () => {
    expect(
      mergeCollectedMetadata(
        { agenticJobId: "job-a", agenticJobType: "batch", traceId: "trace-a" },
        { agenticJobId: "job-b" },
      ),
    ).toEqual({ agenticJobId: "job-b", traceId: "trace-a" });
  });

  it("keeps the submitted job and lets the collection override its other fields when the collection names no job", () => {
    expect(
      mergeCollectedMetadata(
        { agenticJobId: "job-a", agenticJobType: "batch", traceId: "trace-a" },
        { traceId: "trace-b" },
      ),
    ).toEqual({ agenticJobId: "job-a", agenticJobType: "batch", traceId: "trace-b" });
  });

  it("drops submitted job descriptors without an id when the collection runs inside a job", () => {
    const merged = runWithJobContext({ agenticJobId: "job-b" }, () =>
      mergeCollectedMetadata({ agenticJobType: "batch", traceId: "trace-a" }),
    );

    expect(merged).toEqual({ traceId: "trace-a" });
  });

  it("keeps submitted job descriptors without an id when the collection has no accepted job id", () => {
    process.env.REVENIUM_AGENTIC_JOB_ID = "order #42";

    expect(mergeCollectedMetadata({ agenticJobType: "batch" })).toEqual({
      agenticJobType: "batch",
    });
  });
});

describe("normalizeAgenticJobId", () => {
  it("accepts an id the metering API accepts", () => {
    expect(normalizeAgenticJobId("loan-app_123.v2", "usage metadata")).toBe("loan-app_123.v2");
  });

  it.each(["run 77", "job/123", "_run-1", "types", "conversion-funnel", "a".repeat(256)])(
    "drops %p",
    (jobId) => {
      expect(normalizeAgenticJobId(jobId, "usage metadata")).toBeUndefined();
    },
  );

  it.each([-1, 1e21, new Date(0)])(
    "drops the non-string id %p outside the format and names it",
    (jobId) => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

      expect(normalizeAgenticJobId(jobId as unknown as string, "usage metadata")).toBeUndefined();
      expect(warn.mock.calls[0][1]).toEqual({
        agenticJobId: String(jobId),
        source: "usage metadata",
      });
    },
  );

  it("returns undefined when no id is supplied", () => {
    expect(normalizeAgenticJobId(undefined, "usage metadata")).toBeUndefined();
  });
});
