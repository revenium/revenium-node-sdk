import {
  createReveniumConfig,
  createMockFetch,
  createHungFetch,
  useIsolatedReveniumEnvironment,
  captureFailure,
  createHeaderCheckingFetch,
  createRecordingLogger,
  keyWithInside,
  leakedKeyParts,
} from "../../helpers/fixtures";
import { DEFAULT_CONFIG, ENV_VARS } from "../../../src/_core/constants";
import type {
  JobAgent,
  JobOutcome,
  JobOutcomeAmendment,
  JobOutcomeRevisionEntry,
  JobOutcomeMetric,
  JobResource,
  JobROIResource,
  JobTimelineResource,
  ConversionFunnelResource,
  PagedResponse,
  BaselineResource,
  JobTypeEconomics,
  JobTypeEconomicsResource,
  OutcomeMetricEntry,
  PeriodFactEntry,
} from "../../../src/_core/types/jobs";
import type {
  JobFormula,
  JobFormulaInput,
  JobOutcomeTimelineEntry,
  JobTransactionsParams,
} from "../../../src";

type JobApiClient = typeof import("../../../src/_core/jobs/job-api-client");

let reportJobOutcome: typeof import("../../../src/_core/jobs/job-api-client").reportJobOutcome;
let listJobs: typeof import("../../../src/_core/jobs/job-api-client").listJobs;
let getJob: typeof import("../../../src/_core/jobs/job-api-client").getJob;
let getJobTypes: typeof import("../../../src/_core/jobs/job-api-client").getJobTypes;
let getJobROI: typeof import("../../../src/_core/jobs/job-api-client").getJobROI;
let getJobTransactions: typeof import("../../../src/_core/jobs/job-api-client").getJobTransactions;
let getConversionFunnel: typeof import("../../../src/_core/jobs/job-api-client").getConversionFunnel;
let amendJobOutcome: typeof import("../../../src/_core/jobs/job-api-client").amendJobOutcome;
let getJobOutcomeHistory: typeof import("../../../src/_core/jobs/job-api-client").getJobOutcomeHistory;
let listJobOutcomeMetrics: typeof import("../../../src/_core/jobs/job-api-client").listJobOutcomeMetrics;
let getJobOutcomeTimeline: typeof import("../../../src/_core/jobs/job-api-client").getJobOutcomeTimeline;
let client: JobApiClient;
let setConfig: typeof import("../../../src/_core/config/manager").setConfig;
let resetConfig: typeof import("../../../src/_core/config/manager").resetConfig;

const mockJobResource: JobResource = {
  id: "res-1",
  label: "Job job-123",
  resourceType: "JOB",
  agenticJobId: "job-123",
  source: "SDK",
  hasOutcome: true,
  executionStatus: "SUCCESS",
  outcomeType: "CONVERTED",
  outcomeValue: 99.5,
  outcomeCurrency: "USD",
};

const mockAgent: JobAgent = {
  id: "JMwX9g4",
  displayName: "Support Triage",
  telemetryKey: "support_triage_agent",
};

const validOutcome: JobOutcome = {
  executionStatus: "SUCCESS",
  outcomeType: "CONVERTED",
  outcomeValue: 99.5,
  outcomeCurrency: "USD",
};

const mockROI: JobROIResource = {
  agenticJobId: "job-123",
  agenticJobName: "test-job",
  agenticJobType: "SUPPORT",
  totalCost: 0.5,
  outcomeValue: 99.5,
  outcomeCurrency: "USD",
  roi: 198,
  executionStatus: "SUCCESS",
  outcomeType: "CONVERTED",
  hasOutcome: true,
  transactionCount: 3,
  inputTokens: 1000,
  outputTokens: 500,
  totalTokens: 1500,
};

const mockTimeline: JobTimelineResource = {
  transactions: [
    {
      transactionId: "txn-1",
      timestamp: "2026-03-17T10:00:00Z",
      model: "gpt-4",
      provider: "OpenAI",
      duration: 1200,
      cost: 0.15,
      inputTokens: 500,
      outputTokens: 200,
      totalTokens: 700,
      status: "SUCCESS",
    },
  ],
  hasMore: false,
  cursor: null,
};

const mockFunnel: ConversionFunnelResource = {
  totalJobs: 100,
  successfulJobs: 80,
  convertedJobs: 60,
  successRate: 0.8,
  conversionRate: 0.6,
};

const mockPagedJobs: PagedResponse<JobResource> = {
  content: [mockJobResource],
  page: { size: 20, totalElements: 1, totalPages: 1, number: 0 },
};

const originalFetch = global.fetch;

useIsolatedReveniumEnvironment();

beforeEach(async () => {
  jest.resetModules();
  const manager = await import("../../../src/_core/config/manager");
  client = await import("../../../src/_core/jobs/job-api-client");
  reportJobOutcome = client.reportJobOutcome;
  listJobs = client.listJobs;
  getJob = client.getJob;
  getJobTypes = client.getJobTypes;
  getJobROI = client.getJobROI;
  getJobTransactions = client.getJobTransactions;
  getConversionFunnel = client.getConversionFunnel;
  amendJobOutcome = client.amendJobOutcome;
  getJobOutcomeHistory = client.getJobOutcomeHistory;
  listJobOutcomeMetrics = client.listJobOutcomeMetrics;
  getJobOutcomeTimeline = client.getJobOutcomeTimeline;
  setConfig = manager.setConfig;
  resetConfig = manager.resetConfig;
});

afterEach(() => {
  global.fetch = originalFetch;
  resetConfig();
  jest.restoreAllMocks();
});

