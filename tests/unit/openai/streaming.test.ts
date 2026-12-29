import OpenAI from "openai";
import { Stream } from "openai/core/streaming";
import type { ProviderInfo } from "../../../src/openai/provider-detection";
import { createReveniumConfig } from "../../helpers/fixtures";

jest.mock("../../../src/_core/metering/api-client", () => ({
  sendToRevenium: jest.fn().mockResolvedValue(undefined),
}));

let setConfig: typeof import("../../../src/_core/config/manager").setConfig;
let resetConfig: typeof import("../../../src/_core/config/manager").resetConfig;
let sendToRevenium: typeof import("../../../src/_core/metering/api-client").sendToRevenium;
let CompletionsInterface: typeof import("../../../src/openai/middleware").CompletionsInterface;
let Provider: typeof import("../../../src/openai/provider-detection").Provider;

interface StreamOptions {
  model?: string;
  providerInfo?: ProviderInfo;
}

async function flushPromises(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("StreamingWrapper metering", () => {
  const usageChunk = {
    choices: [],
    usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
  };
  const meteredUsage = { inputTokenCount: 15, outputTokenCount: 5, totalTokenCount: 20 };
  const cacheWriteUsageChunk = {
    choices: [],
    usage: {
      prompt_tokens: 10000,
      completion_tokens: 50,
      total_tokens: 10050,
      prompt_tokens_details: { cached_tokens: 4000, cache_write_tokens: 3000 },
    },
  };
  const cacheWriteMeteredUsage = {
    inputTokenCount: 7000,
    cacheCreationTokenCount: 3000,
    cacheReadTokenCount: 4000,
    totalTokenCount: 10050,
  };

  function contentChunk(): Record<string, unknown> {
    return { choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] };
  }

  function finishChunk(finishReason: string, index = 0): Record<string, unknown> {
    return { choices: [{ index, delta: {}, finish_reason: finishReason }] };
  }

  function buildInterface(
    create: jest.Mock,
    providerInfo?: ProviderInfo,
  ): InstanceType<typeof CompletionsInterface> {
    return new CompletionsInterface(
      { chat: { completions: { create } } } as unknown as OpenAI,
      createReveniumConfig(),
      providerInfo ?? { provider: Provider.OPENAI, isAzure: false },
    );
  }

  function chunksOf(
    chunks: Array<Record<string, unknown>>,
  ): AsyncGenerator<OpenAI.ChatCompletionChunk> {
    return (async function* () {
      for (const chunk of chunks) {
        yield chunk as unknown as OpenAI.ChatCompletionChunk;
      }
    })();
  }

  function streamOf(chunks: Array<Record<string, unknown>>): jest.Mock {
    return jest.fn().mockImplementation(() => chunksOf(chunks));
  }

  async function drain(
    stream: AsyncIterable<OpenAI.ChatCompletionChunk>,
  ): Promise<OpenAI.ChatCompletionChunk[]> {
    const received: OpenAI.ChatCompletionChunk[] = [];
    for await (const chunk of stream) {
      received.push(chunk);
    }
    await flushPromises();
    return received;
  }

  async function meterStream(
    chunks: Array<Record<string, unknown>>,
    options: StreamOptions = {},
  ): Promise<void> {
    await meterStreamFrom(streamOf(chunks), options);
  }

  function openStream(create: jest.Mock, options: StreamOptions = {}) {
    return buildInterface(create, options.providerInfo).createStreaming({
      model: options.model ?? "gpt-4.1-nano",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    });
  }

  async function meterStreamFrom(create: jest.Mock, options: StreamOptions = {}): Promise<void> {
    await drain(await openStream(create, options));
  }

  beforeEach(async () => {
    jest.resetModules();

    const manager = await import("../../../src/_core/config/manager");
    const apiClient = await import("../../../src/_core/metering/api-client");
    const middleware = await import("../../../src/openai/middleware");
    const providerDetection = await import("../../../src/openai/provider-detection");

    setConfig = manager.setConfig;
    resetConfig = manager.resetConfig;
    sendToRevenium = apiClient.sendToRevenium;
    CompletionsInterface = middleware.CompletionsInterface;
    Provider = providerDetection.Provider;

    setConfig(createReveniumConfig());
    jest.mocked(sendToRevenium).mockClear();
  });

  afterEach(() => {
    resetConfig();
    jest.restoreAllMocks();
  });

  it("meters a streamed chat with the input less the cache write", async () => {
    await meterStream([contentChunk(), finishChunk("stop"), cacheWriteUsageChunk]);

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining(cacheWriteMeteredUsage),
      expect.anything(),
    );
  });

  it("meters a streamed chat cut off at the token limit as TOKEN_LIMIT", async () => {
    await meterStream([contentChunk(), finishChunk("length"), usageChunk]);

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "TOKEN_LIMIT", isStreamed: true }),
      expect.anything(),
    );
  });

  it("meters a streamed content-filter stop as CONTENT_FILTER", async () => {
    await meterStream([contentChunk(), finishChunk("content_filter"), usageChunk]);

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "CONTENT_FILTER", isStreamed: true }),
      expect.anything(),
    );
  });

  it("meters a streamed content-filter stop reported in uppercase as CONTENT_FILTER", async () => {
    await meterStream([contentChunk(), finishChunk("CONTENT_FILTER"), usageChunk]);

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "CONTENT_FILTER" }),
      expect.anything(),
    );
  });

  it("meters a streamed normal stop as END", async () => {
    await meterStream([contentChunk(), finishChunk("stop"), usageChunk]);

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "END" }),
      expect.anything(),
    );
  });

  it("meters a stream with no finish reason as END", async () => {
    await meterStream([contentChunk(), usageChunk]);

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "END" }),
      expect.anything(),
    );
  });

  it("ignores a finish reason reported only on a non-zero choice index and meters END", async () => {
    await meterStream([contentChunk(), finishChunk("length", 1), usageChunk]);

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "END" }),
      expect.anything(),
    );
  });

  it("meters a finish reason carried by a choice with no index", async () => {
    await meterStream([
      contentChunk(),
      { choices: [{ delta: {}, finish_reason: "length" }] },
      usageChunk,
    ]);

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "TOKEN_LIMIT" }),
      expect.anything(),
    );
  });

  it("meters the reported finish reason when the caller stops on the finish chunk", async () => {
    const stream = await buildInterface(
      streamOf([contentChunk(), finishChunk("length"), usageChunk]),
    ).createStreaming({
      model: "gpt-4.1-nano",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    });

    for await (const chunk of stream) {
      const [choice] = (chunk as OpenAI.ChatCompletionChunk).choices;
      if (choice?.finish_reason) break;
    }
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "TOKEN_LIMIT" }),
      expect.anything(),
    );
  });

  it("meters a stream that throws mid-flight as ERROR", async () => {
    const create = jest.fn().mockImplementation(async function* () {
      yield contentChunk();
      yield finishChunk("length");
      throw new Error("stream broke");
    });

    const stream = await buildInterface(create).createStreaming({
      model: "gpt-4.1-nano",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    });

    await expect(
      (async () => {
        for await (const chunk of stream) {
          expect(chunk).toBeDefined();
        }
      })(),
    ).rejects.toThrow("stream broke");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "ERROR", errorReason: "stream broke" }),
      expect.anything(),
    );
    expect(jest.mocked(sendToRevenium).mock.calls[0][0]).not.toHaveProperty("errorCode");
  });

  it("meters an abandoned stream as CANCELLED", async () => {
    const stream = await buildInterface(
      streamOf([contentChunk(), finishChunk("length"), usageChunk]),
    ).createStreaming({
      model: "gpt-4.1-nano",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    });

    for await (const chunk of stream) {
      expect(chunk).toBeDefined();
      break;
    }
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "CANCELLED" }),
      expect.anything(),
    );
  });

  it("meters a rejection before the stream exists once as ERROR", async () => {
    const create = jest.fn().mockRejectedValue(new Error("stream rejected"));

    await expect(openStream(create)).rejects.toThrow("stream rejected");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "ERROR", isStreamed: true, model: "gpt-4.1-nano" }),
      expect.anything(),
    );
  });

  describe("caller-visible stream", () => {
    async function receiveStream(
      create: jest.Mock,
      streamOptions?: OpenAI.ChatCompletionStreamOptions,
    ): Promise<OpenAI.ChatCompletionChunk[]> {
      return drain(
        await buildInterface(create).createStreaming({
          model: "gpt-4.1-nano",
          messages: [{ role: "user", content: "hello" }],
          stream: true,
          stream_options: streamOptions,
        }),
      );
    }

    it("hides the injected usage chunk from a caller who did not request usage", async () => {
      const received = await receiveStream(
        streamOf([contentChunk(), finishChunk("stop"), usageChunk]),
      );

      let out = "";
      for (const chunk of received) {
        out += chunk.choices[0].delta.content ?? "";
      }

      expect(received).toEqual([contentChunk(), finishChunk("stop")]);
      expect(out).toBe("hi");
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ ...meteredUsage, stopReason: "END" }),
        expect.anything(),
      );
    });

    it("forwards the usage chunk to a caller who requested include_usage alongside other options", async () => {
      const create = streamOf([contentChunk(), finishChunk("stop"), usageChunk]);

      const received = await receiveStream(create, {
        include_usage: true,
        include_obfuscation: false,
      });

      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          stream_options: { include_usage: true, include_obfuscation: false },
        }),
      );
      expect(received).toHaveLength(3);
      expect(received[2]).toEqual(usageChunk);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ ...meteredUsage, stopReason: "END" }),
        expect.anything(),
      );
    });

    it("hides the usage chunk from a caller who explicitly disabled include_usage", async () => {
      const create = streamOf([contentChunk(), finishChunk("stop"), usageChunk]);

      const received = await receiveStream(create, { include_usage: false });

      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ stream_options: { include_usage: true } }),
      );
      expect(received).toEqual([contentChunk(), finishChunk("stop")]);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ ...meteredUsage, stopReason: "END" }),
        expect.anything(),
      );
    });

    it("forwards the Azure content-filter chunk that carries no choices and no usage", async () => {
      const promptFilterChunk = {
        id: "",
        model: "",
        choices: [],
        prompt_filter_results: [{ prompt_index: 0 }],
      };

      const received = await receiveStream(
        streamOf([promptFilterChunk, contentChunk(), finishChunk("stop"), usageChunk]),
      );

      expect(received).toEqual([promptFilterChunk, contentChunk(), finishChunk("stop")]);
    });

    it("keeps the caller's other stream options", async () => {
      const create = streamOf([contentChunk(), finishChunk("stop"), usageChunk]);

      const received = await receiveStream(create, { include_obfuscation: false });

      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          stream_options: { include_obfuscation: false, include_usage: true },
        }),
      );
      expect(received).toEqual([contentChunk(), finishChunk("stop")]);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ ...meteredUsage, stopReason: "END" }),
        expect.anything(),
      );
    });
  });

  describe("streamed model name", () => {
    const deploymentName = "acme-prod-chat";
    const providerModel = "gpt-4o-2024-08-06";

    const azure = (): ProviderInfo => ({ provider: Provider.AZURE_OPENAI, isAzure: true });

    const meterAzureStream = (chunks: Array<Record<string, unknown>>): Promise<void> =>
      meterStream(chunks, { model: deploymentName, providerInfo: azure() });

    it("meters the model the provider returned, not the Azure deployment name", async () => {
      await meterAzureStream([
        { ...contentChunk(), model: providerModel },
        { ...finishChunk("stop"), model: providerModel },
        { ...usageChunk, model: providerModel },
      ]);

      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ model: providerModel, provider: "Azure", isStreamed: true }),
        expect.anything(),
      );
    });

    it("records the same model for streamed and non-streamed chats on one deployment", async () => {
      const completion = jest.fn().mockResolvedValue({
        id: "chatcmpl-1",
        model: providerModel,
        choices: [
          { index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
      });

      await buildInterface(completion, azure()).create({
        model: deploymentName,
        messages: [{ role: "user", content: "hello" }],
      });
      await flushPromises();

      await meterAzureStream([
        { ...contentChunk(), model: providerModel },
        { ...finishChunk("stop"), model: providerModel },
        { ...usageChunk, model: providerModel },
      ]);

      const meteredModels = jest
        .mocked(sendToRevenium)
        .mock.calls.map(([payload]) => (payload as { model: string }).model);

      expect(meteredModels).toEqual([providerModel, providerModel]);
    });

    it("meters a plain OpenAI stream under the dated model the chunks report", async () => {
      await meterStream(
        [
          { ...contentChunk(), model: providerModel },
          { ...finishChunk("stop"), model: providerModel },
          { ...usageChunk, model: providerModel },
        ],
        { model: "gpt-4o" },
      );

      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ model: providerModel }),
        expect.anything(),
      );
    });

    it("keeps the first model when a later chunk reports a different one", async () => {
      await meterAzureStream([
        { ...contentChunk(), model: providerModel },
        { ...finishChunk("stop"), model: "gpt-4o-mini-2024-07-18" },
        { ...usageChunk, model: "gpt-4o-mini-2024-07-18" },
      ]);

      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ model: providerModel }),
        expect.anything(),
      );
    });

    it("skips the leading Azure content-filter chunk and meters the first real model", async () => {
      await meterAzureStream([
        { id: "", model: "", choices: [], prompt_filter_results: [{ prompt_index: 0 }] },
        { ...contentChunk(), model: providerModel },
        { ...finishChunk("stop"), model: providerModel },
        { ...usageChunk, model: providerModel },
      ]);

      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ model: providerModel }),
        expect.anything(),
      );
    });

    it("uses the provider model when the caller abandons the stream", async () => {
      const stream = await buildInterface(
        streamOf([
          { ...contentChunk(), model: providerModel },
          { ...finishChunk("stop"), model: providerModel },
          { ...usageChunk, model: providerModel },
        ]),
        azure(),
      ).createStreaming({
        model: deploymentName,
        messages: [{ role: "user", content: "hello" }],
        stream: true,
      });

      for await (const chunk of stream) {
        expect(chunk).toBeDefined();
        break;
      }
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ model: providerModel, stopReason: "CANCELLED" }),
        expect.anything(),
      );
    });

    it("ignores an empty model on a later chunk", async () => {
      await meterAzureStream([
        { ...contentChunk(), model: providerModel },
        { ...finishChunk("stop"), model: "" },
        { ...usageChunk, model: "" },
      ]);

      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ model: providerModel }),
        expect.anything(),
      );
    });

    it("uses the provider model on the error path", async () => {
      const create = jest.fn().mockImplementation(async function* () {
        yield { ...contentChunk(), model: providerModel };
        throw new Error("stream broke");
      });

      const stream = await buildInterface(create, azure()).createStreaming({
        model: deploymentName,
        messages: [{ role: "user", content: "hello" }],
        stream: true,
      });

      await expect(
        (async () => {
          for await (const chunk of stream) {
            expect(chunk).toBeDefined();
          }
        })(),
      ).rejects.toThrow("stream broke");
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ model: providerModel, stopReason: "ERROR" }),
        expect.anything(),
      );
    });
  });

  describe("streamed timing", () => {
    const headersWaitMs = 500;
    const firstTokenWaitMs = 20;
    let clock: number;

    beforeEach(() => {
      clock = 1_000;
      jest.spyOn(Date, "now").mockImplementation(() => clock);
    });

    function providerAnsweringAfterHeadersWait(
      body: () => AsyncGenerator<Record<string, unknown>>,
    ): jest.Mock {
      return jest.fn().mockImplementation(async () => {
        clock += headersWaitMs;
        return body();
      });
    }

    it.each([
      { name: "OpenAI", isAzure: false },
      { name: "Azure", isAzure: true },
    ])("measures a streamed $name chat from the provider call", async ({ name, isAzure }) => {
      const create = providerAnsweringAfterHeadersWait(async function* () {
        clock += firstTokenWaitMs;
        yield contentChunk();
        yield finishChunk("stop");
        yield usageChunk;
      });
      const providerInfo: ProviderInfo = {
        provider: isAzure ? Provider.AZURE_OPENAI : Provider.OPENAI,
        isAzure,
      };

      await meterStreamFrom(create, { providerInfo });

      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({
          requestDuration: headersWaitMs + firstTokenWaitMs,
          timeToFirstToken: headersWaitMs + firstTokenWaitMs,
          provider: name,
          isStreamed: true,
        }),
        expect.anything(),
      );
    });

    it("measures a stream that throws mid-flight from the provider call", async () => {
      const create = providerAnsweringAfterHeadersWait(async function* () {
        yield contentChunk();
        throw new Error("stream broke");
      });

      await expect(meterStreamFrom(create)).rejects.toThrow("stream broke");
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ stopReason: "ERROR", requestDuration: headersWaitMs }),
        expect.anything(),
      );
    });

    it("measures an abandoned stream from the provider call", async () => {
      const stream = await openStream(
        providerAnsweringAfterHeadersWait(async function* () {
          clock += firstTokenWaitMs;
          yield contentChunk();
          yield contentChunk();
        }),
      );

      for await (const chunk of stream) {
        expect(chunk).toBeDefined();
        break;
      }
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({
          stopReason: "CANCELLED",
          requestDuration: headersWaitMs + firstTokenWaitMs,
          timeToFirstToken: headersWaitMs + firstTokenWaitMs,
        }),
        expect.anything(),
      );
    });
  });

  describe("create with stream: true", () => {
    const providerChunks = () => [contentChunk(), finishChunk("stop"), usageChunk];

    function abortableChunks(signal: AbortSignal): AsyncGenerator<OpenAI.ChatCompletionChunk> {
      return (async function* () {
        for (const chunk of providerChunks()) {
          if (signal.aborted) return;
          yield chunk as unknown as OpenAI.ChatCompletionChunk;
        }
      })();
    }

    function streamedCreate(
      create: jest.Mock,
      overrides: Partial<OpenAI.ChatCompletionCreateParamsStreaming> = {},
      providerInfo?: ProviderInfo,
    ): Promise<Stream<OpenAI.ChatCompletionChunk>> {
      return buildInterface(create, providerInfo).create({
        model: "gpt-4.1-nano",
        messages: [{ role: "user", content: "hello" }],
        stream: true,
        ...overrides,
      });
    }

    it("returns the provider stream itself with its controller intact", async () => {
      const controller = new AbortController();
      const providerStream = {
        controller,
        iterator: () => chunksOf(providerChunks()),
        [Symbol.asyncIterator]() {
          return this.iterator();
        },
      };

      const stream = await streamedCreate(jest.fn().mockResolvedValue(providerStream));
      await flushPromises();

      expect(stream).toBe(providerStream);
      expect(stream.controller).toBe(controller);
      expect(sendToRevenium).not.toHaveBeenCalled();

      await drain(stream);

      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ ...meteredUsage, isStreamed: true, stopReason: "END" }),
        expect.anything(),
      );
    });

    it("meters a real OpenAI Stream drained through its own read path", async () => {
      const providerStream = new Stream(() => chunksOf(providerChunks()), new AbortController());

      await drain(await streamedCreate(jest.fn().mockResolvedValue(providerStream)));

      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ ...meteredUsage, isStreamed: true, stopReason: "END" }),
        expect.anything(),
      );
    });

    it("meters a real OpenAI Stream split with tee() once", async () => {
      const providerStream = new Stream(() => chunksOf(providerChunks()), new AbortController());

      const stream = await streamedCreate(jest.fn().mockResolvedValue(providerStream));
      const [left, right] = stream.tee();
      const [leftChunks, rightChunks] = await Promise.all([drain(left), drain(right)]);

      expect(leftChunks).toEqual(rightChunks);
      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ ...meteredUsage, isStreamed: true, stopReason: "END" }),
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
        expect.objectContaining({ ...meteredUsage, isStreamed: true, stopReason: "END" }),
        expect.anything(),
      );
    });

    it("meters the input less the cache write and the write as cache creation", async () => {
      await drain(
        await streamedCreate(streamOf([contentChunk(), finishChunk("stop"), cacheWriteUsageChunk])),
      );

      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ ...cacheWriteMeteredUsage, isStreamed: true }),
        expect.anything(),
      );
    });

    it("delivers the chunks the raw client would deliver", async () => {
      const withoutUsage = await drain(await streamedCreate(streamOf(providerChunks())));
      const withUsage = await drain(
        await streamedCreate(streamOf(providerChunks()), {
          stream_options: { include_usage: true },
        }),
      );

      expect(withoutUsage).toEqual([contentChunk(), finishChunk("stop")]);
      expect(withUsage).toEqual(providerChunks());
    });

    it("hides the usage chunk from a caller who explicitly disabled include_usage", async () => {
      const received = await drain(
        await streamedCreate(streamOf(providerChunks()), {
          stream_options: { include_usage: false },
        }),
      );

      expect(received).toEqual([contentChunk(), finishChunk("stop")]);
    });

    it("asks the provider for usage while keeping the caller's stream options", async () => {
      const create = streamOf(providerChunks());
      const callerParams = {
        stream_options: { include_obfuscation: false },
        usageMetadata: { traceId: "trace-1" },
      };

      await drain(await streamedCreate(create, callerParams));

      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          stream: true,
          stream_options: { include_obfuscation: false, include_usage: true },
        }),
      );
      expect(create.mock.calls[0][0]).not.toHaveProperty("usageMetadata");
    });

    it("meters a stream without usage as zero tokens with a real stop reason, never ERROR", async () => {
      await drain(await streamedCreate(streamOf([contentChunk(), finishChunk("stop")])));

      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ totalTokenCount: 0, stopReason: "END", isStreamed: true }),
        expect.anything(),
      );
    });

    it("meters an abandoned stream once as CANCELLED", async () => {
      const stream = await streamedCreate(streamOf(providerChunks()));

      for await (const chunk of stream) {
        expect(chunk).toBeDefined();
        break;
      }
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ stopReason: "CANCELLED", isStreamed: true }),
        expect.anything(),
      );
    });

    it("meters a stream that throws mid-flight as ERROR", async () => {
      const create = jest.fn().mockImplementation(async function* () {
        yield contentChunk();
        throw new Error("stream broke");
      });

      const stream = await streamedCreate(create);

      await expect(drain(stream)).rejects.toThrow("stream broke");
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ stopReason: "ERROR", isStreamed: true }),
        expect.anything(),
      );
    });

    it("sends no extra record when the returned stream is iterated again", async () => {
      const providerStream = {
        iterator: () => chunksOf(providerChunks()),
        [Symbol.asyncIterator]() {
          return this.iterator();
        },
      };

      const stream = await streamedCreate(jest.fn().mockResolvedValue(providerStream));
      await drain(stream);
      await drain(stream);

      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ ...meteredUsage, stopReason: "END" }),
        expect.anything(),
      );
    });

    it("meters a real OpenAI Stream aborted through its controller as CANCELLED", async () => {
      const controller = new AbortController();
      const providerStream = new Stream(() => abortableChunks(controller.signal), controller);

      const stream = await streamedCreate(jest.fn().mockResolvedValue(providerStream));

      const seen: OpenAI.ChatCompletionChunk[] = [];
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
        expect.objectContaining({ stopReason: "ERROR", isStreamed: true, model: "gpt-4.1-nano" }),
        expect.anything(),
      );
    });

    it("meters an Azure streamed create under Azure with the provider's tokens", async () => {
      await drain(
        await streamedCreate(
          streamOf(providerChunks()),
          {},
          { provider: Provider.AZURE_OPENAI, isAzure: true },
        ),
      );

      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "Azure", totalTokenCount: 20, isStreamed: true }),
        expect.anything(),
      );
    });
  });

  describe("12-hour share of a cache write that LiteLLM reports", () => {
    const written1500 = {
      inputTokenCount: 500,
      outputTokenCount: 10,
      cacheCreationTokenCount: 1500,
      cacheReadTokenCount: 0,
      totalTokenCount: 2010,
    };

    const bridgedDetails = (share: unknown, thirtyMinute = 500) => ({
      cache_creation_token_details: {
        ephemeral_30m_input_tokens: thirtyMinute,
        ephemeral_12h_input_tokens: share,
      },
    });

    function bridgedUsage(extraDetails: object = {}, cacheWriteTokens = 1500) {
      return {
        prompt_tokens: 2000,
        completion_tokens: 10,
        total_tokens: 2010,
        prompt_tokens_details: {
          cached_tokens: 0,
          cache_write_tokens: cacheWriteTokens,
          ...extraDetails,
        },
      };
    }

    function sentRecord(): Record<string, unknown> {
      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      return JSON.parse(JSON.stringify(jest.mocked(sendToRevenium).mock.calls[0][0]));
    }

    function sentCounts() {
      return Object.fromEntries(
        Object.entries(sentRecord()).filter(([key]) => key.endsWith("TokenCount")),
      );
    }

    const meterBridged = (usage: object): Promise<void> =>
      meterStream([
        { id: "chatcmpl-bridged-001", ...contentChunk() },
        { id: "chatcmpl-bridged-001", ...finishChunk("stop") },
        { id: "chatcmpl-bridged-001", choices: [], usage },
      ]);

    it.each([
      [1000, 500],
      [0, 1500],
      [1500, 0],
    ])("is reported when it is %p", async (share, thirtyMinute) => {
      await meterBridged(bridgedUsage(bridgedDetails(share, thirtyMinute)));

      expect(sentCounts()).toEqual({ ...written1500, cacheCreation12hTokenCount: share });
    });

    it.each([
      ["1501", bridgedDetails(1501)],
      ["-1", bridgedDetails(-1)],
      ["1000.5", bridgedDetails(1000.5)],
      ['the string "1000"', bridgedDetails("1000")],
      ["null", bridgedDetails(null)],
      [
        "missing from the split",
        { cache_creation_token_details: { ephemeral_30m_input_tokens: 500 } },
      ],
      ["in an empty split", { cache_creation_token_details: {} }],
      ["in no split", {}],
      [
        "named as the Responses API names it",
        { cache_write_tokens_details: { ttl_30m_tokens: 500, ttl_12h_tokens: 1000 } },
      ],
    ])("is left out when it is %s", async (_name, extraDetails) => {
      await meterBridged(bridgedUsage(extraDetails));

      expect(sentCounts()).toEqual(written1500);
    });

    it.each([[0], [1000]])("is left out when nothing was written and it is %p", async (share) => {
      await meterBridged(bridgedUsage(bridgedDetails(share, 0), 0));

      expect(sentCounts()).toEqual({
        inputTokenCount: 2000,
        outputTokenCount: 10,
        cacheCreationTokenCount: 0,
        cacheReadTokenCount: 0,
        totalTokenCount: 2010,
      });
    });

    it("changes only the 12-hour count of the record", async () => {
      jest.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 0, 1));

      await meterBridged(bridgedUsage());
      const withoutSplit = sentRecord();
      jest.mocked(sendToRevenium).mockClear();
      await meterBridged(bridgedUsage(bridgedDetails(1000)));

      expect(sentRecord()).toEqual({ ...withoutSplit, cacheCreation12hTokenCount: 1000 });
    });
  });
});
