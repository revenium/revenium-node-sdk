import Anthropic, { APIUserAbortError } from "@anthropic-ai/sdk";
import { Stream } from "@anthropic-ai/sdk/streaming";
import { randomUUID } from "crypto";
import { getLogger, getConfig } from "../_core/config/manager.js";
import { Config, PricingTier, ReveniumConfig, UsageMetadata } from "../_core/types/index.js";
import { runWithCallConfig } from "../_core/config/call-config.js";
import { sanitizeCredentials, shouldCapturePrompts } from "../_core/prompt/extraction.js";
import {
  buildEnforcementCriteria,
  enforcePreCallRules,
  type EnforcementCriteria,
} from "../_core/enforcement/evaluator.js";
import { waitForInitialRules } from "../_core/enforcement/engine.js";
import { getErrorMessage, isAbortError } from "../_core/resilience/error-handler.js";
import { withProviderError } from "../_core/metadata/metadata-builder.js";
import {
  trackUsageInBackground,
  extractUsageFromResponse,
  extractUsageFromStream,
  detectVisionContent,
  reconstructResponseFromChunks,
  AnthropicTrackingData,
  AnthropicUsageCounts,
} from "./middleware.js";
import { AnthropicRoute, detectAnthropicRoute } from "./provider-detection.js";
import { instrumentBatchResults } from "./batch-results.js";

type AnthropicConfigExtras = Config & { anthropicApiKey?: string };

type OriginalMethods = Record<string, any>;

type PatchedMethod = (this: any, originals: OriginalMethods, ...args: any[]) => any;

interface PatchedPrototype {
  prototype: any;
  originals: OriginalMethods;
}

interface PatchingContext {
  patchedPrototypes: PatchedPrototype[];
  isPatched: boolean;
  ready: Promise<void>;
}

interface CloudClientProbe {
  packageName: string;
  exportName: string;
  offlineOptions: Record<string, unknown>;
}

interface BatchRead {
  endedAt: Date;
  usageMetadata?: UsageMetadata;
  config: ReveniumConfig | null;
}

interface AnthropicCallContext {
  requestId: string;
  requestModel: string;
  metadata: any;
  requestTime: Date;
  startTime: number;
  requestBody: any;
  route: AnthropicRoute;
  config: ReveniumConfig | null;
  enforcementScope: EnforcementCriteria;
  pricingTier?: PricingTier;
  responseTime?: Date;
}

const patchingContext: PatchingContext = {
  patchedPrototypes: [],
  isPatched: false,
  ready: Promise.resolve(),
};

function resolveAnthropicApiKey(): string | undefined {
  const config = getConfig();
  return (config as AnthropicConfigExtras)?.anthropicApiKey ?? process.env.ANTHROPIC_API_KEY;
}