describe("reportJobOutcome", () => {
  it("sends POST and returns JobResource on success", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(mockJobResource),
    });
    global.fetch = mockFetch;

    const result = await reportJobOutcome("job-123", validOutcome);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toContain("/profitstream/v2/api/jobs/job-123/outcome");
    expect(url).toContain("teamId=team-1");
    expect(options.method).toBe("POST");
    expect(options.headers["x-api-key"]).toBe("hak_tenant_abc123xyz");
    expect(JSON.parse(options.body)).toEqual(validOutcome);
    expect(result).toEqual(mockJobResource);
  });

  it("returns the agent that created the reported job", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const jobWithAgent: JobResource = { ...mockJobResource, agent: mockAgent };
    global.fetch = createMockFetch({
      json: () => Promise.resolve(jobWithAgent),
    });

    const result = await reportJobOutcome("job-123", validOutcome);

    expect(result.agent).toEqual(mockAgent);
  });

  it("strips /meter/v2 from base URL", async () => {
    setConfig(
      createReveniumConfig({
        reveniumTeamId: "team-1",
        reveniumBaseUrl: "https://api.revenium.ai/meter/v2",
      }),
    );
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(mockJobResource),
    });
    global.fetch = mockFetch;

    await reportJobOutcome("job-123", validOutcome);

    const [url] = mockFetch.mock.calls[0];
    expect(url).toContain("https://api.revenium.ai/profitstream/");
    expect(url).not.toContain("/meter/v2/profitstream");
  });

  it("does not repeat the service prefix when the base already ends in /profitstream", async () => {
    setConfig(
      createReveniumConfig({
        reveniumTeamId: "team-1",
        reveniumBaseUrl: "https://api.revenium.ai/profitstream",
      }),
    );
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(mockJobResource),
    });
    global.fetch = mockFetch;

    await reportJobOutcome("job-123", validOutcome);

    const [url] = mockFetch.mock.calls[0];
    expect(url).toContain("https://api.revenium.ai/profitstream/v2/api/jobs/job-123/outcome");
    expect(url).not.toContain("/profitstream/profitstream");
  });

  it("uses teamId parameter over config teamId", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "config-team" }));
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(mockJobResource),
    });
    global.fetch = mockFetch;

    await reportJobOutcome("job-123", validOutcome, "param-team");

    const [url] = mockFetch.mock.calls[0];
    expect(url).toContain("teamId=param-team");
  });

  it("throws a configuration error when teamId is missing from both param and config", async () => {
    setConfig(createReveniumConfig());

    await expect(reportJobOutcome("job-123", validOutcome)).rejects.toMatchObject({
      name: "ConfigurationError",
      message: expect.stringContaining("teamId is required"),
    });
  });

  it("names the write key when no key is configured", async () => {
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await expect(reportJobOutcome("job-123", validOutcome, "team-1")).rejects.toThrow(
      `No Revenium API key for the Jobs API: set ${ENV_VARS.WRITE_API_KEY} to a write key (rev_sk_)`,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("sends the write key instead of the metering key", async () => {
    setConfig(
      createReveniumConfig({
        reveniumApiKey: "rev_mk_metering",
        reveniumWriteApiKey: "rev_sk_write",
        reveniumTeamId: "team-1",
      }),
    );
    const mockFetch = createMockFetch({ json: () => Promise.resolve(mockJobResource) });
    global.fetch = mockFetch;

    await reportJobOutcome("job-123", validOutcome);

    expect(mockFetch.mock.calls[0][1].headers["x-api-key"]).toBe("rev_sk_write");
  });

  it("refuses a metering key before calling the API", async () => {
    setConfig(
      createReveniumConfig({ reveniumApiKey: "rev_mk_metering", reveniumTeamId: "team-1" }),
    );
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await expect(reportJobOutcome("job-123", validOutcome)).rejects.toThrow(
      `The Jobs API refuses metering keys (rev_mk_): set ${ENV_VARS.WRITE_API_KEY}`,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("reads the write key, team and base URL from the environment without an initialized provider", async () => {
    process.env[ENV_VARS.REVENIUM_API_KEY] = "rev_mk_metering";
    process.env[ENV_VARS.WRITE_API_KEY] = "rev_sk_write";
    process.env[ENV_VARS.TEAM_ID] = "env-team";
    process.env[ENV_VARS.REVENIUM_BASE_URL] = "https://api.example.test";
    const mockFetch = createMockFetch({ json: () => Promise.resolve(mockJobResource) });
    global.fetch = mockFetch;

    await reportJobOutcome("job-123", validOutcome);

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toContain("https://api.example.test/profitstream/v2/api/jobs/job-123/outcome");
    expect(url).toContain("teamId=env-team");
    expect(options.headers["x-api-key"]).toBe("rev_sk_write");
  });

  it("does not send the environment write key for a provider configured with another organization's key", async () => {
    process.env[ENV_VARS.REVENIUM_API_KEY] = "rev_mk_env_org";
    process.env[ENV_VARS.WRITE_API_KEY] = "rev_sk_env_org";
    setConfig(createReveniumConfig({ reveniumApiKey: "hak_other_org", reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({ json: () => Promise.resolve(mockJobResource) });
    global.fetch = mockFetch;

    await reportJobOutcome("job-123", validOutcome);

    expect(mockFetch.mock.calls[0][1].headers["x-api-key"]).toBe("hak_other_org");
  });

  it("does not send an environment write key without a matching environment metering key", async () => {
    process.env[ENV_VARS.WRITE_API_KEY] = "rev_sk_env_org";
    setConfig(createReveniumConfig({ reveniumApiKey: "hak_other_org", reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({ json: () => Promise.resolve(mockJobResource) });
    global.fetch = mockFetch;

    await reportJobOutcome("job-123", validOutcome);

    expect(mockFetch.mock.calls[0][1].headers["x-api-key"]).toBe("hak_other_org");
  });

  it("does not send the environment team for a provider configured with another organization's key", async () => {
    process.env[ENV_VARS.REVENIUM_API_KEY] = "rev_mk_env_org";
    process.env[ENV_VARS.TEAM_ID] = "env-team";
    setConfig(
      createReveniumConfig({
        reveniumApiKey: "hak_other_org",
        reveniumWriteApiKey: "rev_sk_other",
      }),
    );
    const mockFetch = createMockFetch();
    global.fetch = mockFetch;

    await expect(reportJobOutcome("job-123", validOutcome)).rejects.toThrow("teamId is required");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("treats an empty environment write key as unset", async () => {
    process.env[ENV_VARS.WRITE_API_KEY] = "";
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({ json: () => Promise.resolve(mockJobResource) });
    global.fetch = mockFetch;

    await reportJobOutcome("job-123", validOutcome);

    expect(mockFetch.mock.calls[0][1].headers["x-api-key"]).toBe("hak_tenant_abc123xyz");
  });

  it("warns and returns gracefully on 409 Conflict", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const warnSpy = jest.spyOn(console, "warn").mockImplementation();
    global.fetch = createMockFetch({
      ok: false,
      status: 409,
      statusText: "Conflict",
      json: () => Promise.resolve(mockJobResource),
    });

    const result = await reportJobOutcome("job-123", validOutcome);

    expect(result).toEqual(mockJobResource);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Job outcome already reported for job job-123"),
    );
    warnSpy.mockRestore();
  });

  it("returns fallback on 409 with invalid JSON body", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const warnSpy = jest.spyOn(console, "warn").mockImplementation();
    global.fetch = createMockFetch({
      ok: false,
      status: 409,
      statusText: "Conflict",
      json: () => Promise.reject(new SyntaxError("Unexpected end of JSON input")),
    });

    const result = await reportJobOutcome("job-123", validOutcome);

    expect(result.agenticJobId).toBe("job-123");
    expect(result.hasOutcome).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Job outcome already reported for job job-123"),
    );
    warnSpy.mockRestore();
  });

  it("throws with clear message on 404 Not Found", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({
      ok: false,
      status: 404,
      statusText: "Not Found",
    });

    await expect(reportJobOutcome("job-123", validOutcome)).rejects.toThrow("404");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("throws on terminal HTTP error without retry", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
    });

    await expect(reportJobOutcome("job-123", validOutcome)).rejects.toThrow("401");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("sends Idempotency-Key header", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(mockJobResource),
    });
    global.fetch = mockFetch;

    await reportJobOutcome("job-123", validOutcome);

    const headers = mockFetch.mock.calls[0][1].headers;
    expect(headers["Idempotency-Key"]).toBeDefined();
    expect(headers["Idempotency-Key"].length).toBeGreaterThan(0);
  });

  it("retries on 503 with stable Idempotency-Key", async () => {
    jest.useFakeTimers();
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    let callCount = 0;
    global.fetch = jest.fn(() => {
      callCount++;
      if (callCount === 1) {
        return Promise.resolve({
          ok: false,
          status: 503,
          statusText: "Service Unavailable",
          text: () => Promise.resolve(""),
          headers: { get: () => null },
        } as unknown as Response);
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        statusText: "OK",
        json: () => Promise.resolve(mockJobResource),
        headers: { get: () => null },
      } as unknown as Response);
    });

    const promise = reportJobOutcome("job-123", validOutcome);

    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
      jest.advanceTimersByTime(10_000);
      await Promise.resolve();
    }

    await promise;
    expect(callCount).toBe(2);

    const key1 = (global.fetch as jest.Mock).mock.calls[0][1].headers["Idempotency-Key"];
    const key2 = (global.fetch as jest.Mock).mock.calls[1][1].headers["Idempotency-Key"];
    expect(key1).toBe(key2);
    jest.useRealTimers();
  });
});

describe("listJobs", () => {
  it("returns paged response on success", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(mockPagedJobs),
    });
    global.fetch = mockFetch;

    const result = await listJobs();

    expect(result).toEqual(mockPagedJobs);
    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toMatch(/\/profitstream\/v2\/api\/jobs\?teamId=team-1$/);
    expect(options.method).toBe("GET");
  });

  it("includes filter params in URL", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(mockPagedJobs),
    });
    global.fetch = mockFetch;

    await listJobs({ type: "SUPPORT", executionStatus: "SUCCESS", page: 0, size: 10 });

    const [url] = mockFetch.mock.calls[0];
    expect(url).toContain("type=SUPPORT");
    expect(url).toContain("executionStatus=SUCCESS");
    expect(url).toContain("page=0");
    expect(url).toContain("size=10");
  });

  it("normalizes Spring HATEOAS _embedded response", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const hateoasResponse = {
      _embedded: { jobResourceList: [mockJobResource] },
      page: { size: 20, totalElements: 1, totalPages: 1, number: 0 },
    };
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(hateoasResponse),
    });
    global.fetch = mockFetch;

    const result = await listJobs();

    expect(result.content).toEqual([mockJobResource]);
    expect(result.page.totalElements).toBe(1);
  });

  it("returns the agent of each listed job", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const hateoasResponse = {
      _embedded: { jobResourceList: [{ ...mockJobResource, agent: mockAgent }] },
      page: { size: 20, totalElements: 1, totalPages: 1, number: 0 },
    };
    global.fetch = createMockFetch({
      json: () => Promise.resolve(hateoasResponse),
    });

    const result = await listJobs();

    expect(result.content[0].agent?.telemetryKey).toBe("support_triage_agent");
  });

  it("returns empty content when response has no items", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const emptyResponse = {
      page: { size: 20, totalElements: 0, totalPages: 0, number: 0 },
    };
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(emptyResponse),
    });
    global.fetch = mockFetch;

    const result = await listJobs();

    expect(result.content).toEqual([]);
    expect(result.page.totalElements).toBe(0);
  });

  it("throws when teamId is missing", async () => {
    setConfig(createReveniumConfig());

    await expect(listJobs()).rejects.toThrow("teamId is required");
  });

  it("throws on 404", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({ ok: false, status: 404, statusText: "Not Found" });

    await expect(listJobs()).rejects.toThrow("not found");
  });
});

