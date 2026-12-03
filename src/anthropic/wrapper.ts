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
import { getErrorMessage } from "../_core/resilience/error-handler.js";
import {
  trackUsageAsync,
  extractUsageFromResponse,
  extractUsageFromStream,
  detectVisionContent,
  reconstructResponseFromChunks,
  AnthropicTrackingData,
  AnthropicUsageCounts,
} from "./middleware.js";
import { AnthropicProvider, detectAnthropicProvider } from "./provider-detection.js";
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
  provider: AnthropicProvider;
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

  patchPrototype(betaMessagesPrototype, { create: patchedBetaCreateMethod });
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
  patchMessagesPrototype(Object.getPrototypeOf(client.messages));
  if (client.beta?.messages) {
    patchBetaMessagesPrototype(Object.getPrototypeOf(client.beta.messages));
  }
}

async function patchCloudClient(probe: CloudClientProbe): Promise<void> {
  const { packageName } = probe;

  try {
    const cloudModule =
      typeof require === "function" ? require(packageName) : await import(packageName);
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

  patchBatchesPrototype(getBatchesPrototype(messagesPrototype), "batchResults");
  patchBatchesPrototype(getBatchesPrototype(betaMessagesPrototype), "betaBatchResults");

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
  const provider = detectAnthropicProvider(resource._client?.baseURL);
  return {
    requestId: randomUUID(),
    requestModel: params.model,
    metadata,
    requestTime: new Date(),
    startTime: Date.now(),
    requestBody: params,
    provider,
    config: getConfig(),
    enforcementScope: buildEnforcementCriteria(metadata, params.model, provider),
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
    provider: context.provider,
    enforcementScope: context.enforcementScope,
  };
}

function trackMessage(response: any, context: AnthropicCallContext): Promise<void> {
  return runWithCallConfig(context.config, () =>
    trackUsageAsync(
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

function meterUnstartedRequest(
  context: AnthropicCallContext,
  isStreamed: boolean,
  error: any,
): void {
  runWithCallConfig(context.config, () =>
    trackUsageAsync(
      buildTrackingData(
        context,
        {
          inputTokens: 0,
          outputTokens: 0,
          stopReason: isAbortError(error) ? "cancelled" : "error",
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
    trackUsageAsync(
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
  meterError(): void;
}

function createStreamRecorder(context: AnthropicCallContext): StreamRecorder {
  const chunks: any[] = [];
  let firstTokenTime: number | undefined;
  let resolvedModel: string | undefined;
  let metered = false;

  function finalize(stopReasons: { fallback?: string; forced?: string }): void {
    if (metered) return;
    metered = true;

    meterStreamChunks(chunks, context, {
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

    meterError(): void {
      finalize({ forced: "error" });
    },
  };
}

function isAbortError(error: any): boolean {
  return (
    error instanceof APIUserAbortError ||
    error?.name === "AbortError" ||
    error?.constructor?.name === "APIUserAbortError"
  );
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
    if (!isAbortError(error)) recorder.meterError();
    throw error;
  } finally {
    recorder.meter("cancelled");
  }
}

async function patchedCreateMethod(
  this: any,
  originals: OriginalMethods,
  params: any,
  options?: any,
): Promise<any> {
  await waitForInitialRules();
  const context = createCallContext(this, params);
  enforcePreCallRules(context.enforcementScope);
  const { usageMetadata: _, ...cleanParams } = params;

  let response: any;
  try {
    response = await originals.create.call(this, cleanParams, options);
  } catch (error) {
    meterUnstartedRequest(context, !!params.stream, error);
    throw error;
  }

  if (!params.stream) return meterMessage(response, context);

  return createTrackingStream(response, context) as any;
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

function instrumentBetaStream(stream: any, context: AnthropicCallContext): any {
  const originalIterator = stream.iterator.bind(stream);

  stream.iterator = () =>
    createTrackingStream(
      { [Symbol.asyncIterator]: originalIterator, controller: stream.controller },
      context,
    );

  return stream;
}

interface BetaMetering {
  instrument(value: any): any;
  meterRawResponse(response: Response): Response;
  recordFailure(error: any): void;
}

async function meterResponseClone(
  response: Response,
  context: AnthropicCallContext,
  isStreaming: boolean,
): Promise<void> {
  try {
    const clone = response.clone();

    if (!isStreaming) {
      meterMessage(await clone.json(), context);
      return;
    }

    const events = Stream.fromSSEResponse<any>(clone, new AbortController());
    for await (const event of createTrackingStream(events, context)) {
      void event;
    }
  } catch (error) {
    getLogger().warn("Unable to meter Anthropic beta raw response", {
      requestId: context.requestId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function createBetaMetering(context: AnthropicCallContext, isStreaming: boolean): BetaMetering {
  let metered = false;
  let instrumented: any;

  return {
    instrument(value: any): any {
      if (metered) return instrumented ?? value;

      metered = true;
      instrumented = isStreaming
        ? instrumentBetaStream(value, context)
        : meterMessage(value, context);
      return instrumented;
    },

    meterRawResponse(response: Response): Response {
      if (!metered) {
        metered = true;
        void meterResponseClone(response, context, isStreaming);
      }
      return response;
    },

    recordFailure(error: any): void {
      if (metered) return;

      metered = true;
      meterUnstartedRequest(context, isStreaming, error);
    },
  };
}

function instrumentBetaPromise(apiPromise: any, metering: BetaMetering): any {
  const forwardMember = createMemberForwarder(apiPromise);

  const rethrowMetered = (error: any): never => {
    metering.recordFailure(error);
    throw error;
  };

  const proxy: any = new Proxy(apiPromise, {
    get(target: any, property: string | symbol) {
      switch (property) {
        case "then":
          return (onFulfilled?: any, onRejected?: any) =>
            target
              .then((value: any) => metering.instrument(value), rethrowMetered)
              .then(onFulfilled, onRejected);
        case "catch":
          return (onRejected?: any) => proxy.then(undefined, onRejected);
        case "finally":
          return (onFinally?: any) => proxy.then().finally(onFinally);
        case "asResponse":
          return () =>
            target
              .asResponse()
              .then((response: Response) => metering.meterRawResponse(response), rethrowMetered);
        case "withResponse":
          return () =>
            target.withResponse().then(
              (result: any) => ({
                ...result,
                data: metering.instrument(result.data),
              }),
              rethrowMetered,
            );
        case "_responseProps":
          if (typeof target._responseProps !== "function") return forwardMember(property);
          return () =>
            target._responseProps().then((props: any) => {
              if (props?.response) metering.meterRawResponse(props.response);
              return props;
            }, rethrowMetered);
        case "_thenUnwrap":
          return (transform: any) => {
            const unwrapped = target._thenUnwrap((value: any, props: any) =>
              transform(metering.instrument(value), props),
            );
            unwrapped.catch((error: any) => metering.recordFailure(error));
            return unwrapped;
          };
        default:
          return forwardMember(property);
      }
    },
  });

  return proxy;
}

function patchedBetaCreateMethod(
  this: any,
  originals: OriginalMethods,
  params: any,
  options?: any,
): any {
  const context = createCallContext(this, params);
  enforcePreCallRules(context.enforcementScope);
  const { usageMetadata: _, ...cleanParams } = params;

  return instrumentBetaPromise(
    originals.create.call(this, cleanParams, options),
    createBetaMetering(context, !!params.stream),
  );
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

function meterStreamHelper(stream: any, context: AnthropicCallContext): void {
  const recorder = createStreamRecorder(context);

  stream.on("streamEvent", (event: any) => recorder.record(event));
  stream.on("finalMessage", () => recorder.meter());
  stream.on("end", () => {
    if (stream.aborted) {
      recorder.meter("cancelled");
      return;
    }
    if (stream.errored) {
      recorder.meterError();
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
