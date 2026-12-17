import OpenAI from "openai";
import { Stream } from "openai/core/streaming";
import { createReveniumConfig, drain } from "../../helpers/fixtures";

jest.mock("../../../src/_core/metering/api-client", () => ({
  sendToRevenium: jest.fn().mockResolvedValue(undefined),
}));

let setConfig: typeof import("../../../src/_core/config/manager").setConfig;
let resetConfig: typeof import("../../../src/_core/config/manager").resetConfig;
let sendToRevenium: typeof import("../../../src/_core/metering/api-client").sendToRevenium;
let CompletionsInterface: typeof import("../../../src/perplexity/middleware").CompletionsInterface;
let applyMeteringReply: typeof import("../../../src/_core/enforcement/metering-blocks").applyMeteringReply;

const TOKEN_USAGE = { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 };
const REPORTED_COST = { input_tokens_cost: 0.011, output_tokens_cost: 0.003, total_cost: 0.014 };
const METERED_COST = { inputTokenCost: 0.011, outputTokenCost: 0.003, totalCost: 0.014 };
const METERED_TOKENS = { inputTokenCount: 11, outputTokenCount: 3, totalTokenCount: 14 };
const CHAT_REQUEST = { model: "sonar", messages: [{ role: "user" as const, content: "hi" }] };
const CONTENT_CHUNK = { choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] };
const STOP_CHUNK = { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
const REPORTED_USAGE_CHUNK = { choices: [], usage: { ...TOKEN_USAGE, cost: REPORTED_COST } };

const providerChunks = () => [CONTENT_CHUNK, STOP_CHUNK, REPORTED_USAGE_CHUNK];

function chunksOf(chunks: Record<string, unknown>[]): AsyncGenerator<Record<string, unknown>> {
  return (async function* () {
    yield* chunks;
  })();
}

function abortableChunks(signal: AbortSignal): AsyncGenerator<Record<string, unknown>> {
  return (async function* () {
    for (const chunk of providerChunks()) {
      if (signal.aborted) return;
      yield chunk;
    }
  })();
}

async function flushPromises(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

function wirePayload(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(jest.mocked(sendToRevenium).mock.calls[0][0]));
}

function buildCompletions(create: jest.Mock): InstanceType<typeof CompletionsInterface> {
  return new CompletionsInterface(
    { chat: { completions: { create } } } as unknown as OpenAI,
    createReveniumConfig(),
  );
}

function chatCompletion(usage: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "chatcmpl-perplexity-metering-001",
    object: "chat.completion",
    model: "sonar",
    choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
    usage,
  };
}

function openStream(chunks: Record<string, unknown>[]): Promise<AsyncIterable<unknown>> {
  const create = jest.fn().mockImplementation(async function* () {
    yield* chunks;
  });
  return buildCompletions(create).createStreaming({ ...CHAT_REQUEST, stream: true });
}

async function meterChat(usage: Record<string, unknown>): Promise<void> {
  const create = jest.fn().mockResolvedValue(chatCompletion(usage));
  await buildCompletions(create).create(CHAT_REQUEST);
  await flushPromises();
}

beforeEach(async () => {
  jest.resetModules();

  const manager = await import("../../../src/_core/config/manager");
  const apiClient = await import("../../../src/_core/metering/api-client");
  const middleware = await import("../../../src/perplexity/middleware");
  const meteringBlocks = await import("../../../src/_core/enforcement/metering-blocks");

  setConfig = manager.setConfig;
  resetConfig = manager.resetConfig;
  sendToRevenium = apiClient.sendToRevenium;
  CompletionsInterface = middleware.CompletionsInterface;
  applyMeteringReply = meteringBlocks.applyMeteringReply;

  setConfig(createReveniumConfig());
});

afterEach(() => {
  resetConfig();
  jest.restoreAllMocks();
});

