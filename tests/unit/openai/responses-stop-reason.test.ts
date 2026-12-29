import { Stream } from "openai/core/streaming";
import { createReveniumConfig } from "../../helpers/fixtures";
import {
  isTerminalResponseStatus,
  mapResponsesStatusToStopReason,
  RESPONSES_STOP_REASONS,
  TERMINAL_RESPONSE_EVENTS,
} from "../../../src/openai/responses-stop-reason";
import { isStopReasonSupported } from "../../../src/_core/stop-reason-mapper";
import { getMaxPromptSize } from "../../../src/_core/prompt/extraction";

jest.mock("../../../src/_core/metering/api-client", () => ({
  sendToRevenium: jest.fn().mockResolvedValue(undefined),
}));

let setConfig: typeof import("../../../src/_core/config/manager").setConfig;
let resetConfig: typeof import("../../../src/_core/config/manager").resetConfig;
let setLogger: typeof import("../../../src/_core/config/manager").setLogger;
let sendToRevenium: typeof import("../../../src/_core/metering/api-client").sendToRevenium;
let ResponsesInterface: typeof import("../../../src/openai/middleware").ResponsesInterface;
let Provider: typeof import("../../../src/openai/provider-detection").Provider;

async function flushPromises(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

const MESSAGE_ITEM = { type: "message" };
const FUNCTION_CALL_ITEM = {
  type: "function_call",
  call_id: "call_1",
  name: "get_weather",
  arguments: "{}",
};
const CUSTOM_TOOL_CALL_ITEM = {
  type: "custom_tool_call",
  call_id: "call_2",
  name: "run_query",
  input: "select 1",
};
const WEB_SEARCH_CALL_ITEM = { type: "web_search_call" };

describe("mapResponsesStatusToStopReason", () => {
  it.each([
    ["completed", undefined, "stop"],
    ["incomplete", "max_output_tokens", "length"],
    ["incomplete", "max_messages", "completion_limit"],
    ["incomplete", "content_filter", "content_filter"],
    ["incomplete", "steered", "stop"],
    ["incomplete", "reasoning_deadline_exceeded", "timeout"],
    ["incomplete", undefined, "stop"],
    ["incomplete", "some_future_reason", "stop"],
    ["failed", undefined, "error"],
    ["cancelled", undefined, "cancelled"],
    ["COMPLETED", undefined, "stop"],
    ["queued", undefined, "stop"],
    ["in_progress", undefined, "stop"],
  ])("maps status '%s' with reason '%s' to '%s'", (status, reason, expected) => {
    expect(mapResponsesStatusToStopReason(status, reason)).toBe(expected);
  });

  it.each<[string, string, string, string | undefined, unknown[]]>([
    ["completed", "a function call", "tool_calls", undefined, [FUNCTION_CALL_ITEM]],
    ["completed", "a custom tool call", "tool_calls", undefined, [CUSTOM_TOOL_CALL_ITEM]],
    [
      "completed",
      "text and a function call",
      "tool_calls",
      undefined,
      [MESSAGE_ITEM, FUNCTION_CALL_ITEM],
    ],
    ["COMPLETED", "a function call", "tool_calls", undefined, [FUNCTION_CALL_ITEM]],
    [
      "completed",
      "a web search call and text",
      "stop",
      undefined,
      [WEB_SEARCH_CALL_ITEM, MESSAGE_ITEM],
    ],
    ["completed", "text only", "stop", undefined, [MESSAGE_ITEM]],
    ["incomplete", "a function call", "length", "max_output_tokens", [FUNCTION_CALL_ITEM]],
    ["failed", "a function call", "error", undefined, [FUNCTION_CALL_ITEM]],
    ["cancelled", "a function call", "cancelled", undefined, [FUNCTION_CALL_ITEM]],
  ])(
    "maps a '%s' response whose output holds %s to '%s'",
    (status, _held, expected, incompleteReason, output) => {
      expect(mapResponsesStatusToStopReason(status, incompleteReason, undefined, output)).toBe(
        expected,
      );
    },
  );

  it.each([[undefined], [null], ["text"], [{}], [[null]], [[{}]]])(
    "reads an unusable output as no tool call: %j",
    (output) => {
      expect(mapResponsesStatusToStopReason("completed", undefined, undefined, output)).toBe(
        "stop",
      );
    },
  );

  it("returns null without warning when the status is absent", () => {
    const logger = { warn: jest.fn() };

    expect(mapResponsesStatusToStopReason(undefined, undefined, logger)).toBeNull();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("warns when an incomplete response carries an unrecognized reason", () => {
    const logger = { warn: jest.fn() };

    mapResponsesStatusToStopReason("incomplete", "some_future_reason", logger);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ incompleteReason: "some_future_reason", stopReason: "stop" }),
    );
  });

  it.each([
    ["completed", undefined],
    ["incomplete", "max_output_tokens"],
    ["incomplete", "max_messages"],
    ["incomplete", "content_filter"],
    ["incomplete", "steered"],
    ["incomplete", "reasoning_deadline_exceeded"],
  ])("does not warn on a '%s' response with reason '%s'", (status, reason) => {
    const logger = { warn: jest.fn() };

    mapResponsesStatusToStopReason(status, reason, logger);

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("emits only stop reasons the shared mapper understands", () => {
    for (const stopReason of RESPONSES_STOP_REASONS) {
      expect(isStopReasonSupported(stopReason)).toBe(true);
    }
  });

  it.each([
    ["completed", true],
    ["incomplete", true],
    ["failed", true],
    ["cancelled", true],
    ["queued", false],
    ["in_progress", false],
    [undefined, true],
  ])("reports status '%s' as terminal: %s", (status, expected) => {
    expect(isTerminalResponseStatus(status)).toBe(expected);
  });

  it("treats every terminal status as a terminal stream event", () => {
    expect([...TERMINAL_RESPONSE_EVENTS].sort()).toEqual([
      "response.cancelled",
      "response.completed",
      "response.failed",
      "response.incomplete",
    ]);
  });
});

describe("ResponsesInterface stop reason metering", () => {
  const warn = jest.fn();

  function buildResponse(
    status: string,
    incompleteReason?: string,
    usage: Record<string, number> | null = { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
  ): Record<string, unknown> {
    return {
      id: "resp-stop-001",
      model: "gpt-4o-mini",
      status,
      incomplete_details: incompleteReason ? { reason: incompleteReason } : null,
      usage: usage ?? undefined,
    };
  }

  function buildInterfaceFor(
    responses: Record<string, jest.Mock>,
  ): InstanceType<typeof ResponsesInterface> {
    return new ResponsesInterface({ responses } as any, createReveniumConfig(), {
      provider: Provider.OPENAI,
      isAzure: false,
    });
  }

  function buildInterface(create: jest.Mock): InstanceType<typeof ResponsesInterface> {
    return buildInterfaceFor({ create });
  }

  function buildCollectingInterface(retrieve: jest.Mock): InstanceType<typeof ResponsesInterface> {
    return buildInterfaceFor({ create: jest.fn(), retrieve });
  }

  beforeEach(async () => {
    jest.resetModules();

    const manager = await import("../../../src/_core/config/manager");
    const apiClient = await import("../../../src/_core/metering/api-client");
    const middleware = await import("../../../src/openai/middleware");
    const providerDetection = await import("../../../src/openai/provider-detection");

    setConfig = manager.setConfig;
    resetConfig = manager.resetConfig;
    setLogger = manager.setLogger;
    sendToRevenium = apiClient.sendToRevenium;
    ResponsesInterface = middleware.ResponsesInterface;
    Provider = providerDetection.Provider;

    setConfig(createReveniumConfig());
    warn.mockClear();
    setLogger({ debug: jest.fn(), info: jest.fn(), warn, error: jest.fn() });
    jest.mocked(sendToRevenium).mockClear();
  });

  afterEach(() => {
    resetConfig();
    jest.restoreAllMocks();
  });

  const STATUS_TO_STREAM_EVENT: Record<string, string> = {
    completed: "response.completed",
    incomplete: "response.incomplete",
    failed: "response.failed",
  };

  const cases: Array<[string, string | undefined, string]> = [
    ["completed", undefined, "END"],
    ["incomplete", "max_output_tokens", "TOKEN_LIMIT"],
    ["incomplete", "max_messages", "COMPLETION_LIMIT"],
    ["incomplete", "content_filter", "CONTENT_FILTER"],
    ["incomplete", "reasoning_deadline_exceeded", "TIMEOUT"],
    ["failed", undefined, "ERROR"],
  ];

  it.each(cases)(
    "meters a non-streaming '%s' response with reason '%s' as '%s'",
    async (status, incompleteReason, expected) => {
      const create = jest.fn().mockResolvedValue(buildResponse(status, incompleteReason));

      await buildInterface(create).create({ model: "gpt-4o-mini", input: "hello" });
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ stopReason: expected }),
        expect.anything(),
      );
    },
  );

  it.each(cases)(
    "meters a streaming '%s' response with reason '%s' as '%s'",
    async (status, incompleteReason, expected) => {
      const response = buildResponse(status, incompleteReason);

      async function* stream() {
        yield { type: "response.output_text.delta", delta: "hel" };
        yield { type: "response.output_text.delta", delta: "lo" };
        yield { type: STATUS_TO_STREAM_EVENT[status], response };
      }

      const create = jest.fn().mockResolvedValue(stream());
      const responseStream = await buildInterface(create).createStreaming({
        model: "gpt-4o-mini",
        input: "hello",
      });

      for await (const chunk of responseStream as AsyncIterable<unknown>) {
        expect(chunk).toBeDefined();
      }
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ stopReason: expected }),
        expect.anything(),
      );
    },
  );

  describe("when a completed output asks for a tool", () => {
    const FIXED_NOW = 1767225600000;
    const request = { model: "gpt-4o-mini", input: "hello" };

    function buildAzureInterface(create: jest.Mock): InstanceType<typeof ResponsesInterface> {
      return new ResponsesInterface({ responses: { create } } as any, createReveniumConfig(), {
        provider: Provider.AZURE_OPENAI,
        isAzure: true,
      });
    }

    async function* streamOf(response: unknown) {
      yield { type: "response.output_text.delta", delta: "hello" };
      yield { type: "response.completed", response };
    }

    async function readStream(response: unknown, abandonAfterFinalEvent: boolean): Promise<void> {
      const stream = await buildInterface(
        jest.fn().mockResolvedValue(streamOf(response)),
      ).createStreaming(request);
      for await (const chunk of stream as AsyncIterable<{ type: string }>) {
        if (abandonAfterFinalEvent && chunk.type === "response.completed") break;
      }
    }

    async function recordOf(
      call: (response: unknown) => Promise<unknown>,
      output: unknown[],
    ): Promise<unknown> {
      jest.mocked(sendToRevenium).mockClear();
      await call({ ...buildResponse("completed"), output });
      await flushPromises();
      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      return jest.mocked(sendToRevenium).mock.calls[0][0];
    }

    it.each<[string, (response: unknown) => Promise<unknown>]>([
      [
        "create",
        (response) => buildInterface(jest.fn().mockResolvedValue(response)).create(request),
      ],
      ["createStreaming", (response) => readStream(response, false)],
      ["createStreaming abandoned after its final event", (response) => readStream(response, true)],
      [
        "retrieve",
        (response) =>
          buildCollectingInterface(jest.fn().mockResolvedValue(response)).retrieve("resp-stop-001"),
      ],
      [
        "Azure create",
        (response) => buildAzureInterface(jest.fn().mockResolvedValue(response)).create(request),
      ],
    ])("changes only the stop reason of a %s call", async (_path, call) => {
      jest.spyOn(Date, "now").mockReturnValue(FIXED_NOW);

      const textRecord = await recordOf(call, [MESSAGE_ITEM]);
      const toolRecord = await recordOf(call, [MESSAGE_ITEM, FUNCTION_CALL_ITEM]);

      expect(textRecord).toHaveProperty("stopReason", "END");
      expect(toolRecord).toStrictEqual({ ...(textRecord as object), stopReason: "END_SEQUENCE" });
    });
  });

  it("accumulates streamed text into the metered output when prompt capture is on", async () => {
    async function* stream() {
      yield { type: "response.output_text.delta", delta: "hel" };
      yield { type: "response.output_text.delta", delta: "lo" };
      yield { type: "response.completed", response: buildResponse("completed") };
    }

    const create = jest.fn().mockResolvedValue(stream());
    const responseStream = await buildInterface(create).createStreaming(
      { model: "gpt-4o-mini", input: "hello" },
      { capturePrompts: true },
    );

    for await (const chunk of responseStream as AsyncIterable<unknown>) {
      expect(chunk).toBeDefined();
    }
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ outputResponse: "hello" }),
      expect.anything(),
    );
  });

  it("meters a failed non-streaming call as ERROR when the provider throws", async () => {
    const create = jest.fn().mockRejectedValue(new Error("upstream failure"));

    await expect(
      buildInterface(create).create({ model: "gpt-4o-mini", input: "hello" }),
    ).rejects.toThrow("upstream failure");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        stopReason: "ERROR",
        model: "gpt-4o-mini",
        errorReason: "upstream failure",
      }),
      expect.anything(),
    );
  });

  it("meters a failed response with no usage as ERROR", async () => {
    const create = jest.fn().mockResolvedValue({
      id: "resp-stop-002",
      model: "gpt-4o-mini",
      status: "failed",
      incomplete_details: null,
    });

    await buildInterface(create).create({ model: "gpt-4o-mini", input: "hello" });
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "ERROR", totalTokenCount: 0 }),
      expect.anything(),
    );
  });

  it("does not meter a background response that is still queued", async () => {
    const create = jest
      .fn()
      .mockResolvedValue({ id: "resp-stop-003", model: "gpt-4o-mini", status: "queued" });

    await buildInterface(create).create({
      model: "gpt-4o-mini",
      input: "hello",
      background: true,
    });
    await flushPromises();

    expect(sendToRevenium).not.toHaveBeenCalled();
  });

  it("meters a collected background response exactly once", async () => {
    const create = jest
      .fn()
      .mockResolvedValue({ id: "resp_stub", model: "gpt-4o-mini", status: "queued" });
    const retrieve = jest.fn().mockResolvedValue({
      id: "resp_stub",
      model: "gpt-4o-mini",
      status: "completed",
      usage: { input_tokens: 333, output_tokens: 44, total_tokens: 377 },
    });
    const responses = buildInterfaceFor({ create, retrieve });

    await responses.create({ model: "gpt-4o-mini", input: "hello", background: true });
    await responses.retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionId: "resp_stub",
        inputTokenCount: 333,
        outputTokenCount: 44,
        stopReason: "END",
      }),
      expect.anything(),
    );
  });

  it("does not meter a second collection of the same response", async () => {
    const retrieve = jest.fn().mockResolvedValue({
      id: "resp_stub",
      model: "gpt-4o-mini",
      status: "completed",
      usage: { input_tokens: 333, output_tokens: 44, total_tokens: 377 },
    });
    const responses = buildCollectingInterface(retrieve);

    await responses.retrieve("resp_stub");
    await responses.retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
  });

  it("meters a response without a status", async () => {
    const create = jest.fn().mockResolvedValue({
      id: "resp_stub",
      model: "gpt-4o-mini",
      usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
    });

    await buildInterface(create).create({ model: "gpt-4o-mini", input: "hello" });
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionId: "resp_stub",
        inputTokenCount: 12,
        outputTokenCount: 3,
      }),
      expect.anything(),
    );
  });

  it("does not meter a collection of a response already metered by its create", async () => {
    const completed = {
      id: "resp_stub",
      model: "gpt-4o-mini",
      status: "completed",
      usage: { input_tokens: 333, output_tokens: 44, total_tokens: 377 },
    };
    const responses = buildInterfaceFor({
      create: jest.fn().mockResolvedValue(completed),
      retrieve: jest.fn().mockResolvedValue(completed),
    });

    await responses.create({ model: "gpt-4o-mini", input: "hello" });
    await responses.retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
  });

  it("sends the response-derived idempotency key from create as well", async () => {
    const create = jest
      .fn()
      .mockResolvedValue({ id: "resp_stub", model: "gpt-4o-mini", status: "completed" });

    await buildInterface(create).create({ model: "gpt-4o-mini", input: "hello" });
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "openai-response-resp_stub" }),
      expect.anything(),
    );
  });

  it("carries the metadata given at create into the collected record", async () => {
    const responses = buildInterfaceFor({
      create: jest
        .fn()
        .mockResolvedValue({ id: "resp_stub", model: "gpt-4o-mini", status: "queued" }),
      retrieve: jest
        .fn()
        .mockResolvedValue({ id: "resp_stub", model: "gpt-4o-mini", status: "completed" }),
    });

    await responses.create(
      { model: "gpt-4o-mini", input: "hello", background: true },
      { organizationName: "org_1", traceId: "trace_1" },
    );
    await responses.retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ organizationName: "org_1", traceId: "trace_1" }),
      expect.anything(),
    );
  });

  it("lets collection metadata override the metadata given at create", async () => {
    const responses = buildInterfaceFor({
      create: jest
        .fn()
        .mockResolvedValue({ id: "resp_stub", model: "gpt-4o-mini", status: "queued" }),
      retrieve: jest
        .fn()
        .mockResolvedValue({ id: "resp_stub", model: "gpt-4o-mini", status: "completed" }),
    });

    await responses.create(
      { model: "gpt-4o-mini", input: "hello", background: true },
      { organizationName: "org_1" },
    );
    await responses.retrieve("resp_stub", { organizationName: "org_2" });
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ organizationName: "org_2" }),
      expect.anything(),
    );
  });

  it("reports the job wall time as the duration of a collected response", async () => {
    const retrieve = jest.fn().mockResolvedValue({
      id: "resp_stub",
      model: "gpt-4o-mini",
      status: "completed",
      created_at: 1_700_000_000,
      completed_at: 1_700_000_030,
    });

    await buildCollectingInterface(retrieve).retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ requestDuration: 30_000 }),
      undefined,
    );
  });

  it("falls back to the collection latency when the job has no timestamps", async () => {
    const retrieve = jest
      .fn()
      .mockResolvedValue({ id: "resp_stub", model: "gpt-4o-mini", status: "completed" });

    await buildCollectingInterface(retrieve).retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ requestDuration: expect.any(Number) }),
      undefined,
    );
    const [[payload]] = jest.mocked(sendToRevenium).mock.calls;
    expect(payload.requestDuration).toBeLessThan(5_000);
  });

  it("allows a later collection when the metering delivery failed", async () => {
    jest.mocked(sendToRevenium).mockRejectedValueOnce(new Error("metering down"));
    const retrieve = jest
      .fn()
      .mockResolvedValue({ id: "resp_stub", model: "gpt-4o-mini", status: "completed" });
    const responses = buildCollectingInterface(retrieve);

    await responses.retrieve("resp_stub");
    await flushPromises();
    await responses.retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(2);
  });

  it("does not meter a response that is still in progress", async () => {
    const retrieve = jest
      .fn()
      .mockResolvedValue({ id: "resp_stub", model: "gpt-4o-mini", status: "in_progress" });

    await buildCollectingInterface(retrieve).retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).not.toHaveBeenCalled();
  });

  it.each<[string, string | undefined, string]>([
    ["failed", undefined, "ERROR"],
    ["cancelled", undefined, "CANCELLED"],
    ["incomplete", "reasoning_deadline_exceeded", "TIMEOUT"],
  ])(
    "records a collected '%s' background response with reason '%s' as '%s'",
    async (status, incompleteReason, expected) => {
      const retrieve = jest.fn().mockResolvedValue(buildResponse(status, incompleteReason));

      await buildCollectingInterface(retrieve).retrieve("resp_stub");
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ stopReason: expected }),
        undefined,
      );
    },
  );

  it("does not meter when retrieve itself throws", async () => {
    const retrieve = jest.fn().mockRejectedValue(new Error("collection failure"));

    await expect(buildCollectingInterface(retrieve).retrieve("resp_stub")).rejects.toThrow(
      "collection failure",
    );
    await flushPromises();

    expect(sendToRevenium).not.toHaveBeenCalled();
  });

  it("sends an idempotency key derived from the response id", async () => {
    const retrieve = jest
      .fn()
      .mockResolvedValue({ id: "resp_stub", model: "gpt-4o-mini", status: "completed" });

    await buildCollectingInterface(retrieve).retrieve("resp_stub");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "openai-response-resp_stub" }),
      undefined,
    );
  });

  it("keeps an explicit idempotency key supplied by the caller", async () => {
    const retrieve = jest
      .fn()
      .mockResolvedValue({ id: "resp_stub", model: "gpt-4o-mini", status: "completed" });

    await buildCollectingInterface(retrieve).retrieve("resp_stub", {
      idempotencyKey: "caller-key",
    });
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "caller-key" }),
      undefined,
    );
  });

  it("reports reasoning tokens on a non-streaming response", async () => {
    const create = jest.fn().mockResolvedValue({
      id: "resp-stop-004",
      model: "gpt-4o-mini",
      status: "completed",
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
        output_tokens_details: { reasoning_tokens: 12 },
      },
    });

    await buildInterface(create).create({ model: "gpt-4o-mini", input: "hello" });
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ reasoningTokenCount: 12 }),
      expect.anything(),
    );
  });

  it("meters a stream that throws mid-flight as ERROR", async () => {
    async function* stream() {
      yield { type: "response.output_text.delta", delta: "hi" };
      throw new Error("stream broke");
    }

    const create = jest.fn().mockResolvedValue(stream());
    const responseStream = await buildInterface(create).createStreaming({
      model: "gpt-4o-mini",
      input: "hello",
    });

    await expect(
      (async () => {
        for await (const chunk of responseStream as AsyncIterable<unknown>) {
          expect(chunk).toBeDefined();
        }
      })(),
    ).rejects.toThrow("stream broke");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "ERROR" }),
      expect.anything(),
    );
  });

  it("meters an abandoned stream as CANCELLED", async () => {
    async function* stream() {
      yield { type: "response.output_text.delta", delta: "hi" };
      yield { type: "response.completed", response: buildResponse("completed") };
    }

    const create = jest.fn().mockResolvedValue(stream());
    const responseStream = await buildInterface(create).createStreaming({
      model: "gpt-4o-mini",
      input: "hello",
    });

    for await (const chunk of responseStream as AsyncIterable<unknown>) {
      expect(chunk).toBeDefined();
      break;
    }
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "CANCELLED" }),
      expect.anything(),
    );
  });

  it.each(cases)(
    "keeps the '%s' reason '%s' as '%s' when the stream is abandoned after the terminal event",
    async (status, incompleteReason, expected) => {
      const response = buildResponse(status, incompleteReason);

      async function* stream() {
        yield { type: "response.output_text.delta", delta: "hi" };
        yield { type: STATUS_TO_STREAM_EVENT[status], response };
      }

      const create = jest.fn().mockResolvedValue(stream());
      const responseStream = await buildInterface(create).createStreaming({
        model: "gpt-4o-mini",
        input: "hello",
      });

      for await (const chunk of responseStream as AsyncIterable<Record<string, unknown>>) {
        if (chunk.type === STATUS_TO_STREAM_EVENT[status]) break;
      }
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ stopReason: expected }),
        expect.anything(),
      );
    },
  );

  it("redacts a credential that straddles the capture limit", async () => {
    const secret = `sk-proj-${"B".repeat(48)}`;

    async function* stream() {
      yield { type: "response.output_text.delta", delta: "x".repeat(getMaxPromptSize() - 10) };
      yield { type: "response.output_text.delta", delta: secret };
      yield { type: "response.completed", response: buildResponse("completed") };
    }

    const create = jest.fn().mockResolvedValue(stream());
    const responseStream = await buildInterface(create).createStreaming(
      { model: "gpt-4o-mini", input: "hello" },
      { capturePrompts: true },
    );

    for await (const chunk of responseStream as AsyncIterable<unknown>) {
      expect(chunk).toBeDefined();
    }
    await flushPromises();

    const sent = JSON.stringify(jest.mocked(sendToRevenium).mock.calls);
    expect(sent).not.toContain("sk-proj-B");
  });

  it("reports time to first token on a streamed response", async () => {
    async function* stream() {
      yield { type: "response.output_text.delta", delta: "hi" };
      yield { type: "response.completed", response: buildResponse("completed") };
    }

    const create = jest.fn().mockResolvedValue(stream());
    const responseStream = await buildInterface(create).createStreaming({
      model: "gpt-4o-mini",
      input: "hello",
    });

    for await (const chunk of responseStream as AsyncIterable<unknown>) {
      expect(chunk).toBeDefined();
    }
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ timeToFirstToken: expect.any(Number) }),
      expect.anything(),
    );
  });

  it("meters a streaming request rejected before iteration as ERROR", async () => {
    const create = jest.fn().mockRejectedValue(new Error("stream rejected"));

    await expect(
      buildInterface(create).createStreaming({ model: "gpt-4o-mini", input: "hello" }),
    ).rejects.toThrow("stream rejected");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ stopReason: "ERROR", model: "gpt-4o-mini" }),
      expect.anything(),
    );
  });

  describe("create with stream: true", () => {
    const streamedUsage = { input_tokens: 333, output_tokens: 44, total_tokens: 377 };

    function buildEventStream(usage: Record<string, number> | null): AsyncGenerator<unknown> {
      return (async function* () {
        yield { type: "response.output_text.delta", delta: "hel" };
        yield { type: "response.output_text.delta", delta: "lo" };
        yield {
          type: "response.completed",
          response: buildResponse("completed", undefined, usage),
        };
      })();
    }

    function abortableEventStream(signal: AbortSignal): AsyncGenerator<unknown> {
      return (async function* () {
        for (const delta of ["hel", "lo"]) {
          if (signal.aborted) return;
          yield { type: "response.output_text.delta", delta };
        }
        yield { type: "response.completed", response: buildResponse("completed") };
      })();
    }

    async function drain(stream: unknown): Promise<void> {
      for await (const chunk of stream as AsyncIterable<unknown>) {
        expect(chunk).toBeDefined();
      }
    }

    it("meters the final event usage once when the stream is drained", async () => {
      const create = jest.fn().mockResolvedValue(buildEventStream(streamedUsage));

      const stream = await buildInterface(create).create({
        model: "gpt-4o-mini",
        input: "hello",
        stream: true,
      });
      await drain(stream);
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({
          inputTokenCount: 333,
          outputTokenCount: 44,
          totalTokenCount: 377,
          isStreamed: true,
          stopReason: "END",
        }),
        expect.anything(),
      );
    });

    it("sends no record before the stream is read", async () => {
      const create = jest.fn().mockResolvedValue(buildEventStream(streamedUsage));

      const stream = await buildInterface(create).create({
        model: "gpt-4o-mini",
        input: "hello",
        stream: true,
      });
      await flushPromises();

      expect(sendToRevenium).not.toHaveBeenCalled();

      await drain(stream);
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledTimes(1);
    });

    it("meters an abandoned stream once as CANCELLED", async () => {
      const create = jest.fn().mockResolvedValue(buildEventStream(streamedUsage));

      const stream = await buildInterface(create).create({
        model: "gpt-4o-mini",
        input: "hello",
        stream: true,
      });

      for await (const chunk of stream as unknown as AsyncIterable<unknown>) {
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

    it("meters a rejection before the stream exists once as ERROR", async () => {
      const create = jest.fn().mockRejectedValue(new Error("stream rejected"));

      await expect(
        buildInterface(create).create({ model: "gpt-4o-mini", input: "hello", stream: true }),
      ).rejects.toThrow("stream rejected");
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ stopReason: "ERROR", isStreamed: true, model: "gpt-4o-mini" }),
        expect.anything(),
      );
    });

    it("returns the provider stream itself with its controller intact", async () => {
      const controller = new AbortController();
      const providerStream = {
        controller,
        iterator: () => buildEventStream(streamedUsage),
        [Symbol.asyncIterator]() {
          return this.iterator();
        },
      };
      const create = jest.fn().mockResolvedValue(providerStream);

      const stream = await buildInterface(create).create({
        model: "gpt-4o-mini",
        input: "hello",
        stream: true,
      });

      expect(stream).toBe(providerStream);
      expect(stream.controller).toBe(controller);

      await drain(stream);
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ totalTokenCount: 377, isStreamed: true }),
        expect.anything(),
      );
    });

    it("sends no extra record when the returned stream is iterated again", async () => {
      const providerStream = {
        iterator: () => buildEventStream(streamedUsage),
        [Symbol.asyncIterator]() {
          return this.iterator();
        },
      };
      const create = jest.fn().mockResolvedValue(providerStream);

      const stream = await buildInterface(create).create({
        model: "gpt-4o-mini",
        input: "hello",
        stream: true,
      });
      await drain(stream);
      await drain(stream);
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ totalTokenCount: 377, stopReason: "END" }),
        expect.anything(),
      );
    });

    it("meters a real OpenAI Stream drained through its own read path", async () => {
      const providerStream = new Stream(
        () => buildEventStream(streamedUsage),
        new AbortController(),
      );
      const create = jest.fn().mockResolvedValue(providerStream);

      const stream = await buildInterface(create).create({
        model: "gpt-4o-mini",
        input: "hello",
        stream: true,
      });
      await drain(stream);
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({
          inputTokenCount: 333,
          outputTokenCount: 44,
          totalTokenCount: 377,
          isStreamed: true,
          stopReason: "END",
        }),
        expect.anything(),
      );
    });

    it("meters a real OpenAI Stream aborted through its controller as CANCELLED", async () => {
      const controller = new AbortController();
      const providerStream = new Stream(() => abortableEventStream(controller.signal), controller);
      const create = jest.fn().mockResolvedValue(providerStream);

      const stream = await buildInterface(create).create({
        model: "gpt-4o-mini",
        input: "hello",
        stream: true,
      });

      const seen: unknown[] = [];
      for await (const chunk of stream as AsyncIterable<unknown>) {
        seen.push(chunk);
        controller.abort();
      }
      await flushPromises();

      expect(seen).toHaveLength(1);
      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ stopReason: "CANCELLED", isStreamed: true }),
        expect.anything(),
      );
    });

    it("meters a terminal event without usage as zero counts with a real stop reason", async () => {
      const create = jest.fn().mockResolvedValue(buildEventStream(null));

      const stream = await buildInterface(create).create({
        model: "gpt-4o-mini",
        input: "hello",
        stream: true,
      });
      await drain(stream);
      await flushPromises();

      expect(sendToRevenium).toHaveBeenCalledTimes(1);
      expect(sendToRevenium).toHaveBeenCalledWith(
        expect.objectContaining({ totalTokenCount: 0, isStreamed: true, stopReason: "END" }),
        expect.anything(),
      );
    });
  });

  it("logs no unknown stop reason warning for a successful response", async () => {
    const create = jest.fn().mockResolvedValue(buildResponse("completed"));

    await buildInterface(create).create({ model: "gpt-4o-mini", input: "hello" });
    await flushPromises();

    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("Unknown stop reason"));
  });
});