describe("getJob", () => {
  it("returns JobResource on success", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(mockJobResource),
    });
    global.fetch = mockFetch;

    const result = await getJob("job-123");

    expect(result).toEqual(mockJobResource);
    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toContain("/profitstream/v2/api/jobs/job-123");
    expect(url).toContain("teamId=team-1");
    expect(options.method).toBe("GET");
  });

  it("returns the agent that created the job", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const jobWithAgent: JobResource = { ...mockJobResource, agent: mockAgent };
    global.fetch = createMockFetch({
      json: () => Promise.resolve(jobWithAgent),
    });

    const result = await getJob("job-123");

    expect(result.agent?.telemetryKey).toBe("support_triage_agent");
  });

  it("returns a null agent for a job with no recorded agent", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const jobWithoutAgent: JobResource = { ...mockJobResource, source: "API", agent: null };
    global.fetch = createMockFetch({
      json: () => Promise.resolve(jobWithoutAgent),
    });

    const result = await getJob("job-123");

    expect(result.agent).toBeNull();
  });

  it("throws when teamId is missing", async () => {
    setConfig(createReveniumConfig());

    await expect(getJob("job-123")).rejects.toThrow("teamId is required");
  });

  it("throws on 404", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({ ok: false, status: 404, statusText: "Not Found" });

    await expect(getJob("job-123")).rejects.toThrow("not found");
  });
});

describe("getJobTypes", () => {
  it("returns string array on success", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const types = ["SUPPORT", "SALES", "ONBOARDING"];
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(types),
    });
    global.fetch = mockFetch;

    const result = await getJobTypes();

    expect(result).toEqual(types);
    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toContain("/profitstream/v2/api/jobs/types");
    expect(options.method).toBe("GET");
  });

  it("throws when teamId is missing", async () => {
    setConfig(createReveniumConfig());

    await expect(getJobTypes()).rejects.toThrow("teamId is required");
  });

  it("throws on 404", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({ ok: false, status: 404, statusText: "Not Found" });

    await expect(getJobTypes()).rejects.toThrow("not found");
  });
});

describe("getJobROI", () => {
  it("returns JobROIResource on success", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(mockROI),
    });
    global.fetch = mockFetch;

    const result = await getJobROI("job-123");

    expect(result).toEqual(mockROI);
    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toContain("/profitstream/v2/api/jobs/job-123/roi");
    expect(url).toContain("teamId=team-1");
    expect(options.method).toBe("GET");
  });

  it("throws when teamId is missing", async () => {
    setConfig(createReveniumConfig());

    await expect(getJobROI("job-123")).rejects.toThrow("teamId is required");
  });

  it("throws on 404", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({ ok: false, status: 404, statusText: "Not Found" });

    await expect(getJobROI("job-123")).rejects.toThrow("not found");
  });
});

