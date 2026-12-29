import { createReveniumConfig, drain } from "../../helpers/fixtures";

jest.mock("../../../src/_core/metering/api-client", () => ({
  sendToRevenium: jest.fn().mockResolvedValue(undefined),
}));

let setConfig: typeof import("../../../src/_core/config/manager").setConfig;
let resetConfig: typeof import("../../../src/_core/config/manager").resetConfig;
let setLogger: typeof import("../../../src/_core/config/manager").setLogger;
let defaultLogger: typeof import("../../../src/_core/config/manager").defaultLogger;
let sendToRevenium: typeof import("../../../src/_core/metering/api-client").sendToRevenium;
let ResponsesInterface: typeof import("../../../src/openai/middleware").ResponsesInterface;
let Provider: typeof import("../../../src/openai/provider-detection").Provider;

async function flushPromises(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("ResponsesInterface cache token metering", () => {
  beforeEach(async () => {
    jest.resetModules();

    const manager = await import("../../../src/_core/config/manager");
    const apiClient = await import("../../../src/_core/metering/api-client");
    const middleware = await import("../../../src/openai/middleware");
    const providerDetection = await import("../../../src/openai/provider-detection");

    setConfig = manager.setConfig;
    resetConfig = manager.resetConfig;
    setLogger = manager.setLogger;
    defaultLogger = manager.defaultLogger;
    sendToRevenium = apiClient.sendToRevenium;
    ResponsesInterface = middleware.ResponsesInterface;
    Provider = providerDetection.Provider;

    setConfig(createReveniumConfig());
    jest.mocked(sendToRevenium).mockClear();
  });

  afterEach(() => {
    resetConfig();
    jest.restoreAllMocks();
  });

  it("reads non-streaming cache reads from input token details", async () => {
    const create = jest.fn().mockResolvedValue({
      id: "resp-001",
      model: "gpt-4o-mini",
      status: "completed",
      usage: {
        input_tokens: 120,
        output_tokens: 30,
        total_tokens: 150,
        input_tokens_details: { cached_tokens: 55 },
      },
    });
    const responses = new ResponsesInterface(
      { responses: { create } } as any,
      createReveniumConfig(),
      { provider: Provider.OPENAI, isAzure: false },
    );

    await responses.create({ model: "gpt-4o-mini", input: "hello" });
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionId: "resp-001",
        inputTokenCount: 120,
        outputTokenCount: 30,
        totalTokenCount: 150,
        cacheReadTokenCount: 55,
      }),
      expect.anything(),
    );
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        cacheCreationTokenCount: undefined,
      }),
      expect.anything(),
    );
  });

  const cacheWriteUsage = {
    input_tokens: 10000,
    output_tokens: 50,
    total_tokens: 10050,
    input_tokens_details: {
      cached_tokens: 4000,
      cache_write_tokens: 3000,
      cache_write_tokens_details: { ttl_12h_tokens: 2000, ttl_30m_tokens: 1000 },
    },
  };

  function responsesFor(create: jest.Mock) {
    return new ResponsesInterface({ responses: { create } } as any, createReveniumConfig(), {
      provider: Provider.OPENAI,
      isAzure: false,
    });
  }

  function expectCacheWriteMetered(): void {
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        inputTokenCount: 7000,
        cacheCreationTokenCount: 3000,
        cacheCreation12hTokenCount: 2000,
        cacheReadTokenCount: 4000,
        totalTokenCount: 10050,
      }),
      expect.anything(),
    );
    const payload = jest.mocked(sendToRevenium).mock.calls[0][0];
    expect(payload.cacheCreation5mTokenCount).toBeUndefined();
    expect(payload.cacheCreation1hTokenCount).toBeUndefined();
  }

  it("meters a non-streaming cache write without it in the input and reports its 12-hour share", async () => {
    const create = jest.fn().mockResolvedValue({
      id: "resp-cache-write",
      model: "gpt-5",
      status: "completed",
      usage: cacheWriteUsage,
    });

    await responsesFor(create).create({ model: "gpt-5", input: "hello" });
    await flushPromises();

    expectCacheWriteMetered();
  });

  it("meters a streamed cache write the same way", async () => {
    async function* stream() {
      yield {
        type: "response.completed",
        response: {
          id: "resp-stream-cache-write",
          model: "gpt-5",
          status: "completed",
          usage: cacheWriteUsage,
        },
      };
    }
    const create = jest.fn().mockResolvedValue(stream());

    const responseStream = await responsesFor(create).createStreaming({
      model: "gpt-5",
      input: "hello",
    });
    await drain(responseStream as AsyncIterable<unknown>);
    await flushPromises();

    expectCacheWriteMetered();
  });

  it("sends the cache write without a 12-hour count when OpenAI reports no TTL split", async () => {
    const create = jest.fn().mockResolvedValue({
      id: "resp-cache-write-no-split",
      model: "gpt-5",
      status: "completed",
      usage: {
        ...cacheWriteUsage,
        input_tokens_details: { cached_tokens: 4000, cache_write_tokens: 3000 },
      },
    });

    await responsesFor(create).create({ model: "gpt-5", input: "hello" });
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ inputTokenCount: 7000, cacheCreationTokenCount: 3000 }),
      expect.anything(),
    );
    expect(jest.mocked(sendToRevenium).mock.calls[0][0].cacheCreation12hTokenCount).toBeUndefined();
  });

  function usageWithShare(cacheWriteTokens: number, share: unknown) {
    return {
      input_tokens: 2000,
      output_tokens: 10,
      total_tokens: 2010,
      input_tokens_details: {
        cached_tokens: 0,
        cache_write_tokens: cacheWriteTokens,
        cache_write_tokens_details: { ttl_12h_tokens: share },
      },
    };
  }

  async function meterPlain(usage: object): Promise<void> {
    const create = jest
      .fn()
      .mockResolvedValue({ id: "resp-share", model: "gpt-5", status: "completed", usage });

    await responsesFor(create).create({ model: "gpt-5", input: "hello" });
    await flushPromises();
  }

  async function meterStreamed(usage: object): Promise<void> {
    async function* stream() {
      yield {
        type: "response.completed",
        response: { id: "resp-share", model: "gpt-5", status: "completed", usage },
      };
    }
    const create = jest.fn().mockResolvedValue(stream());

    const responseStream = await responsesFor(create).createStreaming({
      model: "gpt-5",
      input: "hello",
    });
    await drain(responseStream as AsyncIterable<unknown>);
    await flushPromises();
  }

  function sentCounts() {
    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(JSON.stringify(jest.mocked(sendToRevenium).mock.calls[0][0]));
    return Object.fromEntries(
      Object.entries(payload).filter(([key]) => key.endsWith("TokenCount")),
    );
  }

  describe.each([
    ["non-streaming", meterPlain],
    ["streamed", meterStreamed],
  ])("12-hour share of a %s response", (_label, meter) => {
    const written1500 = {
      inputTokenCount: 500,
      outputTokenCount: 10,
      cacheCreationTokenCount: 1500,
      cacheReadTokenCount: 0,
      totalTokenCount: 2010,
    };

    it.each([[1000], [0], [1500]])("is reported when it is %p", async (share) => {
      await meter(usageWithShare(1500, share));

      expect(sentCounts()).toEqual({ ...written1500, cacheCreation12hTokenCount: share });
    });

    it.each([[1600], [-1], [1000.5], ["1000"], [null]])(
      "is left out when it is %p",
      async (share) => {
        await meter(usageWithShare(1500, share));

        expect(sentCounts()).toEqual(written1500);
      },
    );

    it("is left out when nothing was written", async () => {
      await meter(usageWithShare(0, 0));

      expect(sentCounts()).toEqual({
        inputTokenCount: 2000,
        outputTokenCount: 10,
        cacheCreationTokenCount: 0,
        cacheReadTokenCount: 0,
        totalTokenCount: 2010,
      });
    });
  });

  it("keeps the input and warns once when the cache write exceeds the input", async () => {
    const warn = jest.fn();
    setLogger({ ...defaultLogger, warn });
    const create = jest.fn().mockResolvedValue({
      id: "resp-cache-write-overflow",
      model: "gpt-5",
      status: "completed",
      usage: {
        input_tokens: 1000,
        output_tokens: 50,
        total_tokens: 1050,
        input_tokens_details: { cache_write_tokens: 2000 },
      },
    });

    await responsesFor(create).create({ model: "gpt-5", input: "hello" });
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ inputTokenCount: 1000, cacheCreationTokenCount: 2000 }),
      expect.anything(),
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ inputTokens: 1000, cacheWriteTokens: 2000 }),
    );
  });

  it("uses the legacy top-level cache token fallback for streaming responses", async () => {
    async function* stream() {
      yield {
        type: "response.completed",
        response: {
          id: "resp-stream-001",
          model: "gpt-4o-mini",
          status: "completed",
          usage: {
            input_tokens: 120,
            output_tokens: 30,
            total_tokens: 150,
            cached_tokens: 55,
          },
        },
      };
    }

    const create = jest.fn().mockResolvedValue(stream());
    const responses = new ResponsesInterface(
      { responses: { create } } as any,
      createReveniumConfig(),
      { provider: Provider.OPENAI, isAzure: false },
    );

    const responseStream = await responses.createStreaming({
      model: "gpt-4o-mini",
      input: "hello",
    });

    for await (const _chunk of responseStream as AsyncIterable<unknown>) {
      // Drain the stream so the final usage event is metered.
    }
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionId: "resp-stream-001",
        cacheReadTokenCount: 55,
      }),
      expect.anything(),
    );
  });
});
