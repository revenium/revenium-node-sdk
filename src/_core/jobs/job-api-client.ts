import { randomUUID } from "crypto";
import { stripReveniumServicePrefix } from "../base-url.js";
import { layerOnEnvironment } from "../config/client-config.js";
import { getConfig, getLogger } from "../config/manager.js";
import { requireSendableApiKey } from "../config/validator.js";
import {
  API_ENDPOINTS,
  DEFAULT_CONFIG,
  DEFAULT_REVENIUM_BASE_URL,
  ENV_VARS,
  HTTP_FORBIDDEN,
  METERING_API_KEY_PREFIX,
} from "../constants.js";
import { ConfigurationError, ReveniumApiError } from "../resilience/error-handler.js";
import type { ReveniumConfig } from "../types/index.js";
import { withRetry, HttpError, parseRetryAfter } from "../resilience/retry.js";
import {
  OutcomeAlreadyReportedError,
  OutcomeNotReportedError,
  OutcomeAmendConflictError,
} from "../types/jobs.js";
import type {
  Baseline,
  BaselineResource,
  JobOutcome,
  JobOutcomeAmendment,
  JobOutcomeRevisionEntry,
  JobOutcomeMetric,
  JobOutcomeTimelineEntry,
  JobResource,
  JobsRequestOptions,
  JobTypeEconomics,
  JobTypeEconomicsResource,
  OutcomeMetricEntry,
  PeriodFactEntry,
  JobROIResource,
  JobTimelineResource,
  ConversionFunnelResource,
  ListJobsParams,
  ListJobOutcomeMetricsParams,
  JobTransactionsParams,
  ConversionFunnelParams,
  PageInfo,
  PagedResponse,
} from "../types/jobs.js";

type QueryParams = Record<string, string | number | undefined>;

interface JobRequestOptions {
  query?: QueryParams;
  apiKey?: string;
}

const WRITE_KEY_HINT = `set ${ENV_VARS.WRITE_API_KEY} to a write key (rev_sk_) or provide reveniumWriteApiKey in config`;

function resolveJobApiKey(settings: Partial<ReveniumConfig>, apiKey?: string): string {
  const configuredApiKey = apiKey ?? settings.reveniumWriteApiKey ?? settings.reveniumApiKey;
  if (!configuredApiKey) {
    throw new ConfigurationError(`No Revenium API key for the Jobs API: ${WRITE_KEY_HINT}`);
  }
  const resolvedApiKey = requireSendableApiKey(configuredApiKey);
  if (resolvedApiKey.startsWith(METERING_API_KEY_PREFIX)) {
    throw new ConfigurationError(
      `The Jobs API refuses metering keys (${METERING_API_KEY_PREFIX}): ${WRITE_KEY_HINT}`,
    );
  }
  return resolvedApiKey;
}

function readJobSettings(): Partial<ReveniumConfig> {
  return layerOnEnvironment(getConfig() ?? {});
}

export function resolveJobTeamId(teamId?: string, settings = readJobSettings()): string {
  const resolvedTeamId = teamId || settings.reveniumTeamId;
  if (!resolvedTeamId) {
    throw new ConfigurationError(
      `teamId is required: provide it as a parameter, set reveniumTeamId in config, or set ${ENV_VARS.TEAM_ID}`,
    );
  }
  return resolvedTeamId;
}

function buildJobRequest(
  path: string,
  teamId?: string,
  { query = {}, apiKey }: JobRequestOptions = {},
): { url: string; headers: Record<string, string> } {
  const settings = readJobSettings();
  const resolvedTeamId = resolveJobTeamId(teamId, settings);
  const resolvedApiKey = resolveJobApiKey(settings, apiKey);
  const baseUrl = stripReveniumServicePrefix(settings.reveniumBaseUrl || DEFAULT_REVENIUM_BASE_URL);
  const queryString = buildQueryString({ ...query, teamId: resolvedTeamId });
  const url = `${baseUrl}${API_ENDPOINTS.JOBS}${path}?${queryString}`;

  const headers: Record<string, string> = {
    Accept: "application/json",
    "x-api-key": resolvedApiKey,
  };

  return { url, headers };
}