describe("getJobTransactions", () => {
  it("returns JobTimelineResource on success", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(mockTimeline),
    });
    global.fetch = mockFetch;

    const result = await getJobTransactions("job-123");

    expect(result).toEqual(mockTimeline);
    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toContain("/profitstream/v2/api/jobs/job-123/transactions");
    expect(url).toContain("teamId=team-1");
    expect(options.method).toBe("GET");
  });

  it("throws when teamId is missing", async () => {
    setConfig(createReveniumConfig());

    await expect(getJobTransactions("job-123")).rejects.toThrow("teamId is required");
  });

  it("throws on 404", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({ ok: false, status: 404, statusText: "Not Found" });

    await expect(getJobTransactions("job-123")).rejects.toThrow("not found");
  });

  it("sends cursor and size as query parameters only when they are given", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({ json: () => Promise.resolve(mockTimeline) });
    global.fetch = mockFetch;

    const params: JobTransactionsParams = { cursor: "abc", size: 50 };

    await getJobTransactions("job-123");
    await getJobTransactions("job-123", undefined, params);

    const [[firstPageUrl], [nextPageUrl]] = mockFetch.mock.calls;
    expect(firstPageUrl).toMatch(
      /\/profitstream\/v2\/api\/jobs\/job-123\/transactions\?teamId=team-1$/,
    );
    expect(nextPageUrl).toContain("cursor=abc");
    expect(nextPageUrl).toContain("size=50");
  });

  it("sends an opaque cursor unchanged, only URI-encoded", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({ json: () => Promise.resolve(mockTimeline) });
    global.fetch = mockFetch;

    await getJobTransactions("job-123", undefined, { cursor: "MTc2|ab+/=" });

    const [url] = mockFetch.mock.calls[0];
    expect(new URL(url).searchParams.get("cursor")).toBe("MTc2|ab+/=");
  });

  it("returns hasMore false and cursor null when an older platform omits both", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const legacyPage = { transactions: mockTimeline.transactions, totalCount: 1 };
    global.fetch = createMockFetch({ jsonBody: legacyPage });

    const result = await getJobTransactions("job-123");

    expect(result).toEqual({ ...legacyPage, hasMore: false, cursor: null });
  });

  it("walks every page of a 2,500-transaction job by following hasMore and cursor", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const storedTransactionIds = Array.from({ length: 2500 }, (_, index) => `txn-${index}`);
    const serverPageSize = 1000;
    const fakeServer = createMockFetch().mockImplementation((requestUrl: string) => {
      const offset = Number(new URL(requestUrl).searchParams.get("cursor") ?? 0);
      const nextOffset = offset + serverPageSize;
      const hasMore = nextOffset < storedTransactionIds.length;
      const page: JobTimelineResource = {
        transactions: storedTransactionIds
          .slice(offset, nextOffset)
          .map((transactionId) => ({ transactionId, timestamp: "2026-03-17T10:00:00Z" })),
        hasMore,
        cursor: hasMore ? String(nextOffset) : null,
      };
      return createMockFetch({ jsonBody: page })();
    });
    global.fetch = fakeServer;

    const pageLimit = 5;
    const responses: JobTimelineResource[] = [];
    let cursor: string | undefined;
    let response: JobTimelineResource;
    do {
      response = await getJobTransactions("job-123", undefined, { cursor });
      responses.push(response);
      cursor = response.cursor ?? undefined;
    } while (response.hasMore && responses.length < pageLimit);

    const receivedIds = new Set(
      responses.flatMap((page) => page.transactions.map((event) => event.transactionId)),
    );
    expect(receivedIds.size).toBe(2500);
    expect(fakeServer).toHaveBeenCalledTimes(3);
    const requestedUrls = fakeServer.mock.calls.map(([requestUrl]) => requestUrl);
    expect(requestedUrls[0]).not.toContain("cursor=");
    expect(new URL(requestedUrls[1]).searchParams.get("cursor")).toBe(responses[0].cursor);
    expect(new URL(requestedUrls[2]).searchParams.get("cursor")).toBe(responses[1].cursor);
    expect(responses[2]).toMatchObject({ hasMore: false, cursor: null });
  });
});

describe("getConversionFunnel", () => {
  it("returns ConversionFunnelResource on success", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(mockFunnel),
    });
    global.fetch = mockFetch;

    const result = await getConversionFunnel();

    expect(result).toEqual(mockFunnel);
    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toContain("/profitstream/v2/api/jobs/conversion-funnel");
    expect(url).toContain("teamId=team-1");
    expect(options.method).toBe("GET");
  });

  it("includes filter params in URL", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(mockFunnel),
    });
    global.fetch = mockFetch;

    await getConversionFunnel({
      startDate: "2026-01-01",
      endDate: "2026-03-17",
      jobType: "SUPPORT",
    });

    const [url] = mockFetch.mock.calls[0];
    expect(url).toContain("startDate=2026-01-01");
    expect(url).toContain("endDate=2026-03-17");
    expect(url).toContain("jobType=SUPPORT");
  });

  it("throws when teamId is missing", async () => {
    setConfig(createReveniumConfig());

    await expect(getConversionFunnel()).rejects.toThrow("teamId is required");
  });

  it("throws on 404", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({ ok: false, status: 404, statusText: "Not Found" });

    await expect(getConversionFunnel()).rejects.toThrow("not found");
  });
});

describe("reportJobOutcome structured 409", () => {
  it("throws OutcomeAlreadyReportedError when 409 body has guidance", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const warnSpy = jest.spyOn(console, "warn").mockImplementation();
    const structured409 = {
      status: 409,
      error: "Conflict",
      message: "Outcome already reported",
      details: {
        guidance: "Use PATCH /v2/api/jobs/job-123/outcome to update",
        reportedAt: "2026-06-10T12:00:00Z",
        updateCount: "2",
      },
    };
    global.fetch = createMockFetch({
      ok: false,
      status: 409,
      statusText: "Conflict",
      json: () => Promise.resolve(structured409),
    });

    try {
      await reportJobOutcome("job-123", validOutcome);
      fail("Expected OutcomeAlreadyReportedError");
    } catch (err: unknown) {
      const typed = err as { name: string; jobId: string; reportedAt: string; updateCount: number };
      expect(typed.name).toBe("OutcomeAlreadyReportedError");
      expect(typed.jobId).toBe("job-123");
      expect(typed.reportedAt).toBe("2026-06-10T12:00:00Z");
      expect(typed.updateCount).toBe(2);
    }
    warnSpy.mockRestore();
  });

  it("returns fallback when 409 body has no guidance (legacy backend)", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const warnSpy = jest.spyOn(console, "warn").mockImplementation();
    const legacyBody = { id: "res-old", agenticJobId: "job-123", hasOutcome: true };
    global.fetch = createMockFetch({
      ok: false,
      status: 409,
      statusText: "Conflict",
      json: () => Promise.resolve(legacyBody),
    });

    const result = await reportJobOutcome("job-123", validOutcome);

    expect(result).toEqual(legacyBody);
    warnSpy.mockRestore();
  });
});

