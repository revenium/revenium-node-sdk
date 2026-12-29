export type ExecutionStatus = "SUCCESS" | "FAILED" | "CANCELLED";
export type OutcomeType = "CONVERTED" | "ESCALATED" | "DEFLECTED" | "UNSUCCESSFUL" | "CUSTOM";
export type OutcomeMetricProvenance = "MEASURED" | "SELF_REPORTED" | "DERIVED" | "ATTESTED";

export interface OutcomeMetricEntry {
  key: string;
  value: number;
  provenance?: OutcomeMetricProvenance;
  recordedBy?: string;
  source?: string;
  reason?: string;
  recordedAt?: string;
}

export interface JobOutcome {
  executionStatus: ExecutionStatus;
  outcomeType?: OutcomeType;
  outcomeValue?: number;
  outcomeCurrency?: string;
  metadata?: string;
  outcomeReason?: string;
  reportedBy?: string;
  metrics?: OutcomeMetricEntry[];
}

export interface JobAgent {
  id: string;
  displayName: string;
  telemetryKey: string;
}

export interface JobResource {
  id: string;
  label: string;
  resourceType: string;
  created?: string;
  updated?: string;
  agenticJobId: string;
  name?: string;
  type?: string;
  version?: string;
  source: string;
  executionStatus?: string;
  outcomeType?: string;
  outcomeValue?: number;
  outcomeCurrency?: string;
  outcomeReportedAt?: string;
  outcomeMetadata?: string;
  hasOutcome: boolean;
  outcomeUpdateCount?: number;
  outcomeUpdatedAt?: string | null;
  outcomeUpdatedBy?: string | null;
  outcomeReason?: string | null;
  entityVersion?: number;
  agent?: JobAgent | null;
}

export interface JobOutcomeAmendment extends Partial<JobOutcome> {
  reason?: string;
  expectedEntityVersion?: number;
}

export interface JobOutcomeRevisionEntry {
  sequence: number;
  executionStatus: string;
  outcomeType: string | null;
  outcomeValue: number | null;
  outcomeCurrency: string | null;
  outcomeMetadata: string | null;
  reportedBy: string | null;
  reportedAt: string;
  reason: string | null;
}

export interface JobOutcomeMetric {
  key: string;
  value: number;
  provenance: OutcomeMetricProvenance;
  recordedBy: string;
  source: string;
  reason: string | null;
  recordedAt: string;
  active: boolean;
}

export interface JobFormulaInput {
  name: string;
  value: number;
  unit: string | null;
  provenance: string;
}

export interface JobFormula {
  expression: string;
  inputs: JobFormulaInput[];
  baselineVersion: number | null;
}

export interface JobOutcomeTimelineEntry {
  timestamp: string;
  key: string;
  value: number;
  provenance: OutcomeMetricProvenance;
  recordedBy: string;
  reason: string | null;
  source: string;
  derived: boolean;
  superseded: boolean;
  formula: JobFormula | null;
}

export interface PeriodFactEntry {
  periodStart: string;
  periodEnd: string;
  dimensionKey: string;
  dimensionValue: string;
  key: string;
  value: number;
  provenance?: OutcomeMetricProvenance;
  recordedBy?: string;
  source?: string;
  reason?: string;
}

export type JobTypeMetricType = "COUNT" | "DURATION" | "PERCENT" | "MONEY" | "SCORE";
export type JobTypeMetricDirection = "HIGHER_IS_BETTER" | "LOWER_IS_BETTER";
export type JobTypeMetricAggregation = "SUM" | "AVG" | "LAST";
export type JobTypeMetricResolution = "PER_JOB" | "PERIOD";
export type JobTypeMonetizationCategory =
  | "REVENUE"
  | "COST_AVOIDED"
  | "TIME_SAVED"
  | "LEADING_VALUE";
export type JobTypeMonetizationBasis = "REALIZED" | "EXPECTED";
export type BaselineProvenance = "CUSTOMER_DECLARED" | "MEASURED" | "SIGNED_OFF";
export type BaselineThroughputPeriod = "HOUR" | "DAY" | "WEEK" | "MONTH";
export type BaselineThroughputScope = "TEAM" | "PER_PERSON";

export interface JobTypeMetricDefinition {
  key: string;
  type: JobTypeMetricType;
  direction: JobTypeMetricDirection;
  aggregation: JobTypeMetricAggregation;
  resolution: JobTypeMetricResolution;
}

