import { ENFORCEMENT_CONFIG, ENV_VARS } from "../constants.js";
import type { Logger } from "../types/index.js";

const WHOLE_SECONDS = /^\d+$/;

export function resolvePollIntervalMs(rawValue: string | undefined, logger: Logger): number {
  const value = rawValue?.trim();
  if (!value) return ENFORCEMENT_CONFIG.DEFAULT_POLL_INTERVAL;

  const seconds = Number(value);
  if (!WHOLE_SECONDS.test(value) || seconds === 0) {
    logger.debug(
      `Ignoring ${ENV_VARS.ENFORCEMENT_POLL_INTERVAL}="${value}" - expected a positive whole number of seconds`,
    );
    return ENFORCEMENT_CONFIG.DEFAULT_POLL_INTERVAL;
  }

  const intervalMs = Math.min(seconds * 1000, ENFORCEMENT_CONFIG.MAX_POLL_INTERVAL);
  if (intervalMs < ENFORCEMENT_CONFIG.MIN_POLL_INTERVAL) {
    logger.warn(
      `${ENV_VARS.ENFORCEMENT_POLL_INTERVAL}="${value}" is below the minimum; polling every ${ENFORCEMENT_CONFIG.MIN_POLL_INTERVAL / 1000} s instead`,
    );
    return ENFORCEMENT_CONFIG.MIN_POLL_INTERVAL;
  }
  return intervalMs;
}