describe("amendJobOutcome", () => {
  const validAmendment: JobOutcomeAmendment = {
    reason: "Customer churned after initial conversion",
    executionStatus: "FAILED",
  };

  it("sends PATCH and returns JobResource on success", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const updatedJob = { ...mockJobResource, executionStatus: "FAILED", outcomeUpdateCount: 1 };
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(updatedJob),
    });
    global.fetch = mockFetch;

    const result = await amendJobOutcome("job-123", validAmendment);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toContain("/profitstream/v2/api/jobs/job-123/outcome");
    expect(url).toContain("teamId=team-1");
    expect(options.method).toBe("PATCH");
    expect(JSON.parse(options.body)).toEqual(validAmendment);
    expect(result).toEqual(updatedJob);
  });

  it("returns the agent that created the amended job", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const amendedJob: JobResource = { ...mockJobResource, agent: mockAgent, outcomeUpdateCount: 1 };
    global.fetch = createMockFetch({
      json: () => Promise.resolve(amendedJob),
    });

    const result = await amendJobOutcome("job-123", validAmendment);

    expect(result.agent).toEqual(mockAgent);
  });

  it("sends an amendment without a reason, with outcome reason, metrics and expected version", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({ jsonBody: { ...mockJobResource, entityVersion: 3 } });
    global.fetch = mockFetch;
    const amendment: JobOutcomeAmendment = {
      outcomeType: "UNSUCCESSFUL",
      outcomeReason: "Loan denied by underwriting",
      expectedEntityVersion: 2,
      metrics: [{ key: "hours_saved", value: 1.5, reason: "Timesheet correction" }],
    };

    const result = await amendJobOutcome("job-123", amendment);

    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual(amendment);
    expect(result.entityVersion).toBe(3);
  });

  it("throws OutcomeNotReportedError on 422", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({
      ok: false,
      status: 422,
      statusText: "Unprocessable Entity",
      text: () => Promise.resolve("Cannot update outcome that has not been reported yet"),
    });

    try {
      await amendJobOutcome("job-123", validAmendment);
      fail("Expected OutcomeNotReportedError");
    } catch (err: unknown) {
      expect((err as Error).name).toBe("OutcomeNotReportedError");
    }
  });

  it("throws OutcomeAmendConflictError on 409", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({
      ok: false,
      status: 409,
      statusText: "Conflict",
      text: () => Promise.resolve("Outcome was updated concurrently"),
    });

    try {
      await amendJobOutcome("job-123", validAmendment);
      fail("Expected OutcomeAmendConflictError");
    } catch (err: unknown) {
      expect((err as Error).name).toBe("OutcomeAmendConflictError");
    }
  });
});

describe("getJobOutcomeHistory", () => {
  it("returns ordered revision entries", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockHistory: JobOutcomeRevisionEntry[] = [
      {
        sequence: 1,
        executionStatus: "SUCCESS",
        outcomeType: "CONVERTED",
        outcomeValue: 99.5,
        outcomeCurrency: "USD",
        outcomeMetadata: null,
        reportedBy: "sdk",
        reportedAt: "2026-06-10T12:00:00Z",
        reason: null,
      },
      {
        sequence: 2,
        executionStatus: "FAILED",
        outcomeType: "CONVERTED",
        outcomeValue: 0,
        outcomeCurrency: "USD",
        outcomeMetadata: null,
        reportedBy: "crm",
        reportedAt: "2026-06-11T08:00:00Z",
        reason: "Customer churned",
      },
    ];
    const mockFetch = createMockFetch({
      json: () => Promise.resolve(mockHistory),
    });
    global.fetch = mockFetch;

    const result = await getJobOutcomeHistory("job-123");

    expect(result).toHaveLength(2);
    expect(result[0].sequence).toBe(1);
    expect(result[1].sequence).toBe(2);
    expect(result[0].reason).toBeNull();
    expect(result[1].reason).toBe("Customer churned");
    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toContain("/profitstream/v2/api/jobs/job-123/outcome/history");
    expect(options.method).toBe("GET");
  });

  it("throws on 404", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({ ok: false, status: 404, statusText: "Not Found" });

    await expect(getJobOutcomeHistory("job-123")).rejects.toThrow("not found");
  });
});

