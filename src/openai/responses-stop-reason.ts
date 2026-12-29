import type { Logger } from "../_core/types/index.js";

const STATUS_TO_STOP_REASON: Record<string, string> = {
  completed: "stop",
  incomplete: "stop",
  failed: "error",
  cancelled: "cancelled",
  queued: "stop",
  in_progress: "stop",
};

const INCOMPLETE_REASON_TO_STOP_REASON: Record<string, string> = {
  max_output_tokens: "length",
  max_messages: "completion_limit",
  content_filter: "content_filter",
  steered: "stop",
  reasoning_deadline_exceeded: "timeout",
};

const COMPLETED_STATUS = "completed";
const INCOMPLETE_STATUS = "incomplete";
const TOOL_CALLS_STOP_REASON = "tool_calls";
const CALLER_RUN_TOOL_CALL_TYPES = new Set(["function_call", "custom_tool_call"]);
const NON_TERMINAL_STATUSES = new Set(["queued", "in_progress"]);

export const TERMINAL_RESPONSE_EVENTS = new Set(
  Object.keys(STATUS_TO_STOP_REASON)
    .filter((status) => !NON_TERMINAL_STATUSES.has(status))
    .map((status) => `response.${status}`),
);

export const RESPONSES_STOP_REASONS: readonly string[] = [
  ...new Set([
    ...Object.values(STATUS_TO_STOP_REASON),
    ...Object.values(INCOMPLETE_REASON_TO_STOP_REASON),
    TOOL_CALLS_STOP_REASON,
  ]),
];

export function isTerminalResponseStatus(status?: string | null): boolean {
  return !status || !NON_TERMINAL_STATUSES.has(status.toLowerCase());
}

function asksCallerToRunTool(output: unknown): boolean {
  return Array.isArray(output) && output.some((item) => CALLER_RUN_TOOL_CALL_TYPES.has(item?.type));
}

export function mapResponsesStatusToStopReason(
  status?: string | null,
  incompleteReason?: string | null,
  logger?: Pick<Logger, "warn">,
  output?: unknown,
): string | null {
  if (!status) return null;

  const normalizedStatus = status.toLowerCase();
  if (normalizedStatus === COMPLETED_STATUS && asksCallerToRunTool(output)) {
    return TOOL_CALLS_STOP_REASON;
  }

  const statusStopReason = STATUS_TO_STOP_REASON[normalizedStatus];
  if (normalizedStatus !== INCOMPLETE_STATUS) return statusStopReason ?? status;

  const normalizedReason = incompleteReason?.toLowerCase();
  const incompleteStopReason = normalizedReason
    ? INCOMPLETE_REASON_TO_STOP_REASON[normalizedReason]
    : undefined;
  if (incompleteStopReason) return incompleteStopReason;

  logger?.warn("Unknown incomplete reason, mapping to the status default", {
    incompleteReason: incompleteReason ?? "none",
    stopReason: statusStopReason,
  });
  return statusStopReason;
}