function getMessagesPrototype(): any {
  try {
    if ((Anthropic as any)?.Messages) return (Anthropic as any).Messages.prototype;

    const anthropicConstructor = Anthropic as any;
    if (anthropicConstructor?._Messages) return anthropicConstructor._Messages.prototype;

    const apiKey = resolveAnthropicApiKey();

    if (!apiKey) {
      throw new Error(
        "Unable to access Anthropic Messages prototype: No API key available and direct prototype access failed. " +
          "Provide ANTHROPIC_API_KEY environment variable or pass anthropicApiKey in config.",
      );
    }

    const minimalInstance = new Anthropic({ apiKey });
    return Object.getPrototypeOf(minimalInstance.messages);
  } catch (error) {
    throw new Error(
      `Unable to access Anthropic Messages prototype: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

function getBetaMessagesPrototype(): any {
  try {
    if ((Anthropic as any)?.Beta?.Messages) return (Anthropic as any).Beta.Messages.prototype;

    const apiKey = resolveAnthropicApiKey();
    if (!apiKey) return undefined;

    return Object.getPrototypeOf(new Anthropic({ apiKey }).beta.messages);
  } catch {
    return undefined;
  }
}

function isPrototypePatched(prototype: any): boolean {
  return patchingContext.patchedPrototypes.some((patched) => patched.prototype === prototype);
}

function patchPrototype(prototype: any, methods: Record<string, PatchedMethod>): void {
  if (isPrototypePatched(prototype)) return;

  const originals: OriginalMethods = {};
  for (const [name, patchedMethod] of Object.entries(methods)) {
    if (typeof prototype[name] !== "function") continue;

    originals[name] = prototype[name];
    prototype[name] = function (this: any, ...args: any[]): any {
      return patchedMethod.call(this, originals, ...args);
    };
  }

  patchingContext.patchedPrototypes.push({ prototype, originals });
}

function patchMessagesPrototype(messagesPrototype: any): void {
  if (!messagesPrototype.create) {
    throw new Error("Unable to find original create method");
  }

  patchPrototype(messagesPrototype, { create: patchedCreateMethod, stream: patchedStreamMethod });
}

function patchBetaMessagesPrototype(betaMessagesPrototype: any): boolean {
  if (!betaMessagesPrototype?.create) return false;

  patchPrototype(betaMessagesPrototype, { create: meteredCreate });
  return true;
}

function getBatchesPrototype(messagesPrototype: any): any {
  return messagesPrototype?.constructor?.Batches?.prototype;
}

function patchBatchesPrototype(batchesPrototype: any, surface: string): void {
  if (typeof batchesPrototype?.results !== "function") {
    getLogger().debug("Anthropic batch results surface unavailable, skipping batch metering", {
      surface,
    });
    return;
  }

  patchPrototype(batchesPrototype, { results: patchedBatchResultsMethod });
}

function patchBatchResults(messagesPrototype: any, betaMessagesPrototype: any): void {
  patchBatchesPrototype(getBatchesPrototype(messagesPrototype), "batchResults");
  patchBatchesPrototype(getBatchesPrototype(betaMessagesPrototype), "betaBatchResults");
}

const PROBE_CREDENTIAL = "revenium-prototype-probe";

const OFFLINE_GOOGLE_AUTH = {
  getClient: async () => ({ getRequestHeaders: async () => ({}) }),
};

const CLOUD_CLIENTS: CloudClientProbe[] = [
  {
    packageName: "@anthropic-ai/bedrock-sdk",
    exportName: "AnthropicBedrock",
    offlineOptions: {
      awsRegion: "us-east-1",
      apiKey: PROBE_CREDENTIAL,
      maxRetries: 0,
    },
  },
  {
    packageName: "@anthropic-ai/vertex-sdk",
    exportName: "AnthropicVertex",
    offlineOptions: {
      region: "us-east5",
      projectId: PROBE_CREDENTIAL,
      googleAuth: OFFLINE_GOOGLE_AUTH,
      maxRetries: 0,
    },
  },
  {
    packageName: "@anthropic-ai/foundry-sdk",
    exportName: "AnthropicFoundry",
    offlineOptions: {
      baseURL: "https://revenium-probe.services.ai.azure.com/anthropic/",
      resource: null,
      apiKey: PROBE_CREDENTIAL,
      maxRetries: 0,
    },
  },
  {
    packageName: "@anthropic-ai/google-cloud-sdk",
    exportName: "AnthropicGoogleCloud",
    offlineOptions: {
      project: PROBE_CREDENTIAL,
      workspaceId: PROBE_CREDENTIAL,
      bearerTokenProvider: async () => PROBE_CREDENTIAL,
      maxRetries: 0,
    },
  },
];

function isPackageNotInstalled(error: any, packageName: string): boolean {
  const notFound = error?.code === "MODULE_NOT_FOUND" || error?.code === "ERR_MODULE_NOT_FOUND";
  return notFound && getErrorMessage(error).includes(`'${packageName}'`);
}

function warnUnmeteredCloudClient(packageName: string, reason: string): void {
  getLogger().warn(
    "Anthropic cloud client package is installed but its clients could not be patched, so " +
      "their calls are not metered when they use their own copy of @anthropic-ai/sdk",
    { packageName, reason: sanitizeCredentials(reason) },
  );
}

function patchCloudClientPrototypes(
  cloudModule: any,
  { packageName, exportName, offlineOptions }: CloudClientProbe,
): void {
  const CloudClient = cloudModule?.[exportName] ?? cloudModule?.default?.[exportName];
  if (typeof CloudClient !== "function") {
    warnUnmeteredCloudClient(packageName, `it has no ${exportName} export`);
    return;
  }

  const client = new CloudClient(offlineOptions);
  if (!client.messages) {
    warnUnmeteredCloudClient(packageName, `${exportName} has no messages resource`);
    return;
  }
  const messagesPrototype = Object.getPrototypeOf(client.messages);
  const betaMessagesPrototype =
    client.beta?.messages && Object.getPrototypeOf(client.beta.messages);
  patchMessagesPrototype(messagesPrototype);
  patchBetaMessagesPrototype(betaMessagesPrototype);
  patchBatchResults(messagesPrototype, betaMessagesPrototype);
}

const BUNDLER_REQUIRE_ERROR_PREFIX = "Dynamic require of ";

function requireCloudModule(packageName: string): any {
  if (typeof require !== "function") return undefined;
  try {
    return require(packageName);
  } catch (error) {
    if (getErrorMessage(error).startsWith(BUNDLER_REQUIRE_ERROR_PREFIX)) return undefined;
    throw error;
  }
}

async function patchCloudClient(probe: CloudClientProbe): Promise<void> {
  const { packageName } = probe;

  try {
    const cloudModule =
      requireCloudModule(packageName) ?? (await import(/* webpackIgnore: true */ packageName));
    if (!patchingContext.isPatched) return;

    patchCloudClientPrototypes(cloudModule, probe);
  } catch (error) {
    if (isPackageNotInstalled(error, packageName)) {
      getLogger().debug("Anthropic cloud client package is not installed, nothing to patch", {
        packageName,
      });
      return;
    }
    warnUnmeteredCloudClient(packageName, getErrorMessage(error));
  }
}

async function patchCloudClients(): Promise<void> {
  await Promise.all(CLOUD_CLIENTS.map(patchCloudClient));
}

export function anthropicReady(): Promise<void> {
  return patchingContext.ready;
}

export function patchAnthropic(): void {
  const logger = getLogger();

  if (patchingContext.isPatched) {
    logger.debug("Anthropic SDK already patched, skipping duplicate initialization");
    return;
  }

  const messagesPrototype = getMessagesPrototype();
  if (!messagesPrototype) throw new Error("Unable to access Anthropic Messages prototype");

  patchMessagesPrototype(messagesPrototype);

  const betaMessagesPrototype = getBetaMessagesPrototype();
  if (!patchBetaMessagesPrototype(betaMessagesPrototype)) {
    logger.debug("Anthropic beta messages surface unavailable, metering regular messages only");
  }

  patchBatchResults(messagesPrototype, betaMessagesPrototype);

  patchingContext.isPatched = true;
  patchingContext.ready = patchCloudClients();
  logger.info("Anthropic SDK patched successfully");
}

export function unpatchAnthropic(): void {
  const logger = getLogger();

  if (!patchingContext.isPatched) return;

  for (const { prototype, originals } of patchingContext.patchedPrototypes) {
    Object.assign(prototype, originals);
  }

  patchingContext.isPatched = false;
  patchingContext.patchedPrototypes = [];
  patchingContext.ready = Promise.resolve();
  logger.info("Anthropic SDK unpatched successfully");
}

export function isAnthropicPatched(): boolean {
  return patchingContext.isPatched;
}

function createCallContext(resource: any, params: any): AnthropicCallContext {
  const metadata = params.usageMetadata || {};
  const route = detectAnthropicRoute(resource._client?.baseURL);
  return {
    requestId: randomUUID(),
    requestModel: params.model,
    metadata,
    requestTime: new Date(),
    startTime: Date.now(),
    requestBody: params,
    route,
    config: getConfig(),
    enforcementScope: buildEnforcementCriteria(metadata, params.model, route.provider),
  };
}

function createBatchEntryContext(
  resource: any,
  message: any,
  read: BatchRead,
): AnthropicCallContext {
  return {
    ...createCallContext(resource, { model: message.model, usageMetadata: read.usageMetadata }),
    requestId: message.id,
    requestTime: read.endedAt,
    startTime: read.endedAt.getTime(),
    responseTime: read.endedAt,
    requestBody: undefined,
    config: read.config,
    pricingTier: "BATCH",
    metadata: { ...read.usageMetadata, idempotencyKey: `anthropic-batch-${message.id}` },
  };
}

function buildTrackingData(
  context: AnthropicCallContext,
  usage: AnthropicUsageCounts,
  details: {
    model: string;
    isStreamed: boolean;
    response: any;
    timeToFirstToken?: number;
  },
): AnthropicTrackingData {
  const responseTime = context.responseTime ?? new Date();
  return {
    requestId: context.requestId,
    model: details.model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheCreationTokens: usage.cacheCreationTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheCreation5mTokens: usage.cacheCreation5mTokens,
    cacheCreation1hTokens: usage.cacheCreation1hTokens,
    reasoningTokens: usage.reasoningTokens,
    duration: responseTime.getTime() - context.startTime,
    isStreamed: details.isStreamed,
    stopReason: usage.stopReason,
    metadata: context.metadata,
    requestTime: context.requestTime,
    responseTime,
    timeToFirstToken: details.timeToFirstToken,
    pricingTier: context.pricingTier,
    hasVisionContent: context.requestBody ? detectVisionContent(context.requestBody) : undefined,
    requestBody: context.requestBody,
    response: details.response,
    provider: context.route.provider,
    modelHost: context.route.modelHost,
    enforcementScope: context.enforcementScope,
    temperature: context.requestBody?.temperature,
    inferenceGeo: usage.inferenceGeo,
    requestedServiceTier: context.requestBody?.service_tier,
    actualServiceTier: usage.actualServiceTier,
  };
}

function trackMessage(response: any, context: AnthropicCallContext): Promise<void> {
  return runWithCallConfig(context.config, () =>
    trackUsageInBackground(
      buildTrackingData(context, extractUsageFromResponse(response), {
        model: response?.model ?? context.requestModel,
        isStreamed: false,
        response,
      }),
    ),
  );
}

function meterMessage(response: any, context: AnthropicCallContext): any {
  void trackMessage(response, context);
  return response;
}

function withProviderFailure(context: AnthropicCallContext, error: unknown): AnthropicCallContext {
  return { ...context, metadata: withProviderError(context.metadata, error, APIUserAbortError) };
}

function meterUnstartedRequest(
  context: AnthropicCallContext,
  isStreamed: boolean,
  error: any,
): void {
  runWithCallConfig(context.config, () =>
    trackUsageInBackground(
      buildTrackingData(
        withProviderFailure(context, error),
        {
          inputTokens: 0,
          outputTokens: 0,
          stopReason: isAbortError(error, APIUserAbortError) ? "cancelled" : "error",
        },
        { model: context.requestModel, isStreamed, response: undefined },
      ),
    ),
  );
}

function meterStreamChunks(
  chunks: any[],
  context: AnthropicCallContext,
  details: {
    model: string;
    timeToFirstToken?: number;
    fallbackStopReason?: string;
    forcedStopReason?: string;
  },
): void {
  const usage = extractUsageFromStream(chunks);

  runWithCallConfig(context.config, () =>
    trackUsageInBackground(
      buildTrackingData(
        context,
        {
          ...usage,
          stopReason: details.forcedStopReason ?? usage.stopReason ?? details.fallbackStopReason,
        },
        {
          model: details.model,
          isStreamed: true,
          timeToFirstToken: details.timeToFirstToken,
          response: shouldCapturePrompts(context.metadata)
            ? reconstructResponseFromChunks(chunks, details.model)
            : undefined,
        },
      ),
    ),
  );
}

interface StreamRecorder {
  record(chunk: any): void;
  meter(fallbackStopReason?: string): void;
  meterError(error?: unknown): void;
}

function createStreamRecorder(context: AnthropicCallContext): StreamRecorder {
  const chunks: any[] = [];
  let firstTokenTime: number | undefined;
  let resolvedModel: string | undefined;
  let metered = false;

  function finalize(
    stopReasons: { fallback?: string; forced?: string },
    meteredContext = context,
  ): void {
    if (metered) return;
    metered = true;

    meterStreamChunks(chunks, meteredContext, {
      model: resolvedModel ?? context.requestModel,
      timeToFirstToken: firstTokenTime ? firstTokenTime - context.startTime : undefined,
      fallbackStopReason: stopReasons.fallback,
      forcedStopReason: stopReasons.forced,
    });
  }

  return {
    record(chunk: any): void {
      if (!firstTokenTime && chunk.type === "content_block_delta") {
        firstTokenTime = Date.now();
      }
      if (!resolvedModel && chunk.type === "message_start" && chunk.message?.model) {
        resolvedModel = chunk.message.model;
      }
      chunks.push(chunk);
    },

    meter(fallbackStopReason?: string): void {
      finalize({ fallback: fallbackStopReason });
    },

    meterError(error?: unknown): void {
      finalize({ forced: "error" }, withProviderFailure(context, error));
    },
  };
}

function wasStreamAborted(stream: any): boolean {
  return stream?.controller?.signal?.aborted === true;
}

async function* createTrackingStream(stream: any, context: AnthropicCallContext) {
  const recorder = createStreamRecorder(context);

  try {
    for await (const chunk of stream) {
      recorder.record(chunk);
      yield chunk;
    }
    recorder.meter(wasStreamAborted(stream) ? "cancelled" : undefined);
  } catch (error) {
    if (!isAbortError(error, APIUserAbortError)) recorder.meterError(error);
    throw error;
  } finally {
    recorder.meter("cancelled");
  }
}

function patchedCreateMethod(
  this: any,
  originals: OriginalMethods,
  params: any,
  options?: any,
): any {
  return deferUntilInitialRules(() => meteredCreate.call(this, originals, params, options));
}

function createMemberForwarder(target: any): (property: string | symbol) => any {
  const boundMembers = new Map<string | symbol, any>();

  return (property: string | symbol): any => {
    const value = target[property];
    if (typeof value !== "function") return value;

    if (!boundMembers.has(property)) boundMembers.set(property, value.bind(target));
    return boundMembers.get(property);
  };
}

function instrumentStream(
  stream: any,
  context: AnthropicCallContext,
  claimRecord: () => boolean,
): any {
  const originalIterator = stream.iterator.bind(stream);

  stream.iterator = async function* () {
    yield* claimRecord()
      ? createTrackingStream(
          { [Symbol.asyncIterator]: originalIterator, controller: stream.controller },
          context,
        )
      : originalIterator();
  };

  return stream;
}

interface RecordOwnership {
  claim(): boolean;
  recordFailure(error: any): void;
}

interface CallMetering {
  instrument(value: any): any;
  meterRawResponse(response: Response): Response;
  recordFailure(error: any): void;
}

async function meterMessageClone(
  clone: Response,
  context: AnthropicCallContext,
  ownership: RecordOwnership,
): Promise<void> {
  let message: any;
  try {
    message = await clone.json();
  } catch (error) {
    ownership.recordFailure(error);
    return;
  }
  if (ownership.claim()) meterMessage(message, context);
}

async function meterStreamClone(
  clone: Response,
  context: AnthropicCallContext,
  ownership: RecordOwnership,
): Promise<void> {
  if (!ownership.claim()) return;

  const events = Stream.fromSSEResponse<any>(clone, new AbortController());
  for await (const event of createTrackingStream(events, context)) {
    void event;
  }
}

async function meterResponseClone(
  response: Response,
  context: AnthropicCallContext,
  isStreaming: boolean,
  ownership: RecordOwnership,
): Promise<void> {
  try {
    const meterClone = isStreaming ? meterStreamClone : meterMessageClone;
    await meterClone(response.clone(), context, ownership);
  } catch (error) {
    getLogger().warn("Unable to meter Anthropic raw response", {
      requestId: context.requestId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function createRecordOwnership(
  context: AnthropicCallContext,
  isStreaming: boolean,
): RecordOwnership & { readonly claimed: boolean } {
  let claimed = false;

  const ownership = {
    get claimed(): boolean {
      return claimed;
    },
    claim(): boolean {
      if (claimed) return false;
      claimed = true;
      return true;
    },
    recordFailure(error: any): void {
      if (ownership.claim()) meterUnstartedRequest(context, isStreaming, error);
    },
  };

  return ownership;
}

function createCallMetering(context: AnthropicCallContext, isStreaming: boolean): CallMetering {
  const ownership = createRecordOwnership(context, isStreaming);
  let rawResponseMetered = false;
  let instrumentedStream: any;

  return {
    instrument(value: any): any {
      if (isStreaming) {
        instrumentedStream ??= instrumentStream(value, context, ownership.claim);
        return instrumentedStream;
      }
      if (ownership.claim()) meterMessage(value, context);
      return value;
    },

    meterRawResponse(response: Response): Response {
      if (!ownership.claimed && !rawResponseMetered) {
        rawResponseMetered = true;
        void meterResponseClone(response, context, isStreaming, ownership);
      }
      return response;
    },

    recordFailure: ownership.recordFailure,
  };
}

interface CallReader {
  attached: boolean;
}

function instrumentApiPromise(apiPromise: any, metering: CallMetering, reader: CallReader): any {
  const forwardMember = createMemberForwarder(apiPromise);

  const read =
    (member: (...args: any[]) => any) =>
    (...args: any[]): any => {
      reader.attached = true;
      return member(...args);
    };

  const rethrowMetered = (error: any): never => {
    metering.recordFailure(error);
    throw error;
  };

  const proxy: any = new Proxy(apiPromise, {
    get(target: any, property: string | symbol) {
      switch (property) {
        case "then":
          return read((onFulfilled?: any, onRejected?: any) =>
            target
              .then((value: any) => metering.instrument(value), rethrowMetered)
              .then(onFulfilled, onRejected),
          );
        case "catch":
          return (onRejected?: any) => proxy.then(undefined, onRejected);
        case "finally":
          return (onFinally?: any) => proxy.then().finally(onFinally);
        case "asResponse":
          return read(() =>
            target
              .asResponse()
              .then((response: Response) => metering.meterRawResponse(response), rethrowMetered),
          );
        case "withResponse":
          return read(() =>
            target.withResponse().then(
              (result: any) => ({
                ...result,
                data: metering.instrument(result.data),
              }),
              rethrowMetered,
            ),
          );
        case "_responseProps":
          if (typeof target._responseProps !== "function") return forwardMember(property);
          return read(() =>
            target._responseProps().then((props: any) => {
              if (props?.response) metering.meterRawResponse(props.response);
              return props;
            }, rethrowMetered),
          );
        case "_thenUnwrap":
          return read((transform: any) => {
            const unwrapped = target._thenUnwrap((value: any, props: any) =>
              transform(metering.instrument(value), props),
            );
            unwrapped.catch((error: any) => metering.recordFailure(error));
            return unwrapped;
          });
        default:
          return forwardMember(property);
      }
    },
  });

  return proxy;
}

function meterWithoutReader(
  apiPromise: any,
  metering: CallMetering,
  isStreaming: boolean,
  reader: CallReader,
): void {
  apiPromise.responsePromise?.then(
    ({ response }: { response: Response }) => {
      if (!isStreaming) metering.meterRawResponse(response);
    },
    (error: any) => {
      metering.recordFailure(error);
      if (!reader.attached) throw error;
    },
  );
}

function startProviderCall(
  resource: any,
  originals: OriginalMethods,
  params: any,
  options: any,
  context: AnthropicCallContext,
): any {
  try {
    return originals.create.call(resource, params, options);
  } catch (error) {
    meterUnstartedRequest(context, !!params.stream, error);
    throw error;
  }
}

function meteredCreate(this: any, originals: OriginalMethods, params: any, options?: any): any {
  const context = createCallContext(this, params);
  enforcePreCallRules(context.enforcementScope);
  const { usageMetadata: _, ...cleanParams } = params;
  const isStreaming = !!params.stream;
  const apiPromise = startProviderCall(this, originals, cleanParams, options, context);
  const metering = createCallMetering(context, isStreaming);
  const reader: CallReader = { attached: false };

  meterWithoutReader(apiPromise, metering, isStreaming, reader);
  return instrumentApiPromise(apiPromise, metering, reader);
}

function deferUntilInitialRules(startCall: () => any): any {
  const startedCall = waitForInitialRules().then(() => ({ unflattenedApiPromise: startCall() }));
  const forwardMember = createMemberForwarder(startedCall);

  const proxy: any = new Proxy(startedCall, {
    get(_target: any, property: string | symbol) {
      switch (property) {
        case "then":
          return (onFulfilled?: any, onRejected?: any) =>
            startedCall
              .then(({ unflattenedApiPromise }) => unflattenedApiPromise)
              .then(onFulfilled, onRejected);
        case "catch":
          return (onRejected?: any) => proxy.then(undefined, onRejected);
        case "finally":
          return (onFinally?: any) => proxy.then().finally(onFinally);
        case "asResponse":
        case "withResponse":
          return () =>
            startedCall.then(({ unflattenedApiPromise }) => unflattenedApiPromise[property]());
        default:
          return forwardMember(property);
      }
    },
  });

  return proxy;
}

async function patchedBatchResultsMethod(
  this: any,
  originals: OriginalMethods,
  messageBatchID: string,
  params?: any,
  options?: any,
): Promise<any> {
  const { usageMetadata, ...cleanParams } = params ?? {};
  const config = getConfig();
  const batch = await this.retrieve(messageBatchID, cleanParams, options);
  const read: BatchRead = { endedAt: new Date(batch.ended_at), usageMetadata, config };
  const decoder = await originals.results.call(this, messageBatchID, cleanParams, options);

  return instrumentBatchResults(decoder, (message) =>
    trackMessage(message, createBatchEntryContext(this, message, read)),
  );
}

function captureEmittedError(stream: any): { error?: unknown } {
  const captured: { error?: unknown } = {};
  const emit = stream._emit;
  if (typeof emit !== "function") return captured;

  stream._emit = (event: string, ...args: unknown[]) => {
    if (event === "error") captured.error = args[0];
    return emit.apply(stream, [event, ...args]);
  };
  return captured;
}

function meterStreamHelper(stream: any, context: AnthropicCallContext): void {
  const recorder = createStreamRecorder(context);
  const streamFailure = captureEmittedError(stream);

  stream.on("streamEvent", (event: any) => recorder.record(event));
  stream.on("finalMessage", () => recorder.meter());
  stream.on("end", () => {
    if (stream.aborted) {
      recorder.meter("cancelled");
      return;
    }
    if (stream.errored) {
      recorder.meterError(streamFailure.error);
      return;
    }
    recorder.meter();
  });
}

function patchedStreamMethod(
  this: any,
  originals: OriginalMethods,
  params: any,
  options?: any,
): any {
  const context = createCallContext(this, params);
  enforcePreCallRules(context.enforcementScope);
  const { usageMetadata: _, ...cleanParams } = params;

  const unpatchedResource = Object.create(this, {
    create: { value: originals.create },
  });
  const stream = originals.stream.call(unpatchedResource, cleanParams, options);

  meterStreamHelper(stream, context);

  return stream;
}
