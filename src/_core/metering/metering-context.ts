import { AsyncLocalStorage } from "async_hooks";
import { createHash } from "crypto";
import { getLogger } from "../config/manager.js";
import { isMalformedApiKey } from "../config/validator.js";
import { ENV_VARS } from "../constants.js";
import { UsageMetadata } from "../types/index.js";

export interface MeteringContext {
  meteredBy?: string;
  usageMetadata?: UsageMetadata;
}

interface SharedMeteringState {
  contextStorage: AsyncLocalStorage<MeteringContext>;
  warnedPairs: Set<string>;
}

const SHARED_STATE_KEY = Symbol.for("revenium.middleware.meteringContext");

function loadSharedState(): SharedMeteringState {
  const host = globalThis as Record<symbol, SharedMeteringState | undefined>;
  const existing = host[SHARED_STATE_KEY];
  if (existing) return existing;

  const created: SharedMeteringState = {
    contextStorage: new AsyncLocalStorage<MeteringContext>(),
    warnedPairs: new Set<string>(),
  };
  host[SHARED_STATE_KEY] = created;
  return created;
}

const sharedState = loadSharedState();

function warnOnce(subject: string, message: string): void {
  if (sharedState.warnedPairs.has(subject)) return;
  sharedState.warnedPairs.add(subject);
  getLogger().warn(message);
}

function warnMeteringSkippedOnce(skippedSource: string, meteredBy: string): void {
  warnOnce(
    `${skippedSource}->${meteredBy}`,
    `Usage for this request is metered by ${meteredBy}; ${skippedSource} will not meter it to avoid duplicate records`,
  );
}

export function sendableApiKeyOrWarn(apiKey: string): string | null {
  if (!isMalformedApiKey(apiKey)) return apiKey.trim();

  warnOnce(
    `malformed-key:${createHash("sha256").update(apiKey).digest("hex")}`,
    `The Revenium API key contains a space, a line break or another character that is not visible ASCII, so usage is not being recorded and cost controls are not applied. AI calls go on. Check the key passed in config, or ${ENV_VARS.REVENIUM_API_KEY} (or ${ENV_VARS.REVENIUM_API_KEY_ALT}).`,
  );
  return null;
}

export async function runProviderCall<T>(
  source: string,
  usageMetadata: UsageMetadata | undefined,
  call: () => Promise<T>,
): Promise<{ result: T; meteredElsewhere: boolean }> {
  const context: MeteringContext = { usageMetadata };
  const result = await sharedState.contextStorage.run(context, call);

  if (!context.meteredBy) return { result, meteredElsewhere: false };

  warnMeteringSkippedOnce(source, context.meteredBy);
  return { result, meteredElsewhere: true };
}

export function claimMetering(source: string): void {
  const context = sharedState.contextStorage.getStore();
  if (context) context.meteredBy = source;
}

export function getCallUsageMetadata(): UsageMetadata | undefined {
  return sharedState.contextStorage.getStore()?.usageMetadata;
}

export function resetMeteringWarnings(): void {
  sharedState.warnedPairs.clear();
}