describe("Perplexity chat metering", () => {
  it("sends the Perplexity-reported cost on a non-streamed chat", async () => {
    await meterChat({ ...TOKEN_USAGE, cost: REPORTED_COST });

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        ...METERED_TOKENS,
        ...METERED_COST,
        isStreamed: false,
        middlewareSource: "revenium-perplexity-node",
      }),
      expect.anything(),
    );
  });

  it("omits the cost when Perplexity does not report one", async () => {
    await meterChat(TOKEN_USAGE);

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(jest.mocked(sendToRevenium).mock.calls[0][0]).not.toHaveProperty("totalCost");
  });

  it("sends the Perplexity-reported cost on a streamed chat", async () => {
    const stream = await openStream([CONTENT_CHUNK, STOP_CHUNK, REPORTED_USAGE_CHUNK]);
    for await (const _chunk of stream) {
      void _chunk;
    }
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ ...METERED_TOKENS, ...METERED_COST, isStreamed: true }),
      expect.anything(),
    );
  });

  it("sends a zero request temperature on a non-streamed chat", async () => {
    const create = jest.fn().mockResolvedValue(chatCompletion(TOKEN_USAGE));
    await buildCompletions(create).create({ ...CHAT_REQUEST, temperature: 0 });
    await flushPromises();

    expect(jest.mocked(sendToRevenium).mock.calls[0][0]).toMatchObject({ temperature: 0 });
  });

  it("sends the request temperature on a chat the provider rejects", async () => {
    const create = jest.fn().mockRejectedValue(new Error("provider down"));

    await expect(
      buildCompletions(create).create({ ...CHAT_REQUEST, temperature: 0.4 }),
    ).rejects.toThrow("provider down");
    await flushPromises();

    expect(jest.mocked(sendToRevenium).mock.calls[0][0]).toMatchObject({
      temperature: 0.4,
      stopReason: "ERROR",
    });
  });

  it("sends the request temperature on a streamed chat", async () => {
    const create = jest.fn().mockImplementation(async function* () {
      yield* providerChunks();
    });
    const stream = await buildCompletions(create).createStreaming({
      ...CHAT_REQUEST,
      temperature: 0.5,
      stream: true,
    });
    for await (const _chunk of stream) {
      void _chunk;
    }
    await flushPromises();

    expect(jest.mocked(sendToRevenium).mock.calls[0][0]).toMatchObject({ temperature: 0.5 });
  });

  it("sends the Perplexity-reported cost when the caller stops reading a streamed chat", async () => {
    const stream = await openStream([REPORTED_USAGE_CHUNK, CONTENT_CHUNK, STOP_CHUNK]);
    for await (const _chunk of stream) {
      void _chunk;
      break;
    }
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        ...METERED_TOKENS,
        ...METERED_COST,
        isStreamed: true,
        stopReason: "CANCELLED",
      }),
      expect.anything(),
    );
  });

  it("keeps the finish reason when the caller stops reading after Perplexity finished the answer", async () => {
    const stream = await openStream([STOP_CHUNK, REPORTED_USAGE_CHUNK]);
    for await (const _chunk of stream) {
      void _chunk;
      break;
    }
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ isStreamed: true, stopReason: "END" }),
      expect.anything(),
    );
  });

  it("meters a streamed chat whose provider stream was aborted through its controller as CANCELLED", async () => {
    const controller = new AbortController();
    const create = jest
      .fn()
      .mockResolvedValue(new Stream(() => abortableChunks(controller.signal), controller));

    const stream = await buildCompletions(create).createStreaming({
      ...CHAT_REQUEST,
      stream: true,
    });
    for await (const _chunk of stream) {
      void _chunk;
      controller.abort();
    }
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ isStreamed: true, stopReason: "CANCELLED" }),
      expect.anything(),
    );
  });
});