describe("listJobOutcomeMetrics", () => {
  const baseUrlVariables = [ENV_VARS.REVENIUM_BASE_URL, ENV_VARS.REVENIUM_BASE_URL_ALT];
  const originalBaseUrls = baseUrlVariables.map((name) => process.env[name]);

  beforeEach(() => {
    baseUrlVariables.forEach((name) => delete process.env[name]);
  });

  afterEach(() => {
    baseUrlVariables.forEach((name, index) => {
      const original = originalBaseUrls[index];
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
    jest.useRealTimers();
  });

  it("requests the job's outcome metrics with page, size and teamId", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({ jsonBody: {} });
    global.fetch = mockFetch;

    await listJobOutcomeMetrics("job 1/a", { page: 1, size: 50 });

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toMatch(
      /\/profitstream\/v2\/api\/jobs\/job%201%2Fa\/outcome\/metrics\?page=1&size=50&teamId=team-1$/,
    );
    expect(options.method).toBe("GET");
    expect(options.headers["x-api-key"]).toBe(createReveniumConfig().reveniumApiKey);
  });

  it("omits page and size when not given", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({ jsonBody: {} });
    global.fetch = mockFetch;

    await listJobOutcomeMetrics("job-123");
    await listJobOutcomeMetrics("job-123", { teamId: "other" });

    const [defaultUrl] = mockFetch.mock.calls[0];
    const [overrideUrl] = mockFetch.mock.calls[1];
    expect(defaultUrl).toMatch(/\/jobs\/job-123\/outcome\/metrics\?teamId=team-1$/);
    expect(overrideUrl).toMatch(/\/jobs\/job-123\/outcome\/metrics\?teamId=other$/);
  });

  it("unwraps the Spring _embedded page", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const corrected: JobOutcomeMetric = {
      key: "tickets_resolved",
      value: 500,
      provenance: "MEASURED",
      recordedBy: "sdk",
      source: "SDK",
      reason: null,
      recordedAt: "2026-12-10T12:00:00Z",
      active: false,
    };
    const correction: JobOutcomeMetric = {
      ...corrected,
      value: 600,
      reason: "recount",
      recordedAt: "2026-12-11T08:00:00Z",
      active: true,
    };
    const page = { size: 100, totalElements: 2, totalPages: 1, number: 0 };
    global.fetch = createMockFetch({
      jsonBody: { _embedded: { jobOutcomeMetricResourceList: [corrected, correction] }, page },
    });

    const result = await listJobOutcomeMetrics("job-123");

    expect(result.content).toEqual([corrected, correction]);
    expect(result.page).toEqual(page);
  });

  it("returns an empty page when the job has no values", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({
      jsonBody: { page: { size: 100, totalElements: 0, totalPages: 0, number: 0 } },
    });

    const result = await listJobOutcomeMetrics("job-123");

    expect(result.content).toEqual([]);
  });

  it("sends the apiKey given instead of the configured key", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({ jsonBody: {} });
    global.fetch = mockFetch;

    await listJobOutcomeMetrics("job-123");
    await listJobOutcomeMetrics("job-123", { apiKey: "rev_rk_read" });

    expect(mockFetch.mock.calls[0][1].headers["x-api-key"]).toBe(
      createReveniumConfig().reveniumApiKey,
    );
    expect(mockFetch.mock.calls[1][1].headers["x-api-key"]).toBe("rev_rk_read");
    expect(mockFetch.mock.calls[1][0]).toMatch(/\/outcome\/metrics\?teamId=team-1$/);
  });

  it("reads with the apiKey given when Revenium is not configured", async () => {
    const mockFetch = createMockFetch({ jsonBody: {} });
    global.fetch = mockFetch;

    await listJobOutcomeMetrics("job-123", { teamId: "team-1", apiKey: "rev_rk_read" });

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toBe(
      "https://api.revenium.ai/profitstream/v2/api/jobs/job-123/outcome/metrics?teamId=team-1",
    );
    expect(options.headers["x-api-key"]).toBe("rev_rk_read");
  });

  it("reads from the environment base URL when Revenium is not configured", async () => {
    process.env[ENV_VARS.REVENIUM_BASE_URL] = "https://api.dev.revenium.ai/meter";
    const mockFetch = createMockFetch({ jsonBody: {} });
    global.fetch = mockFetch;

    await listJobOutcomeMetrics("job-123", { teamId: "team-1", apiKey: "rev_rk_read" });

    expect(mockFetch.mock.calls[0][0]).toBe(
      "https://api.dev.revenium.ai/profitstream/v2/api/jobs/job-123/outcome/metrics?teamId=team-1",
    );
  });

  it("is exported from the package root", async () => {
    const packageRoot = await import("../../../src");

    expect(packageRoot.listJobOutcomeMetrics).toBeInstanceOf(Function);
    expect(packageRoot.listJobOutcomeMetrics).toBe(listJobOutcomeMetrics);
  });

  it("names the key scope first on 403", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const body = { status: 403, error: "Forbidden" };
    global.fetch = createMockFetch({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      jsonBody: body,
    });

    const error = await listJobOutcomeMetrics("job-123").catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "ReveniumApiError",
      statusCode: 403,
      responseBody: JSON.stringify(body),
    });
    expect((error as Error).message).toMatch(
      /^Failed to list outcome metrics for job-123: 403 Forbidden\. The API key needs read or write scope/,
    );
  });

  it("keeps the 403 status and scope guidance when the body cannot be read", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      text: () => Promise.reject(new Error("socket hang up")),
    });

    const error = await listJobOutcomeMetrics("job-123").catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "ReveniumApiError",
      statusCode: 403,
      responseBody: undefined,
    });
    expect((error as Error).message).toMatch(/The API key needs read or write scope/);
  });

  it("rejects every non-2xx response with ReveniumApiError carrying the status", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      jsonBody: { error: "invalid key" },
    });

    const error = await listJobOutcomeMetrics("job-123").catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "ReveniumApiError",
      statusCode: 401,
      responseBody: JSON.stringify({ error: "invalid key" }),
      message: "Failed to list outcome metrics for job-123: 401 Unauthorized",
    });
  });

  it("throws on 404", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({ ok: false, status: 404, statusText: "Not Found" });
    global.fetch = mockFetch;

    const error = await listJobOutcomeMetrics("job-123").catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "ReveniumApiError",
      statusCode: 404,
      message: "Failed to list outcome metrics for job-123: not found",
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("aborts a read Revenium never answers at the API timeout", async () => {
    jest.useFakeTimers();
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createHungFetch();

    const pending = listJobOutcomeMetrics("job-123").catch((caught: unknown) => caught);
    await jest.advanceTimersByTimeAsync(DEFAULT_CONFIG.API_TIMEOUT);

    expect(await pending).toMatchObject({ name: "AbortError" });
  });
});