async function handleResponse<T>(response: Response, errorContext: string): Promise<T> {
  if (response.status === 404) {
    throw new Error(`${errorContext}: not found`);
  }

  if (!response.ok) {
    const responseText = await response.text();
    throw new Error(`${errorContext}: ${response.status} ${response.statusText} - ${responseText}`);
  }

  return (await response.json()) as T;
}

export async function reportJobOutcome(
  jobId: string,
  outcome: JobOutcome,
  teamId?: string,
): Promise<JobResource> {
  const logger = getLogger();
  const { url, headers } = buildJobRequest(`/${encodeURIComponent(jobId)}/outcome`, teamId);
  const idempotencyKey = randomUUID();

  logger.debug("Reporting job outcome", { jobId, url });

  return withRetry(async () => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(outcome),
    });

    if (response.status === 409) {
      logger.warn(`Job outcome already reported for job ${jobId}`);
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return {
          id: "",
          label: "",
          resourceType: "JOB",
          agenticJobId: jobId,
          source: "SDK",
          hasOutcome: true,
        } as JobResource;
      }
      const details =
        body != null && typeof body === "object" && "details" in body
          ? (body as { details: Record<string, string> }).details
          : undefined;
      if (details?.guidance) {
        throw new OutcomeAlreadyReportedError(
          jobId,
          details.reportedAt ?? null,
          details.updateCount != null ? Number(details.updateCount) : null,
        );
      }
      return body as JobResource;
    }

    if (!response.ok) {
      const responseText = await response.text();
      throw new HttpError(
        `Failed to report job outcome for ${jobId}: ${response.status} ${response.statusText} - ${responseText}`,
        response.status,
        parseRetryAfter(response.headers.get("Retry-After")),
      );
    }

    return (await response.json()) as JobResource;
  });
}

export async function listJobs(
  params: ListJobsParams & { teamId?: string } = {},
): Promise<PagedResponse<JobResource>> {
  const { teamId, ...query } = params;
  const { url, headers } = buildJobRequest("", teamId, { query });

  const response = await fetch(url, { method: "GET", headers });
  const raw = await handleResponse<SpringPageResponse>(response, "Failed to list jobs");
  return normalizePagedResponse<JobResource>(raw);
}

export async function getJob(jobId: string, teamId?: string): Promise<JobResource> {
  const { url, headers } = buildJobRequest(`/${encodeURIComponent(jobId)}`, teamId);

  const response = await fetch(url, { method: "GET", headers });
  return handleResponse<JobResource>(response, `Failed to get job ${jobId}`);
}

export async function getJobTypes(teamId?: string): Promise<string[]> {
  const { url, headers } = buildJobRequest("/types", teamId);

  const response = await fetch(url, { method: "GET", headers });
  return handleResponse<string[]>(response, "Failed to get job types");
}

export async function getJobROI(jobId: string, teamId?: string): Promise<JobROIResource> {
  const { url, headers } = buildJobRequest(`/${encodeURIComponent(jobId)}/roi`, teamId);

  const response = await fetch(url, { method: "GET", headers });
  return handleResponse<JobROIResource>(response, `Failed to get job ROI for ${jobId}`);
}

export async function getJobTransactions(
  jobId: string,
  teamId?: string,
  params: JobTransactionsParams = {},
): Promise<JobTimelineResource> {
  const { url, headers } = buildJobRequest(`/${encodeURIComponent(jobId)}/transactions`, teamId, {
    query: { ...params },
  });

  const response = await fetch(url, { method: "GET", headers });
  const raw = await handleResponse<JobTimelineResponse>(
    response,
    `Failed to get job transactions for ${jobId}`,
  );
  return normalizeJobTimeline(raw);
}

export async function getConversionFunnel(
  params: ConversionFunnelParams & { teamId?: string } = {},
): Promise<ConversionFunnelResource> {
  const { teamId, ...query } = params;
  const { url, headers } = buildJobRequest("/conversion-funnel", teamId, { query });

  const response = await fetch(url, { method: "GET", headers });
  return handleResponse<ConversionFunnelResource>(response, "Failed to get conversion funnel");
}

