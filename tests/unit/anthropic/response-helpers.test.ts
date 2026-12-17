import {
  captureUnhandledRejections,
  drain,
  installRoutingFetch,
  settle,
  waitForMetering,
} from "../../helpers/fixtures";
import {
  DIRECT_BASE_URL,
  jsonResponse,
  REQUEST,
  setupAnthropicMetering,
  sseResponse,
} from "../../helpers/anthropic-metering";

const REQUEST_ID = "req_stub_1";
const STREAMING_REQUEST = { ...REQUEST, stream: true };
const BLOCK_REPLY = {
  enforcement: { action: "BLOCK", ruleName: "stub-cap", message: "Daily cap reached" },
};

const harness = setupAnthropicMetering();

function withRequestId(providerResponse: () => Response): () => Response {
  return () => {
    const response = providerResponse();
    response.headers.set("request-id", REQUEST_ID);
    return response;
  };
}

function rateLimitedResponse(): Response {
  return new Response("slow down", { status: 429, headers: { "content-type": "text/plain" } });
}

function malformedJsonResponse(): Response {
  return new Response("{not json", {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function providerCallCount(): number {
  return (global.fetch as jest.Mock).mock.calls.filter(([url]) =>
    String(url).startsWith(DIRECT_BASE_URL),
  ).length;
}

async function expectSingleMetering(bodies: Record<string, unknown>[], expected: object) {
  expect(await waitForMetering(bodies)).toMatchObject(expected);
  await settle();
  expect(bodies).toHaveLength(1);
}

function messages(): any {
  return harness.createClient(DIRECT_BASE_URL).messages;
}

describe("messages.create response helpers", () => {
  it("resolves withResponse with the message, the request id and the raw response", async () => {
    const bodies = installRoutingFetch(withRequestId(jsonResponse));

    const { data, request_id, response } = await messages().create(REQUEST).withResponse();

    expect(data.id).toBe("msg_01");
    expect(request_id).toBe(REQUEST_ID);
    expect(response.status).toBe(200);
    await expectSingleMetering(bodies, {
      isStreamed: false,
      inputTokenCount: 10,
      outputTokenCount: 5,
    });
  });

  it("resolves asResponse with a readable raw response", async () => {
    const bodies = installRoutingFetch(withRequestId(jsonResponse));

    const response = await messages().create(REQUEST).asResponse();

    expect(response.headers.get("request-id")).toBe(REQUEST_ID);
    expect(await response.json()).toMatchObject({ id: "msg_01" });
    await expectSingleMetering(bodies, { inputTokenCount: 10 });
  });

  it("resolves withResponse on a streaming call with the SDK stream", async () => {
    const bodies = installRoutingFetch(withRequestId(sseResponse));

    const { data, request_id } = await messages().create(STREAMING_REQUEST).withResponse();

    expect(request_id).toBe(REQUEST_ID);
    expect(data.controller).toBeInstanceOf(AbortController);
    await drain(data);
    await expectSingleMetering(bodies, { isStreamed: true, outputTokenCount: 5 });
  });

  it("resolves asResponse on a streaming call with the raw event stream", async () => {
    const bodies = installRoutingFetch(withRequestId(sseResponse));

    const response = await messages().create(STREAMING_REQUEST).asResponse();

    expect(await response.text()).toContain("message_stop");
    await expectSingleMetering(bodies, { isStreamed: true });
  });

  it("meters once when the same call is read through withResponse and then awaited", async () => {
    const bodies = installRoutingFetch(withRequestId(jsonResponse));

    const promise = messages().create(REQUEST);
    const { data } = await promise.withResponse();
    const awaited = await promise;

    expect(awaited).toBe(data);
    await expectSingleMetering(bodies, { isStreamed: false });
  });

  it("meters a provider error consumed through withResponse", async () => {
    const bodies = installRoutingFetch(rateLimitedResponse);

    const unhandled = await captureUnhandledRejections(async () => {
      await expect(
        messages().create(REQUEST, { maxRetries: 0 }).withResponse(),
      ).rejects.toMatchObject({ status: 429 });
      await expectSingleMetering(bodies, { stopReason: "ERROR", errorCode: 429 });
    });

    expect(unhandled).toEqual([]);
  });

  it("meters a call whose result is never read on messages and beta.messages alike", async () => {
    const bodies = installRoutingFetch(withRequestId(jsonResponse));
    const client: any = harness.createClient(DIRECT_BASE_URL);
    const unreadRecord = { isStreamed: false, inputTokenCount: 10, outputTokenCount: 5 };

    void client.messages.create(REQUEST);
    void client.beta.messages.create(REQUEST);

    await waitForMetering(bodies, 2);
    await settle();
    expect(bodies).toEqual([
      expect.objectContaining(unreadRecord),
      expect.objectContaining(unreadRecord),
    ]);
  });

  it.each([
    ["non-streaming", REQUEST, false],
    ["streaming", STREAMING_REQUEST, true],
  ])(
    "meters a provider error on a %s call whose result is never read on messages and beta.messages alike and leaves it unhandled",
    async (_kind, request, isStreamed) => {
      const bodies = installRoutingFetch(rateLimitedResponse);
      const client: any = harness.createClient(DIRECT_BASE_URL);
      const failedRecord = { isStreamed, stopReason: "ERROR", errorCode: 429 };

      const unhandled = await captureUnhandledRejections(async () => {
        void client.messages.create(request, { maxRetries: 0 });
        void client.beta.messages.create(request, { maxRetries: 0 });
        await waitForMetering(bodies, 2);
      });

      expect(bodies).toEqual([
        expect.objectContaining(failedRecord),
        expect.objectContaining(failedRecord),
      ]);
      expect(unhandled).toEqual([
        expect.objectContaining({ status: 429 }),
        expect.objectContaining({ status: 429 }),
      ]);
    },
  );

  it("meters a call that the SDK rejects before sending it as an error", async () => {
    const bodies = installRoutingFetch(withRequestId(jsonResponse));

    await expect(messages().create({ ...REQUEST, max_tokens: 64000 })).rejects.toThrow(
      "Streaming is required",
    );

    await expectSingleMetering(bodies, {
      isStreamed: false,
      stopReason: "ERROR",
      errorReason: expect.stringContaining("Streaming is required"),
    });
    expect(providerCallCount()).toBe(0);
  });

  it("meters a successful response whose body cannot be parsed as an error", async () => {
    const bodies = installRoutingFetch(malformedJsonResponse);

    await expect(messages().create(REQUEST)).rejects.toMatchObject({ name: "SyntaxError" });

    await expectSingleMetering(bodies, { isStreamed: false, stopReason: "ERROR" });
  });

  it("meters once a streaming call resolved through withResponse and read through asResponse", async () => {
    const bodies = installRoutingFetch(withRequestId(sseResponse));

    const promise = messages().create(STREAMING_REQUEST);
    await promise.withResponse();
    const response = await promise.asResponse();

    expect(await response.text()).toContain("message_stop");
    await expectSingleMetering(bodies, { isStreamed: true, outputTokenCount: 5 });
  });

  it.each(["withResponse", "asResponse"])(
    "rejects %s with CostLimitExceeded before the provider is called",
    async (helper) => {
      const { CostLimitExceeded } = await import("../../../src/_core/resilience/error-handler");
      const bodies = installRoutingFetch(withRequestId(jsonResponse), BLOCK_REPLY);
      const client = messages();

      await client.create(REQUEST);
      await waitForMetering(bodies);
      await settle();

      const blocked = client.create(REQUEST)[helper]();

      await expect(blocked).rejects.toBeInstanceOf(CostLimitExceeded);
      await expect(blocked).rejects.toThrow("Daily cap reached");
      await settle();
      expect(providerCallCount()).toBe(1);
      expect(bodies).toHaveLength(1);
    },
  );

  it("exposes withResponse while the first cost controls load and calls the provider after", async () => {
    const engine = await import("../../../src/_core/enforcement/engine");
    let releaseRules!: () => void;
    jest
      .spyOn(engine, "waitForInitialRules")
      .mockReturnValue(new Promise<void>((resolve) => (releaseRules = resolve)));
    const bodies = installRoutingFetch(withRequestId(jsonResponse));

    const pending = messages().create(REQUEST).withResponse();
    await settle();
    expect(providerCallCount()).toBe(0);

    releaseRules();
    const { request_id } = await pending;

    expect(request_id).toBe(REQUEST_ID);
    expect(providerCallCount()).toBe(1);
    await expectSingleMetering(bodies, { isStreamed: false });
  });
});

describe("messages.create streamed result", () => {
  async function createStream(): Promise<any> {
    return messages().create(STREAMING_REQUEST);
  }

  it("meters once when the stream is drained through tee", async () => {
    const bodies = installRoutingFetch(sseResponse);

    const [left, right] = (await createStream()).tee();
    await Promise.all([drain(left), drain(right)]);

    await expectSingleMetering(bodies, { isStreamed: true, outputTokenCount: 5 });
  });

  it("meters once when the stream is drained through toReadableStream", async () => {
    const bodies = installRoutingFetch(sseResponse);

    const reader = (await createStream()).toReadableStream().getReader();
    while (!(await reader.read()).done) {
      void 0;
    }

    await expectSingleMetering(bodies, { isStreamed: true, outputTokenCount: 5 });
  });

  it("meters the read when an earlier iterator was requested and never read", async () => {
    const bodies = installRoutingFetch(sseResponse);

    const stream = await createStream();
    stream[Symbol.asyncIterator]();
    await drain(stream);

    await expectSingleMetering(bodies, { isStreamed: true, outputTokenCount: 5 });
  });

  it("meters once when a drained stream is iterated again", async () => {
    const bodies = installRoutingFetch(sseResponse);

    const stream = await createStream();
    await drain(stream);

    await expect(drain(stream)).rejects.toThrow("Cannot iterate over a consumed stream");
    await expectSingleMetering(bodies, { isStreamed: true, stopReason: "END" });
  });
});