describe("getJobOutcomeTimeline", () => {
  const unitsInput: JobFormulaInput = {
    name: "units",
    value: 600,
    unit: "loans",
    provenance: "MEASURED",
  };
  const expectedValueFormula: JobFormula = {
    expression: "units × value per unit",
    inputs: [unitsInput, { name: "valuePerUnit", value: 2, unit: "USD", provenance: "DECLARED" }],
    baselineVersion: 2,
  };
  const supersededEntry: JobOutcomeTimelineEntry = {
    timestamp: "2026-12-10T12:00:00Z",
    key: "units",
    value: 500,
    provenance: "MEASURED",
    recordedBy: "sdk",
    reason: null,
    source: "SDK",
    derived: false,
    superseded: true,
    formula: null,
  };
  const mockTimelineEntries: JobOutcomeTimelineEntry[] = [
    supersededEntry,
    {
      ...supersededEntry,
      timestamp: "2026-12-11T08:00:00Z",
      value: 600,
      reason: "recount",
      superseded: false,
    },
    {
      timestamp: "2026-12-11T08:00:00Z",
      key: "expected_value",
      value: 1200,
      provenance: "DERIVED",
      recordedBy: "revenium",
      reason: null,
      source: "job_type",
      derived: true,
      superseded: false,
      formula: expectedValueFormula,
    },
    {
      timestamp: "2026-12-11T08:00:00Z",
      key: "time_saved_minutes",
      value: 9000,
      provenance: "DERIVED",
      recordedBy: "revenium",
      reason: null,
      source: "pre_ai_baseline",
      derived: true,
      superseded: false,
      formula: {
        expression: "units × baseline minutes per unit",
        inputs: [
          unitsInput,
          {
            name: "baselineMinutesPerUnit",
            value: 15,
            unit: "minutes",
            provenance: "CUSTOMER_DECLARED",
          },
        ],
        baselineVersion: 2,
      },
    },
  ];

  it("requests the job's outcome timeline with teamId", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({ jsonBody: [] });
    global.fetch = mockFetch;

    await getJobOutcomeTimeline("job 1/a");

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toMatch(
      /\/profitstream\/v2\/api\/jobs\/job%201%2Fa\/outcome\/timeline\?teamId=team-1$/,
    );
    expect(options.method).toBe("GET");
    expect(options.headers["x-api-key"]).toBe(createReveniumConfig().reveniumApiKey);
  });

  it("returns the timeline body unchanged", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({ jsonBody: mockTimelineEntries });

    const result = await getJobOutcomeTimeline("job-123");

    expect(result).toEqual(mockTimelineEntries);
  });

  it("returns an empty timeline when the job has no values", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({ jsonBody: [] });

    const result = await getJobOutcomeTimeline("job-123");

    expect(result).toEqual([]);
  });

  it("sends the apiKey and teamId given", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({ jsonBody: [] });
    global.fetch = mockFetch;

    await getJobOutcomeTimeline("job-123", { teamId: "other", apiKey: "rev_rk_read" });

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toMatch(/\/jobs\/job-123\/outcome\/timeline\?teamId=other$/);
    expect(options.headers["x-api-key"]).toBe("rev_rk_read");
  });

  it("is exported from the package root", async () => {
    const packageRoot = await import("../../../src");

    expect(packageRoot.getJobOutcomeTimeline).toBeInstanceOf(Function);
    expect(packageRoot.getJobOutcomeTimeline).toBe(getJobOutcomeTimeline);
  });

  it("names the key scope first on 403", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const body = { status: 403, error: "Forbidden" };
    global.fetch = createMockFetch({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      jsonBody: body,
    });

    const error = await getJobOutcomeTimeline("job-123").catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "ReveniumApiError",
      statusCode: 403,
      responseBody: JSON.stringify(body),
    });
    expect((error as Error).message).toMatch(
      /^Failed to get outcome timeline for job-123: 403 Forbidden\. The API key needs read or write scope/,
    );
  });

  it("throws on 404", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({ ok: false, status: 404, statusText: "Not Found" });
    global.fetch = mockFetch;

    const error = await getJobOutcomeTimeline("job-123").catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "ReveniumApiError",
      statusCode: 404,
      message: "Failed to get outcome timeline for job-123: not found",
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe("reportJobOutcome with outcome metrics", () => {
  it("sends the metrics and the outcome reason with the outcome", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({ jsonBody: mockJobResource });
    global.fetch = mockFetch;
    const outcome: JobOutcome = {
      executionStatus: "SUCCESS",
      outcomeType: "UNSUCCESSFUL",
      outcomeReason: "Claim rejected",
      metrics: [{ key: "claims_reviewed", value: 1, provenance: "MEASURED" }],
    };

    await reportJobOutcome("job-123", outcome);

    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual(outcome);
  });
});

describe("job type economics, baselines and facts", () => {
  const economics: JobTypeEconomics = {
    unitMetricKey: "invoices_processed",
    unitLabel: "invoice",
    metrics: [
      {
        key: "invoices_processed",
        type: "COUNT",
        direction: "HIGHER_IS_BETTER",
        aggregation: "SUM",
        resolution: "PER_JOB",
      },
    ],
    dimensions: [{ key: "region", allowedValues: ["emea", "amer"] }],
    monetization: {
      metricKey: "invoices_processed",
      valuePerUnit: 4.25,
      currency: "USD",
      category: "COST_AVOIDED",
      basis: "REALIZED",
    },
    overheadPerUnit: 0.1,
    overheadCurrency: "USD",
  };
  const baseline: BaselineResource = {
    version: 1,
    costPerUnit: 12,
    minutesPerUnit: 18,
    currency: "USD",
    throughputValue: 400,
    throughputPeriod: "MONTH",
    throughputScope: "TEAM",
    headcount: 3,
    provenance: "CUSTOMER_DECLARED",
    declaredBy: "finance@example.com",
    effectiveFrom: "2026-10-01T00:00:00Z",
    created: "2026-10-02T09:00:00Z",
  };
  const economicsResource: JobTypeEconomicsResource = {
    ...economics,
    jobType: "invoice-processing",
    dimensions: economics.dimensions ?? [],
    currentBaseline: baseline,
  };
  const metrics: OutcomeMetricEntry[] = [
    { key: "invoices_processed", value: 12, provenance: "ATTESTED", reason: "Recount by finance" },
  ];
  const facts: PeriodFactEntry[] = [
    {
      periodStart: "2026-10-01T00:00:00Z",
      periodEnd: "2026-11-01T00:00:00Z",
      dimensionKey: "region",
      dimensionValue: "emea",
      key: "invoices_processed",
      value: 380,
      provenance: "ATTESTED",
      reason: "Month-end close",
    },
  ];

  it.each([
    {
      call: "getJobTypeEconomics",
      run: () => client.getJobTypeEconomics("invoice processing"),
      method: "GET",
      path: "/types/invoice%20processing/economics",
      body: undefined,
      response: economicsResource,
    },
    {
      call: "upsertJobTypeEconomics",
      run: () => client.upsertJobTypeEconomics("invoice processing", economics),
      method: "PUT",
      path: "/types/invoice%20processing/economics",
      body: economics,
      response: economicsResource,
    },
    {
      call: "listJobTypeBaselines",
      run: () => client.listJobTypeBaselines("invoice processing"),
      method: "GET",
      path: "/types/invoice%20processing/baselines",
      body: undefined,
      response: [baseline],
    },
    {
      call: "createJobTypeBaseline",
      run: () =>
        client.createJobTypeBaseline("invoice processing", {
          costPerUnit: 12,
          effectiveFrom: "2026-10-01T00:00:00Z",
        }),
      method: "POST",
      path: "/types/invoice%20processing/baselines",
      body: { costPerUnit: 12, effectiveFrom: "2026-10-01T00:00:00Z" },
      response: baseline,
    },
    {
      call: "appendJobOutcomeMetrics",
      run: () => client.appendJobOutcomeMetrics("job 1/a", metrics),
      method: "POST",
      path: "/job%201%2Fa/outcome/metrics",
      body: metrics,
      response: undefined,
    },
    {
      call: "appendJobTypePeriodFacts",
      run: () => client.appendJobTypePeriodFacts("invoice processing", facts),
      method: "POST",
      path: "/types/invoice%20processing/facts",
      body: facts,
      response: undefined,
    },
  ])("$call sends $method to $path and returns the backend body", async (scenario) => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const mockFetch = createMockFetch({ status: 201, jsonBody: scenario.response });
    global.fetch = mockFetch;

    const result = await scenario.run();

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toBe(
      `https://api.revenium.ai/profitstream/v2/api/jobs${scenario.path}?teamId=team-1`,
    );
    expect(options.method).toBe(scenario.method);
    expect(options.body === undefined ? undefined : JSON.parse(options.body)).toEqual(
      scenario.body,
    );
    expect(result).toEqual(scenario.response);
  });

  it("sends the per-call apiKey and teamId over the configured ones", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    process.env[ENV_VARS.WRITE_API_KEY] = "rev_sk_from_env";
    const mockFetch = createMockFetch({ jsonBody: [] });
    global.fetch = mockFetch;

    await client.listJobTypeBaselines("support", { apiKey: "rev_rk_read", teamId: "team-2" });

    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toMatch(/\?teamId=team-2$/);
    expect(options.headers["x-api-key"]).toBe("rev_rk_read");
  });

  it("sends REVENIUM_WRITE_API_KEY on the new calls when no apiKey is passed", async () => {
    process.env[ENV_VARS.REVENIUM_API_KEY] = "rev_mk_metering";
    process.env[ENV_VARS.WRITE_API_KEY] = "rev_sk_from_env";
    process.env[ENV_VARS.TEAM_ID] = "team-1";
    const mockFetch = createMockFetch({ status: 201 });
    global.fetch = mockFetch;

    await client.appendJobTypePeriodFacts("support", facts);

    expect(mockFetch.mock.calls[0][1].headers["x-api-key"]).toBe("rev_sk_from_env");
  });

  it("sends a read-scoped key on the GET calls without rejecting it client-side", async () => {
    const mockFetch = createMockFetch({ jsonBody: economicsResource });
    global.fetch = mockFetch;

    await client.getJobTypeEconomics("support", { apiKey: "rev_rk_read", teamId: "team-1" });

    expect(mockFetch.mock.calls[0][1].headers["x-api-key"]).toBe("rev_rk_read");
  });

  it("names the write scope and REVENIUM_WRITE_API_KEY when a write is refused with 403", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    global.fetch = createMockFetch({ ok: false, status: 403, statusText: "Forbidden" });

    const error = await client
      .upsertJobTypeEconomics("support", economics)
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({ name: "ReveniumApiError", statusCode: 403 });
    expect((error as Error).message).toMatch(
      /^Failed to save economics for job type support: 403 Forbidden\. The API key needs write scope.*REVENIUM_WRITE_API_KEY/,
    );
  });

  it("rejects a validation failure with the backend body", async () => {
    setConfig(createReveniumConfig({ reveniumTeamId: "team-1" }));
    const body = { message: "reason is required when superseding an existing value" };
    global.fetch = createMockFetch({
      ok: false,
      status: 422,
      statusText: "Unprocessable Entity",
      jsonBody: body,
    });

    const error = await client
      .appendJobTypePeriodFacts("support", facts)
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "ReveniumApiError",
      statusCode: 422,
      responseBody: JSON.stringify(body),
      message: "Failed to append period facts for job type support: 422 Unprocessable Entity",
    });
  });

  it("is exported from the package root", async () => {
    const packageRoot = await import("../../../src/index");

    for (const name of [
      "getJobTypeEconomics",
      "upsertJobTypeEconomics",
      "listJobTypeBaselines",
      "createJobTypeBaseline",
      "appendJobOutcomeMetrics",
      "appendJobTypePeriodFacts",
    ] as const) {
      expect(packageRoot[name]).toBe(client[name]);
    }
  });
});