export async function amendJobOutcome(
  jobId: string,
  amendment: JobOutcomeAmendment,
  teamId?: string,
): Promise<JobResource> {
  const logger = getLogger();
  const { url, headers } = buildJobRequest(`/${encodeURIComponent(jobId)}/outcome`, teamId);

  const response = await fetch(url, {
    method: "PATCH",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(amendment),
  });

  if (response.status === 422) {
    logger.warn(`No outcome reported yet for job ${jobId}; cannot amend`);
    throw new OutcomeNotReportedError(jobId);
  }

  if (response.status === 409) {
    logger.warn(`Concurrent outcome update conflict for job ${jobId}`);
    throw new OutcomeAmendConflictError(jobId);
  }

  return handleResponse<JobResource>(response, `Failed to amend job outcome for ${jobId}`);
}

export async function getJobOutcomeHistory(
  jobId: string,
  teamId?: string,
): Promise<JobOutcomeRevisionEntry[]> {
  const { url, headers } = buildJobRequest(`/${encodeURIComponent(jobId)}/outcome/history`, teamId);

  const response = await fetch(url, { method: "GET", headers });
  return handleResponse<JobOutcomeRevisionEntry[]>(
    response,
    `Failed to get outcome history for ${jobId}`,
  );
}

type JobsKeyScope = "read or write" | "write";

interface JobsCall {
  method: "GET" | "POST" | "PUT";
  path: string;
  errorContext: string;
  scope: JobsKeyScope;
  context: Record<string, string>;
  options: JobsRequestOptions & { query?: QueryParams };
  body?: unknown;
}

function describeJobsFailure(response: Response, { errorContext, scope }: JobsCall): string {
  if (response.status === 404) return `${errorContext}: not found`;
  const failure = `${errorContext}: ${response.status} ${response.statusText}`;
  return response.status === HTTP_FORBIDDEN
    ? `${failure}. The API key needs ${scope} scope, and a metering-only key is refused: pass one as apiKey or set ${ENV_VARS.WRITE_API_KEY}. A 403 also comes back when the key has no access to the team.`
    : failure;
}

async function callJobs<T>(call: JobsCall, read: (response: Response) => Promise<T>): Promise<T> {
  const { teamId, apiKey, query } = call.options;
  const { url, headers } = buildJobRequest(call.path, teamId, { query, apiKey });
  const hasBody = call.body !== undefined;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DEFAULT_CONFIG.API_TIMEOUT);

  try {
    const response = await fetch(url, {
      method: call.method,
      headers: hasBody ? { ...headers, "Content-Type": "application/json" } : headers,
      body: hasBody ? JSON.stringify(call.body) : undefined,
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new ReveniumApiError(
        describeJobsFailure(response, call),
        response.status,
        await response.text().catch(() => undefined),
        call.context,
      );
    }

    return await read(response);
  } finally {
    clearTimeout(timeout);
  }
}

const readJson = <T>(response: Response): Promise<T> => response.json() as Promise<T>;

const ignoreBody = async (): Promise<void> => undefined;

export async function listJobOutcomeMetrics(
  jobId: string,
  params: ListJobOutcomeMetricsParams & JobsRequestOptions = {},
): Promise<PagedResponse<JobOutcomeMetric>> {
  const { teamId, apiKey, ...query } = params;
  return callJobs(
    {
      method: "GET",
      path: `/${encodeURIComponent(jobId)}/outcome/metrics`,
      errorContext: `Failed to list outcome metrics for ${jobId}`,
      scope: "read or write",
      context: { jobId },
      options: { teamId, apiKey, query },
    },
    async (response) =>
      normalizePagedResponse<JobOutcomeMetric>((await response.json()) as SpringPageResponse),
  );
}

export async function getJobOutcomeTimeline(
  jobId: string,
  options: JobsRequestOptions = {},
): Promise<JobOutcomeTimelineEntry[]> {
  return callJobs(
    {
      method: "GET",
      path: `/${encodeURIComponent(jobId)}/outcome/timeline`,
      errorContext: `Failed to get outcome timeline for ${jobId}`,
      scope: "read or write",
      context: { jobId },
      options,
    },
    readJson<JobOutcomeTimelineEntry[]>,
  );
}

