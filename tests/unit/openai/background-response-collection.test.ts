import { createReveniumConfig } from "../../helpers/fixtures";

const mockProviderResponses = {
  create: jest.fn(),
  retrieve: jest.fn(),
};

jest.mock("openai", () => {
  class MockOpenAI {
    responses = mockProviderResponses;
  }

  return { __esModule: true, default: MockOpenAI, AzureOpenAI: MockOpenAI };
});

jest.mock("../../../src/_core/metering/api-client", () => ({
  sendToRevenium: jest.fn().mockResolvedValue(undefined),
}));

let setConfig: typeof import("../../../src/_core/config/manager").setConfig;
let resetConfig: typeof import("../../../src/_core/config/manager").resetConfig;
let sendToRevenium: typeof import("../../../src/_core/metering/api-client").sendToRevenium;
let ReveniumOpenAI: typeof import("../../../src/openai/client").ReveniumOpenAI;
let Provider: typeof import("../../../src/openai/provider-detection").Provider;

async function flushPromises(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("background Responses collection through the wrapper client", () => {
  let client: InstanceType<typeof ReveniumOpenAI>;

  beforeEach(async () => {
    jest.resetModules();

    const manager = await import("../../../src/_core/config/manager");
    const apiClient = await import("../../../src/_core/metering/api-client");
    const clientModule = await import("../../../src/openai/client");
    const providerDetection = await import("../../../src/openai/provider-detection");

    setConfig = manager.setConfig;
    resetConfig = manager.resetConfig;
    sendToRevenium = apiClient.sendToRevenium;
    ReveniumOpenAI = clientModule.ReveniumOpenAI;
    Provider = providerDetection.Provider;

    setConfig(createReveniumConfig());
    jest.mocked(sendToRevenium).mockClear();
    mockProviderResponses.create.mockReset();
    mockProviderResponses.retrieve.mockReset();

    client = new ReveniumOpenAI(createReveniumConfig(), Provider.OPENAI);
  });

  afterEach(() => {
    resetConfig();
    jest.restoreAllMocks();
  });

  function queuedJob(): Record<string, unknown> {
    return { id: "resp_stub", model: "o4-mini", status: "queued", output: [] };
  }

  function completedJob(): Record<string, unknown> {
    return {
      id: "resp_stub",
      model: "o4-mini",
      status: "completed",
      usage: {
        input_tokens: 333,
        output_tokens: 44,
        total_tokens: 377,
        input_tokens_details: { cached_tokens: 100 },
        output_tokens_details: { reasoning_tokens: 20 },
      },
    };
  }

  it("meters a background job collected through the client exactly once", async () => {
    mockProviderResponses.create.mockResolvedValue(queuedJob());
    mockProviderResponses.retrieve.mockResolvedValue(completedJob());

    await client.responses().create({ model: "o4-mini", input: "hello", background: true });
    await client.responses().retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionId: "resp_stub",
        inputTokenCount: 333,
        outputTokenCount: 44,
      }),
      expect.anything(),
    );
  });

  it("meters a background parse only when it is collected", async () => {
    mockProviderResponses.create.mockResolvedValue(queuedJob());
    mockProviderResponses.retrieve.mockResolvedValue(completedJob());

    await client.responses().parse({ model: "o4-mini", input: "hello", background: true });
    await flushPromises();

    expect(mockProviderResponses.create).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).not.toHaveBeenCalled();

    await client.responses().retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionId: "resp_stub",
        inputTokenCount: 333,
        outputTokenCount: 44,
      }),
      expect.anything(),
    );
  });

  it("carries reasoning and cached tokens of the collected job", async () => {
    const job = completedJob();
    mockProviderResponses.retrieve.mockResolvedValue({
      ...job,
      usage: {
        ...(job.usage as Record<string, unknown>),
        input_tokens_details: {
          cached_tokens: 100,
          cache_write_tokens: 33,
          cache_write_tokens_details: { ttl_12h_tokens: 33, ttl_30m_tokens: 0 },
        },
      },
    });

    await client.responses().retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        reasoningTokenCount: 20,
        cacheReadTokenCount: 100,
        inputTokenCount: 300,
        cacheCreationTokenCount: 33,
        cacheCreation12hTokenCount: 33,
      }),
      undefined,
    );
  });

  it("does not meter a second collection made through the client", async () => {
    mockProviderResponses.retrieve.mockResolvedValue(completedJob());

    await client.responses().retrieve("resp_stub");
    await flushPromises();
    await client.responses().retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
  });

  it("keeps the job of the creation scope when the collection runs outside it", async () => {
    const { runWithJobContext } = await import("../../../src/_core/jobs/job-context");
    mockProviderResponses.create.mockResolvedValue(queuedJob());
    mockProviderResponses.retrieve.mockResolvedValue(completedJob());

    await runWithJobContext({ agenticJobId: "job_1" }, async () => {
      await client.responses().create({ model: "o4-mini", input: "hello", background: true });
    });
    await client.responses().retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ agenticJobId: "job_1" }),
      expect.anything(),
    );
  });

  it("collects a background response without a per-call job id the metering API would reject, keeping its job type and warning once", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    mockProviderResponses.create.mockResolvedValue(queuedJob());
    mockProviderResponses.retrieve.mockResolvedValue(completedJob());

    await client
      .responses()
      .create(
        { model: "o4-mini", input: "hello", background: true },
        { agenticJobId: "order #42", agenticJobType: "batch" },
      );
    await client.responses().retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.not.objectContaining({ agenticJobId: expect.anything() }),
      expect.anything(),
    );
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ agenticJobType: "batch" }),
      expect.anything(),
    );
    expect(warn.mock.calls.filter(([, meta]) => meta?.source === "usage metadata")).toHaveLength(1);
  });

  it("a background response created inside a job context with a rejected job id keeps that context's job type when collected outside it and names the job context once", async () => {
    const { runWithJobContext } = await import("../../../src/_core/jobs/job-context");
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    mockProviderResponses.create.mockResolvedValue(queuedJob());
    mockProviderResponses.retrieve.mockResolvedValue(completedJob());

    await runWithJobContext({ agenticJobId: "order #42", agenticJobType: "batch" }, async () => {
      await client.responses().create({ model: "o4-mini", input: "hello", background: true });
    });
    await client.responses().retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.not.objectContaining({ agenticJobId: expect.anything() }),
      expect.anything(),
    );
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ agenticJobType: "batch" }),
      expect.anything(),
    );
    expect(
      warn.mock.calls.map(([, meta]) => meta?.source).filter((source) => source !== undefined),
    ).toEqual(["job context"]);
  });

  it("a background response created with a rejected job id and collected with another job id sends only the collected job's fields", async () => {
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    mockProviderResponses.create.mockResolvedValue(queuedJob());
    mockProviderResponses.retrieve.mockResolvedValue(completedJob());

    await client
      .responses()
      .create(
        { model: "o4-mini", input: "hello", background: true },
        { agenticJobId: "order #42", agenticJobType: "batch" },
      );
    await client.responses().retrieve("resp_stub", { agenticJobId: "job-b" });
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ agenticJobId: "job-b" }),
      expect.anything(),
    );
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.not.objectContaining({ agenticJobType: expect.anything() }),
      expect.anything(),
    );
  });

  it("reuses the captured input of the creation call at collection", async () => {
    mockProviderResponses.create.mockResolvedValue(queuedJob());
    mockProviderResponses.retrieve.mockResolvedValue({
      ...completedJob(),
      output_text: "the answer",
    });

    await client
      .responses()
      .create({ model: "o4-mini", input: "hello", background: true }, { capturePrompts: true });
    await client.responses().retrieve("resp_stub", { capturePrompts: true });
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        inputMessages: expect.stringContaining("hello"),
        outputResponse: expect.stringContaining("the answer"),
      }),
      expect.anything(),
    );
  });

  it("timestamps the record at the job start instead of the collection time", async () => {
    const createdAt = Math.floor(Date.parse("2026-10-14T10:00:00.000Z") / 1000);
    mockProviderResponses.retrieve.mockResolvedValue({
      ...completedJob(),
      created_at: createdAt,
      completed_at: createdAt + 30,
    });

    await client.responses().retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        requestTime: "2026-10-14T10:00:00.000Z",
        requestDuration: 30000,
      }),
      undefined,
    );
  });

  it("does not meter a collection of a response already metered as a stream", async () => {
    mockProviderResponses.create.mockResolvedValue(
      (async function* () {
        yield { type: "response.completed", response: completedJob() };
      })(),
    );
    mockProviderResponses.retrieve.mockResolvedValue(completedJob());

    const stream = await client
      .responses()
      .create({ model: "o4-mini", input: "hello", stream: true });
    for await (const _chunk of stream as AsyncIterable<unknown>) void _chunk;
    await flushPromises();
    await client.responses().retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ transactionId: "resp_stub" }),
      expect.anything(),
    );
  });

  it("reuses the metadata given at create when collecting through the same client", async () => {
    mockProviderResponses.create.mockResolvedValue(queuedJob());
    mockProviderResponses.retrieve.mockResolvedValue(completedJob());

    await client
      .responses()
      .create(
        { model: "o4-mini", input: "hello", background: true },
        { organizationName: "org_1", traceId: "trace_1" },
      );
    await client.responses().retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ organizationName: "org_1", traceId: "trace_1" }),
      expect.anything(),
    );
  });

  it("sends only the tier the response was served at when the job was submitted by another client", async () => {
    mockProviderResponses.retrieve.mockResolvedValue({ ...completedJob(), service_tier: "flex" });

    await client.responses().retrieve("resp_stub");
    await flushPromises();

    const payload = jest.mocked(sendToRevenium).mock.calls[0][0];
    expect(payload.actualServiceTier).toBe("flex");
    expect(payload).not.toHaveProperty("requestedServiceTier", expect.anything());
  });

  it("sends the tier the creation call asked for next to the tier the collected job was served at", async () => {
    mockProviderResponses.create.mockResolvedValue(queuedJob());
    mockProviderResponses.retrieve.mockResolvedValue({
      ...completedJob(),
      service_tier: "default",
    });

    await client
      .responses()
      .create({ model: "o4-mini", input: "hello", background: true, service_tier: "flex" });
    await client.responses().retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ requestedServiceTier: "flex", actualServiceTier: "default" }),
      expect.anything(),
    );
  });
});