describe("Perplexity create with stream: true", () => {
  async function readAll(stream: AsyncIterable<unknown>): Promise<unknown[]> {
    const received: unknown[] = [];
    for await (const chunk of stream) {
      received.push(chunk);
    }
    await flushPromises();
    return received;
  }

  function streamedCreate(create: jest.Mock): Promise<Stream<Record<string, unknown>>> {
    return buildCompletions(create).create({ ...CHAT_REQUEST, stream: true });
  }

  it("meters a create call with stream: true once with the Perplexity-reported tokens and cost", async () => {
    const create = jest.fn().mockImplementation(() => chunksOf(providerChunks()));

    await readAll(await streamedCreate(create));

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        ...METERED_TOKENS,
        ...METERED_COST,
        isStreamed: true,
        stopReason: "END",
      }),
      expect.anything(),
    );
  });

  it("returns the real OpenAI Stream itself and delivers every chunk unchanged", async () => {
    const controller = new AbortController();
    const providerStream = new Stream(() => chunksOf(providerChunks()), controller);

    const stream = await streamedCreate(jest.fn().mockResolvedValue(providerStream));
    await flushPromises();

    expect(stream).toBe(providerStream);
    expect(stream.controller).toBe(controller);
    expect(sendToRevenium).not.toHaveBeenCalled();

    expect(await readAll(stream)).toEqual(providerChunks());
    expect(sendToRevenium).toHaveBeenCalledTimes(1);
  });

  it("meters a real OpenAI Stream split with tee() once", async () => {
    const providerStream = new Stream(() => chunksOf(providerChunks()), new AbortController());

    const [left, right] = (await streamedCreate(jest.fn().mockResolvedValue(providerStream))).tee();
    const [leftChunks, rightChunks] = await Promise.all([readAll(left), readAll(right)]);

    expect(leftChunks).toEqual(providerChunks());
    expect(rightChunks).toEqual(providerChunks());
    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ ...METERED_TOKENS, isStreamed: true, stopReason: "END" }),
      expect.anything(),
    );
  });

  it("meters a real OpenAI Stream read through toReadableStream() once", async () => {
    const providerStream = new Stream(() => chunksOf(providerChunks()), new AbortController());

    const stream = await streamedCreate(jest.fn().mockResolvedValue(providerStream));
    const reader = stream.toReadableStream().getReader();
    let read = await reader.read();
    while (!read.done) read = await reader.read();
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        ...METERED_TOKENS,
        ...METERED_COST,
        isStreamed: true,
        stopReason: "END",
      }),
      expect.anything(),
    );
  });

  it("meters an abandoned stream once as CANCELLED", async () => {
    const providerStream = new Stream(() => chunksOf(providerChunks()), new AbortController());

    const stream = await streamedCreate(jest.fn().mockResolvedValue(providerStream));
    for await (const chunk of stream) {
      void chunk;
      break;
    }
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "CANCELLED", isStreamed: true }),
      expect.anything(),
    );
  });

  it("meters a stream that throws mid-flight as ERROR and rethrows", async () => {
    const create = jest.fn().mockImplementation(async function* () {
      yield CONTENT_CHUNK;
      throw new Error("stream broke");
    });

    await expect(readAll(await streamedCreate(create))).rejects.toThrow("stream broke");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        stopReason: "ERROR",
        isStreamed: true,
        errorReason: "stream broke",
      }),
      expect.anything(),
    );
  });

  it("sends the provider's reason without a status for a stream that fails mid-flight", async () => {
    const refusal = new OpenAI.APIError(
      undefined,
      { message: "Too many requests to sonar" },
      undefined,
      new Headers(),
    );
    const create = jest.fn().mockImplementation(async function* () {
      yield CONTENT_CHUNK;
      throw refusal;
    });

    await expect(readAll(await streamedCreate(create))).rejects.toBe(refusal);
    await flushPromises();

    expect(wirePayload()).toMatchObject({
      stopReason: "ERROR",
      isStreamed: true,
      errorReason: expect.stringContaining("Too many requests"),
    });
    expect(wirePayload()).not.toHaveProperty("errorCode");
  });

  it("sends no error reason when the user aborts the stream through its controller", async () => {
    const controller = new AbortController();
    const providerStream = new Stream(() => abortableChunks(controller.signal), controller);

    const stream = await streamedCreate(jest.fn().mockResolvedValue(providerStream));
    for await (const chunk of stream) {
      void chunk;
      stream.controller.abort();
    }
    await flushPromises();

    expect(wirePayload()).toMatchObject({ stopReason: "CANCELLED", isStreamed: true });
    expect(wirePayload()).not.toHaveProperty("errorReason");
    expect(wirePayload()).not.toHaveProperty("errorCode");
  });

  it("sends no extra record when the returned stream is iterated again", async () => {
    const providerStream = new Stream(() => chunksOf(providerChunks()), new AbortController());

    const stream = await streamedCreate(jest.fn().mockResolvedValue(providerStream));
    await readAll(stream);
    await readAll(stream);

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ ...METERED_TOKENS, stopReason: "END" }),
      expect.anything(),
    );
  });

  it("meters a real OpenAI Stream aborted through its controller as CANCELLED", async () => {
    const controller = new AbortController();
    const providerStream = new Stream(() => abortableChunks(controller.signal), controller);

    const stream = await streamedCreate(jest.fn().mockResolvedValue(providerStream));

    const seen: unknown[] = [];
    for await (const chunk of stream) {
      seen.push(chunk);
      stream.controller.abort();
    }
    await flushPromises();

    expect(seen).toHaveLength(1);
    expect(controller.signal.aborted).toBe(true);
    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "CANCELLED", isStreamed: true }),
      expect.anything(),
    );
  });

  it("meters a rejection before the stream exists once as ERROR", async () => {
    const create = jest.fn().mockRejectedValue(new Error("stream rejected"));

    await expect(streamedCreate(create)).rejects.toThrow("stream rejected");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "ERROR", isStreamed: true, model: "sonar" }),
      expect.anything(),
    );
  });
});