export async function appendJobOutcomeMetrics(
  jobId: string,
  metrics: OutcomeMetricEntry[],
  options: JobsRequestOptions = {},
): Promise<void> {
  return callJobs(
    {
      method: "POST",
      path: `/${encodeURIComponent(jobId)}/outcome/metrics`,
      errorContext: `Failed to append outcome metrics for ${jobId}`,
      scope: "write",
      context: { jobId },
      options,
      body: metrics,
    },
    ignoreBody,
  );
}

function jobTypePath(jobType: string, resource: string): string {
  return `/types/${encodeURIComponent(jobType)}/${resource}`;
}

export async function getJobTypeEconomics(
  jobType: string,
  options: JobsRequestOptions = {},
): Promise<JobTypeEconomicsResource> {
  return callJobs(
    {
      method: "GET",
      path: jobTypePath(jobType, "economics"),
      errorContext: `Failed to get economics for job type ${jobType}`,
      scope: "read or write",
      context: { jobType },
      options,
    },
    readJson<JobTypeEconomicsResource>,
  );
}

export async function upsertJobTypeEconomics(
  jobType: string,
  economics: JobTypeEconomics,
  options: JobsRequestOptions = {},
): Promise<JobTypeEconomicsResource> {
  return callJobs(
    {
      method: "PUT",
      path: jobTypePath(jobType, "economics"),
      errorContext: `Failed to save economics for job type ${jobType}`,
      scope: "write",
      context: { jobType },
      options,
      body: economics,
    },
    readJson<JobTypeEconomicsResource>,
  );
}

export async function listJobTypeBaselines(
  jobType: string,
  options: JobsRequestOptions = {},
): Promise<BaselineResource[]> {
  return callJobs(
    {
      method: "GET",
      path: jobTypePath(jobType, "baselines"),
      errorContext: `Failed to list baselines for job type ${jobType}`,
      scope: "read or write",
      context: { jobType },
      options,
    },
    readJson<BaselineResource[]>,
  );
}

export async function createJobTypeBaseline(
  jobType: string,
  baseline: Baseline,
  options: JobsRequestOptions = {},
): Promise<BaselineResource> {
  return callJobs(
    {
      method: "POST",
      path: jobTypePath(jobType, "baselines"),
      errorContext: `Failed to create a baseline for job type ${jobType}`,
      scope: "write",
      context: { jobType },
      options,
      body: baseline,
    },
    readJson<BaselineResource>,
  );
}

export async function appendJobTypePeriodFacts(
  jobType: string,
  facts: PeriodFactEntry[],
  options: JobsRequestOptions = {},
): Promise<void> {
  return callJobs(
    {
      method: "POST",
      path: jobTypePath(jobType, "facts"),
      errorContext: `Failed to append period facts for job type ${jobType}`,
      scope: "write",
      context: { jobType },
      options,
      body: facts,
    },
    ignoreBody,
  );
}

interface SpringPageResponse {
  _embedded?: Record<string, unknown[]>;
  content?: unknown[];
  page?: PageInfo;
}

type JobTimelineResponse = Omit<JobTimelineResource, "hasMore" | "cursor"> &
  Partial<Pick<JobTimelineResource, "hasMore" | "cursor">>;

function normalizeJobTimeline(raw: JobTimelineResponse): JobTimelineResource {
  return { ...raw, hasMore: raw.hasMore ?? false, cursor: raw.cursor ?? null };
}

function normalizePagedResponse<T>(raw: SpringPageResponse): PagedResponse<T> {
  const embedded = raw._embedded;
  const items = raw.content ?? (embedded ? Object.values(embedded)[0] : undefined) ?? [];
  const page: PageInfo = raw.page ?? {
    size: items.length,
    totalElements: items.length,
    totalPages: 1,
    number: 0,
  };
  return { content: items as T[], page };
}

function buildQueryString(params: QueryParams): string {
  return Object.entries(params)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join("&");
}