export interface JobTypeDimensionDefinition {
  key: string;
  allowedValues: string[];
}

export interface JobTypeMonetization {
  metricKey: string;
  valuePerUnit: number;
  currency: string;
  category: JobTypeMonetizationCategory;
  basis: JobTypeMonetizationBasis;
}

export interface JobTypeEconomics {
  unitMetricKey: string;
  unitLabel: string;
  metrics: JobTypeMetricDefinition[];
  dimensions?: JobTypeDimensionDefinition[];
  monetization?: JobTypeMonetization | null;
  overheadPerUnit?: number | null;
  overheadCurrency?: string | null;
}

export interface BaselineFigures {
  costPerUnit?: number | null;
  minutesPerUnit?: number | null;
  qualityRate?: number | null;
  hourlyRate?: number | null;
  currency?: string | null;
  throughputValue?: number | null;
  throughputPeriod?: BaselineThroughputPeriod | null;
  throughputScope?: BaselineThroughputScope | null;
  headcount?: number | null;
  evidenceUrl?: string | null;
  effectiveFrom: string;
}

export interface Baseline extends BaselineFigures {
  provenance?: BaselineProvenance;
  declaredBy?: string;
}

export interface BaselineResource extends BaselineFigures {
  version: number;
  provenance: BaselineProvenance;
  declaredBy: string;
  created: string;
}

export interface JobTypeEconomicsResource extends Omit<JobTypeEconomics, "dimensions"> {
  jobType: string;
  dimensions: JobTypeDimensionDefinition[];
  currentBaseline?: BaselineResource | null;
}

export interface JobsRequestOptions {
  teamId?: string;
  apiKey?: string;
}

export class OutcomeAlreadyReportedError extends Error {
  constructor(
    public readonly jobId: string,
    public readonly reportedAt: string | null,
    public readonly updateCount: number | null,
    message?: string,
  ) {
    super(message ?? `Outcome already reported for job ${jobId}; use amendJobOutcome to update`);
    this.name = "OutcomeAlreadyReportedError";
  }
}

export class OutcomeNotReportedError extends Error {
  constructor(
    public readonly jobId: string,
    message?: string,
  ) {
    super(message ?? `No outcome reported yet for job ${jobId}; report an outcome before amending`);
    this.name = "OutcomeNotReportedError";
  }
}

export class OutcomeAmendConflictError extends Error {
  constructor(
    public readonly jobId: string,
    message?: string,
  ) {
    super(message ?? `Concurrent outcome update detected for job ${jobId}; refetch and retry`);
    this.name = "OutcomeAmendConflictError";
  }
}

export interface JobROIResource {
  agenticJobId: string;
  agenticJobName?: string;
  agenticJobType?: string;
  totalCost: number;
  outcomeValue: number | null;
  outcomeCurrency: string | null;
  roi: number | null;
  executionStatus: string | null;
  outcomeType: string | null;
  hasOutcome: boolean;
  transactionCount: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface JobTimelineEvent {
  transactionId: string;
  timestamp: string;
  agent?: string | null;
  model?: string;
  provider?: string;
  duration?: number;
  cost?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  status?: string;
}

export interface JobTimelineResource {
  transactions: JobTimelineEvent[];
  hasMore: boolean;
  cursor: string | null;
  /** @deprecated Use JobROIResource.transactionCount from getJobROI instead */
  totalCount?: number;
}

export interface ConversionFunnelResource {
  totalJobs: number;
  successfulJobs: number;
  convertedJobs: number;
  successRate: number;
  conversionRate: number;
}

export interface ListJobsParams {
  type?: string;
  executionStatus?: string;
  outcomeType?: string;
  startDate?: string;
  endDate?: string;
  page?: number;
  size?: number;
  sort?: string;
}

export interface ListJobOutcomeMetricsParams {
  page?: number;
  size?: number;
}

export interface JobTransactionsParams {
  cursor?: string;
  size?: number;
}

export interface ConversionFunnelParams {
  startDate?: string;
  endDate?: string;
  jobType?: string;
}

export interface PageInfo {
  size: number;
  totalElements: number;
  totalPages: number;
  number: number;
}

export interface PagedResponse<T> {
  content: T[];
  page: PageInfo;
}