describe("Perplexity cost limit directive", () => {
  const blockReply = {
    enforcement: { action: "BLOCK", ruleName: "stub-cap", message: "Daily cap reached" },
  };
  const metadata = { subscriber: { id: "sub-1" } };

  async function blockFromMeteredScope(): Promise<void> {
    await flushPromises();
    const [, scope] = (sendToRevenium as jest.Mock).mock.calls[0];
    expect(scope).toMatchObject({ subscriberId: "sub-1", model: "sonar", provider: "Perplexity" });
    applyMeteringReply(createReveniumConfig().reveniumApiKey, scope, performance.now(), blockReply);
  }

  it("refuses the next chat for the scope the record was metered under", async () => {
    const create = jest.fn().mockResolvedValue(chatCompletion(TOKEN_USAGE));
    const completions = buildCompletions(create);

    await completions.create(CHAT_REQUEST, metadata);
    await blockFromMeteredScope();

    await expect(completions.create(CHAT_REQUEST, metadata)).rejects.toThrow("Daily cap reached");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("refuses the next streamed chat for the scope the stream was metered under", async () => {
    const create = jest.fn().mockImplementation(async function* () {
      yield* [CONTENT_CHUNK, STOP_CHUNK];
    });
    const completions = buildCompletions(create);

    for await (const chunk of await completions.createStreaming(
      { ...CHAT_REQUEST, stream: true },
      metadata,
    )) {
      void chunk;
    }
    await blockFromMeteredScope();

    await expect(
      completions.createStreaming({ ...CHAT_REQUEST, stream: true }, metadata),
    ).rejects.toThrow("Daily cap reached");
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe("Perplexity usage metadata placed inside the request", () => {
  const usageMetadata = {
    subscriber: { id: "sub-1", email: "a@example.com" },
    traceId: "trace-1",
    agenticJobId: "job-1",
    organizationName: "org-1",
  };
  const requestWithMetadata = { ...CHAT_REQUEST, usageMetadata };
  const blockReply = {
    enforcement: { action: "BLOCK", ruleName: "stub-cap", message: "Daily cap reached" },
  };

  type Method = "create" | "createStreaming" | "create stream";

  function stubFor(method: Method): jest.Mock {
    return method === "create"
      ? jest.fn().mockResolvedValue(chatCompletion(TOKEN_USAGE))
      : jest.fn().mockImplementation(async function* () {
          yield* [CONTENT_CHUNK, STOP_CHUNK];
        });
  }

  function rejectingStub(): jest.Mock {
    return jest.fn().mockRejectedValue(new Error("provider failed"));
  }

  async function call(
    method: Method,
    create: jest.Mock,
    params: Record<string, unknown> = requestWithMetadata,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    const completions = buildCompletions(create);
    const request = (method === "create" ? params : { ...params, stream: true }) as never;
    const response =
      method === "createStreaming"
        ? await completions.createStreaming(request, metadata)
        : await completions.create(request, metadata);
    if (method !== "create") await drain(response);
    await flushPromises();
  }

  function sentRecord(): Record<string, unknown> {
    return jest.mocked(sendToRevenium).mock.calls[0][0] as unknown as Record<string, unknown>;
  }

  it.each<Method>(["create", "createStreaming", "create stream"])(
    "%s records usage metadata from the request and does not send it to Perplexity",
    async (method) => {
      const create = stubFor(method);

      await call(method, create);

      expect(create.mock.calls[0][0]).not.toHaveProperty("usageMetadata");
      expect(JSON.stringify(create.mock.calls[0][0])).not.toContain("a@example.com");
      expect(sentRecord()).toMatchObject({
        subscriber: expect.objectContaining({ id: "sub-1" }),
        traceId: "trace-1",
        agenticJobId: "job-1",
        organizationName: "org-1",
      });
      expect(jest.mocked(sendToRevenium).mock.calls[0][1]).toMatchObject({
        subscriberId: "sub-1",
        provider: "Perplexity",
      });
      expect(requestWithMetadata.usageMetadata).toBe(usageMetadata);
    },
  );

  it.each<Method>(["create", "createStreaming", "create stream"])(
    "%s keeps the request metadata on the error record and still does not send it",
    async (method) => {
      const create = rejectingStub();

      await expect(call(method, create)).rejects.toThrow("provider failed");
      await flushPromises();

      expect(create.mock.calls[0][0]).not.toHaveProperty("usageMetadata");
      expect(sentRecord()).toMatchObject({
        subscriber: expect.objectContaining({ id: "sub-1" }),
        stopReason: "ERROR",
        isStreamed: method !== "create",
      });
    },
  );

  it.each<Method>(["create", "createStreaming", "create stream"])(
    "%s refuses the next call for the scope the request metadata was metered under",
    async (method) => {
      const create = stubFor(method);

      await call(method, create);
      const [, scope] = jest.mocked(sendToRevenium).mock.calls[0];
      expect(scope).toMatchObject({ subscriberId: "sub-1", provider: "Perplexity" });
      applyMeteringReply(
        createReveniumConfig().reveniumApiKey,
        scope as never,
        performance.now(),
        blockReply,
      );

      await expect(call(method, create)).rejects.toThrow("Daily cap reached");
      expect(create).toHaveBeenCalledTimes(1);
    },
  );

  it.each<Method>(["create", "createStreaming", "create stream"])(
    "%s stores prompt text when capturePrompts is set inside the request",
    async (method) => {
      const create = stubFor(method);
      const params = { ...CHAT_REQUEST, usageMetadata: { ...usageMetadata, capturePrompts: true } };

      await call(method, create, params);

      expect(sentRecord()).toMatchObject({ inputMessages: expect.stringContaining("hi") });
    },
  );

  it.each<Method>(["create", "createStreaming", "create stream"])(
    "%s withholds prompt text when capturePrompts is false inside the request and capture is on in the config",
    async (method) => {
      setConfig(createReveniumConfig({ capturePrompts: true }));
      const create = stubFor(method);
      const params = {
        ...CHAT_REQUEST,
        usageMetadata: { ...usageMetadata, capturePrompts: false },
      };

      await call(method, create, params);

      expect(sentRecord().inputMessages).toBeUndefined();
      expect(sentRecord().outputResponse).toBeUndefined();
    },
  );

  it.each<Method>(["create", "createStreaming"])(
    "%s uses the second argument whole when the request also carries metadata",
    async (method) => {
      const create = stubFor(method);

      await call(method, create, requestWithMetadata, { subscriber: { id: "sub-2" } });

      expect(create.mock.calls[0][0]).not.toHaveProperty("usageMetadata");
      expect(sentRecord().subscriber).toMatchObject({ id: "sub-2" });
      expect(sentRecord().traceId).not.toBe("trace-1");
    },
  );

  it.each<Method>(["create", "createStreaming"])(
    "%s strips an empty usageMetadata object from the request",
    async (method) => {
      const create = stubFor(method);

      await call(method, create, { ...CHAT_REQUEST, usageMetadata: {} });

      expect(create.mock.calls[0][0]).not.toHaveProperty("usageMetadata");
      expect(sendToRevenium).toHaveBeenCalledTimes(1);
    },
  );
});

describe("Perplexity chats the provider refuses", () => {
  const rateLimited = () =>
    OpenAI.APIError.generate(
      429,
      { error: { message: "Too many requests to sonar" } },
      undefined,
      new Headers(),
    );

  it("sends the status code and the provider's reason when a chat is rate limited", async () => {
    const refusal = rateLimited();

    await expect(
      buildCompletions(jest.fn().mockRejectedValue(refusal)).create(CHAT_REQUEST),
    ).rejects.toBe(refusal);
    await flushPromises();

    expect(wirePayload()).toMatchObject({
      stopReason: "ERROR",
      errorCode: 429,
      errorReason: expect.stringContaining("Too many requests"),
    });
    expect(wirePayload()).not.toHaveProperty("billingSkipped");
  });

  it("sends neither an error code nor an error reason for a successful chat", async () => {
    await meterChat(TOKEN_USAGE);

    expect(wirePayload()).toMatchObject({ stopReason: "END", ...METERED_TOKENS });
    expect(wirePayload()).not.toHaveProperty("errorCode");
    expect(wirePayload()).not.toHaveProperty("errorReason");
  });
});
