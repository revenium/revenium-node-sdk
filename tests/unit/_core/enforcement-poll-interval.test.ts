import { resolvePollIntervalMs } from "../../../src/_core/enforcement/poll-interval";
import type { Logger } from "../../../src/_core/types/index";

function buildLogger(): jest.Mocked<Logger> {
  return { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

describe("resolvePollIntervalMs", () => {
  it.each([
    ["10", 10_000, 0],
    [" 10 ", 10_000, 0],
    ["garbage", 30_000, 0],
    ["0", 30_000, 0],
    ["-5", 30_000, 0],
    ["+10", 30_000, 0],
    ["", 30_000, 0],
    [undefined, 30_000, 0],
    ["3", 5_000, 1],
    ["5", 5_000, 0],
    ["3600", 3_600_000, 0],
    ["99999", 3_600_000, 0],
  ])("resolves %p to %p ms with %p warnings", (rawValue, expectedMs, expectedWarnings) => {
    const logger = buildLogger();

    expect(resolvePollIntervalMs(rawValue, logger)).toBe(expectedMs);
    expect(logger.warn).toHaveBeenCalledTimes(expectedWarnings);
  });

  it("names the variable in the below-minimum warning", () => {
    const logger = buildLogger();

    resolvePollIntervalMs("3", logger);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("REVENIUM_CB_POLL_INTERVAL_SECONDS"),
    );
  });

  it("logs the rejected value at debug level", () => {
    const logger = buildLogger();

    resolvePollIntervalMs("garbage", logger);

    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining('REVENIUM_CB_POLL_INTERVAL_SECONDS="garbage"'),
    );
  });
});
