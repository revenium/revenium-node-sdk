import { DEFAULT_REVENIUM_BASE_URL } from "../constants.js";
import type { ReveniumConfig } from "../types/index.js";
import { readReveniumEnvironment } from "./loader.js";
import { getConfig } from "./manager.js";
import { validateConfig, withTrimmedApiKeys, type ValidatedConfig } from "./validator.js";

export function applyDefined<T extends object>(base: T, overrides: Partial<T>): T {
  const merged: T = { ...base };

  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) Reflect.set(merged, key, value);
  }

  return merged;
}

function inheritableBy<T extends Partial<ReveniumConfig>>(source: T, apiKey?: string): T {
  if (!apiKey || apiKey === source.reveniumApiKey) return source;

  const { reveniumWriteApiKey: _writeApiKey, ...withoutWriteKey } = source;
  if (!source.reveniumApiKey) return withoutWriteKey as T;

  const {
    reveniumTeamId: _teamId,
    reveniumEnforcementBaseUrl: _enforcementBaseUrl,
    ...withoutOrganizationIdentity
  } = withoutWriteKey;
  return withoutOrganizationIdentity as T;
}

export function layerOnEnvironment<T extends ReveniumConfig>(config: Partial<T>): Partial<T> {
  const environment = withTrimmedApiKeys(readReveniumEnvironment() as Partial<T>);
  const overrides = withTrimmedApiKeys(config);
  return applyDefined(inheritableBy(environment, overrides.reveniumApiKey), overrides);
}

export function withEnvironmentDefaults<T extends ReveniumConfig>(
  config: Partial<T>,
): ValidatedConfig<T> {
  const resolved = layerOnEnvironment(config);
  validateConfig(resolved);
  return resolved;
}

export function layerOnProcessConfig<T extends Partial<ReveniumConfig>>(config: T): T {
  const processConfig = { ...getConfig() } as T;
  const overrides = withTrimmedApiKeys(config);
  return applyDefined(inheritableBy(processConfig, overrides.reveniumApiKey), overrides);
}

export function snapshotClientConfig<T extends ReveniumConfig>(config: T): T {
  const layered = layerOnProcessConfig(config);

  return {
    ...layered,
    reveniumBaseUrl: layered.reveniumBaseUrl || DEFAULT_REVENIUM_BASE_URL,
  };
}