describe("job calls with a malformed key", () => {
  const teamId = "Ol3wbl";
  const unusableKey = () => keyWithInside("\n");

  it.each([
    [
      "metering key from the environment",
      () => {
        process.env[ENV_VARS.REVENIUM_API_KEY] = unusableKey();
        return getJob("job-123", teamId);
      },
    ],
    [
      "write key from the environment",
      () => {
        process.env[ENV_VARS.WRITE_API_KEY] = unusableKey();
        return getJob("job-123", teamId);
      },
    ],
    [
      "write key from config",
      () => {
        setConfig(createReveniumConfig({ reveniumWriteApiKey: unusableKey() }));
        return getJob("job-123", teamId);
      },
    ],
    [
      "per-call apiKey",
      () => {
        setConfig(createReveniumConfig());
        return listJobOutcomeMetrics("job-123", { teamId, apiKey: unusableKey() });
      },
    ],
    [
      "per-call apiKey with a space inside",
      () => {
        setConfig(createReveniumConfig());
        return listJobOutcomeMetrics("job-123", { teamId, apiKey: keyWithInside(" ") });
      },
    ],
  ])("refuses a malformed key and returns no part of it (%s)", async (_name, call) => {
    const { setLogger } = await import("../../../src/_core/config/manager");
    const { logger, entries } = createRecordingLogger();
    setLogger(logger);
    const fetchMock = createHeaderCheckingFetch();
    global.fetch = fetchMock;

    const error = await captureFailure(call);

    expect(error?.name).toBe("ConfigurationError");
    expect(leakedKeyParts(error, entries)).toEqual([]);
    expect(fetchMock.mock.calls.length).toBe(0);
  });

  it("refuses a write key made of whitespace only without sending it", async () => {
    setConfig(createReveniumConfig({ reveniumWriteApiKey: " \n " }));
    const fetchMock = createHeaderCheckingFetch();
    global.fetch = fetchMock;

    const error = await captureFailure(() => getJob("job-123", teamId));

    expect(error?.name).toBe("ConfigurationError");
    expect(fetchMock.mock.calls.length).toBe(0);
  });

  it("sends a write key without the whitespace around it", async () => {
    const writeKey = ["rev", "sk", "sampletenant", "plainwords"].join("_");
    setConfig(createReveniumConfig({ reveniumWriteApiKey: `\u00a0${writeKey}\n` }));
    const fetchMock = createHeaderCheckingFetch();
    global.fetch = fetchMock;

    const error = await captureFailure(() => getJob("job-123", teamId));

    expect(error?.name).toBeUndefined();
    expect(fetchMock.mock.calls[0][1].headers["x-api-key"] === writeKey).toBe(true);
  });

  it("keeps the metering configuration when only the write key is unusable", async () => {
    const { sendToolEvent } = await import("../../../src/_core/tool-metering/tool-api-client");
    const config = createReveniumConfig({ reveniumWriteApiKey: unusableKey() });
    const fetchMock = createHeaderCheckingFetch();
    global.fetch = fetchMock;

    setConfig(config);
    await sendToolEvent({
      transactionId: "txn-tool-001",
      toolId: "test-tool",
      durationMs: 100,
      success: true,
      timestamp: new Date().toISOString(),
      middlewareSource: "revenium-node",
    });

    expect(fetchMock.mock.calls.length).toBe(1);
    expect(fetchMock.mock.calls[0][1].headers["x-api-key"] === config.reveniumApiKey).toBe(true);
  });
});
