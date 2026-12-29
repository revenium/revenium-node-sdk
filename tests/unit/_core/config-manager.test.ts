import {
  createRecordingLogger,
  createReveniumConfig,
  keyWithInside,
  malformedKeyWith,
  leakedKeyParts,
  useIsolatedReveniumEnvironment,
} from "../../helpers/fixtures";
import { ENV_VARS } from "../../../src/_core/constants";
import type { ReveniumConfig } from "../../../src/_core/types";

describe("a malformed environment key", () => {
  useIsolatedReveniumEnvironment();

  beforeEach(() => {
    jest.resetModules();
  });

  it("initializeConfig accepts a malformed key and logs no part of it", async () => {
    const { initializeConfig, setLogger } = await import("../../../src/_core/config/manager");
    const { logger, entries } = createRecordingLogger();
    setLogger(logger);
    process.env[ENV_VARS.REVENIUM_API_KEY] = malformedKeyWith(
      "a line feed inside and a placeholder word",
    );

    const initialized = initializeConfig();

    expect(initialized).toBe(true);
    expect(entries.filter(([level]) => level === "error").length).toBe(0);
    expect(leakedKeyParts(entries)).toEqual([]);
  });
});

describe("config manager singleton", () => {
  beforeEach(() => {
    jest.resetModules();
  });

  async function loadManager() {
    return import("../../../src/_core/config/manager");
  }

  it("starts with null config", async () => {
    const { getConfig } = await loadManager();
    expect(getConfig()).toBeNull();
  });

  it("setConfig stores and validates config", async () => {
    const { setConfig, getConfig } = await loadManager();
    const config = createReveniumConfig();
    setConfig(config);
    expect(getConfig()).toEqual(config);
  });

  it("setConfig throws on invalid config", async () => {
    const { setConfig } = await loadManager();
    expect(() => setConfig(createReveniumConfig({ reveniumApiKey: "" }))).toThrow();
  });

  it("resetConfig clears to null", async () => {
    const { setConfig, resetConfig, getConfig } = await loadManager();
    setConfig(createReveniumConfig());
    resetConfig();
    expect(getConfig()).toBeNull();
  });

  it("initializeConfig returns false when no env key", async () => {
    const ORIGINAL_ENV = process.env;
    process.env = { ...ORIGINAL_ENV };
    delete process.env.REVENIUM_METERING_API_KEY;
    delete process.env.REVENIUM_API_KEY;

    const { initializeConfig } = await loadManager();
    expect(initializeConfig()).toBe(false);

    process.env = ORIGINAL_ENV;
  });

  it("setLogger/getLogger work", async () => {
    const { setLogger, getLogger } = await loadManager();
    const custom = {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
    setLogger(custom);
    expect(getLogger()).toBe(custom);
  });

  it("modules are isolated between resets", async () => {
    const m1 = await loadManager();
    m1.setConfig(createReveniumConfig());
    expect(m1.getConfig()).not.toBeNull();

    jest.resetModules();
    const m2 = await loadManager();
    expect(m2.getConfig()).toBeNull();
  });
});

describe("a working key with whitespace around it", () => {
  useIsolatedReveniumEnvironment();

  beforeEach(() => {
    jest.resetModules();
  });

  it.each([
    ["on the client", "", " "],
    ["on the process", " ", ""],
  ])("keeps the process team id when the padding is %s", async (_name, onProcess, onClient) => {
    const { setConfig } = await import("../../../src/_core/config/manager");
    const { snapshotClientConfig } = await import("../../../src/_core/config/client-config");
    const workingKey = keyWithInside("");
    setConfig({
      reveniumApiKey: `${onProcess}${workingKey}${onProcess}`,
      reveniumBaseUrl: "https://api.revenium.ai",
      reveniumTeamId: "Ol3wbl",
    });

    const client = snapshotClientConfig<ReveniumConfig>({
      reveniumApiKey: `${onClient}${workingKey}${onClient}`,
      reveniumBaseUrl: "https://api.revenium.ai",
    });

    expect(client.reveniumTeamId).toBe("Ol3wbl");
    expect(client.reveniumApiKey === workingKey).toBe(true);
  });
});
