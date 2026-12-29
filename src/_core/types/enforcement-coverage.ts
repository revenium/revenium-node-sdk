export type EnforcementCoverageQuery =
  | { subscriber: string; rule?: string; departmentId?: never; blockedNowOffset?: never }
  | { departmentId: string | number; rule?: string; blockedNowOffset?: number; subscriber?: never };

export interface EnforcementCoverageOptions {
  apiKey?: string;
}

export interface CoverageDepartmentRef {
  id: number;
  name: string;
}

export interface CoveragePerson {
  identity: string;
  email: string | null;
  subscriberIds: string[];
  displayName: string | null;
  department: CoverageDepartmentRef | null;
}

export interface CoverageDepartment extends CoverageDepartmentRef {
  memberCount: number;
}

export interface CoverageSubject {
  query: string;
  notes: string[];
  person?: CoveragePerson | null;
  department?: CoverageDepartment | null;
}

export interface CoverageBlockingRule {
  ruleId: string;
  ruleName: string;
  ruleType: string;
  percentUsed?: number | null;
  limit: number;
  balance?: number | null;
  windowEnd: string;
  asOf: string;
}

export interface CoverageNearestRule {
  ruleId: string;
  percentUsed: number;
  projectedExhaustionAt: string | null;
}

export interface CoverageVerdict {
  state: string;
  blockingRules: CoverageBlockingRule[];
  asOf: string | null;
  nothingCanBlockReasons: string[];
  unreadRuleCount: number;
  nearest: CoverageNearestRule | null;
}

export interface CoverageWhyApplies {
  reason: string;
  departmentId?: number | null;
  departmentName?: string | null;
  includeDescendants?: boolean | null;
}

type OpenEnum<T extends string> = T | (string & {});

export type CoverageStackSection =
  | "BLOCKING_NOW"
  | "ENFORCED_UNDER_LIMIT"
  | "WARN_ONLY"
  | "SHADOW"
  | "ALERTS"
  | "SWITCHED_OFF";

export type CoveragePeriodEndAction = "RESTORE_LIMIT" | "RETURN_TO_SHARED_LIMIT";

export interface CoverageStackRow {
  ruleId: string;
  kind: string;
  name: string;
  section: OpenEnum<CoverageStackSection>;
  status: string;
  locked: boolean;
  whyApplies: CoverageWhyApplies;
  enforcedBy: string;
  measures: string;
  metricType: string;
  limit: number | null;
  warnLimit: number | null;
  balance?: number | null;
  percentUsed?: number | null;
  periodType: string | null;
  windowStart: string | null;
  windowEnd: string | null;
  action: string;
  denyMessage: string | null;
  hardLimitUntil?: string | null;
  hardLimitAfter?: number | null;
  periodEndAction?: OpenEnum<CoveragePeriodEndAction> | null;
  periodEndsAt?: string | null;
  stillBlockedBy?: string[] | null;
}

export interface CoverageBlockedPerson {
  key: string;
  label: string;
  email: string | null;
  blockedBy: string[];
}

export interface CoverageBlockedNowRule {
  ruleId: string;
  name: string;
}

export interface CoverageBlockedNow {
  status: string;
  count: number | null;
  limit: number;
  first: CoverageBlockedPerson[];
  rules: CoverageBlockedNowRule[];
  hiddenCount: number;
  offset: number;
  nextOffset: number | null;
}

export interface CoverageDepartmentAdmin {
  name: string;
  departmentId: number;
  departmentName: string;
}

export interface CoverageAccountAdministrator {
  name: string;
}

export interface CoverageWhoCanHelp {
  departmentAdmins: CoverageDepartmentAdmin[];
  accountAdministrators: CoverageAccountAdministrator[];
}

export interface EnforcementCoverage {
  subject: CoverageSubject;
  verdict: CoverageVerdict;
  stack: CoverageStackRow[];
  blockedNow?: CoverageBlockedNow | null;
  whoCanHelp: CoverageWhoCanHelp;
  linkedRuleHidden?: boolean | null;
}
