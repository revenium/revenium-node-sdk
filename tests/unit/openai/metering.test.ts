import OpenAI, { type Uploadable } from "openai";
import { Stream } from "openai/core/streaming";
import "../../../src/openai/openai-augmentation";
import { createMockFetch, createReveniumConfig } from "../../helpers/fixtures";
import type { UsageMetadata } from "../../../src/_core/types/index";
import type { ProviderInfo } from "../../../src/openai/provider-detection";

jest.mock("../../../src/_core/metering/api-client", () => ({
  sendToRevenium: jest.fn().mockResolvedValue(undefined),
}));

let setConfig: typeof import("../../../src/_core/config/manager").setConfig;
let resetConfig: typeof import("../../../src/_core/config/manager").resetConfig;
let setLogger: typeof import("../../../src/_core/config/manager").setLogger;
let defaultLogger: typeof import("../../../src/_core/config/manager").defaultLogger;
let sendToRevenium: typeof import("../../../src/_core/metering/api-client").sendToRevenium;
let CompletionsInterface: typeof import("../../../src/openai/middleware").CompletionsInterface;
let EmbeddingsInterface: typeof import("../../../src/openai/middleware").EmbeddingsInterface;
let ResponsesInterface: typeof import("../../../src/openai/middleware").ResponsesInterface;
let ImagesInterface: typeof import("../../../src/openai/middleware").ImagesInterface;
let AudioSpeechInterface: typeof import("../../../src/openai/middleware").AudioSpeechInterface;
let AudioTranscriptionsInterface: typeof import("../../../src/openai/middleware").AudioTranscriptionsInterface;
let AudioTranslationsInterface: typeof import("../../../src/openai/middleware").AudioTranslationsInterface;
let DecisionsInterface: typeof import("../../../src/openai/decisions").DecisionsInterface;
let ReveniumOpenAI: typeof import("../../../src/openai/client").ReveniumOpenAI;
let trackImageUsageAsync: typeof import("../../../src/openai/middleware").trackImageUsageAsync;
let trackAudioUsageAsync: typeof import("../../../src/openai/middleware").trackAudioUsageAsync;
let trackEmbeddingsUsageAsync: typeof import("../../../src/openai/middleware").trackEmbeddingsUsageAsync;
let Provider: typeof import("../../../src/openai/provider-detection").Provider;

const RECORD_SETTLE_TICKS = 10;

async function flushPromises(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

function openAIClient(client: Record<string, unknown>): OpenAI {
  return client as unknown as OpenAI;
}

function installWarnSpy(): jest.Mock {
  const warn = jest.fn();
  setLogger({ ...defaultLogger, warn });
  return warn;
}

beforeEach(async () => {
  jest.resetModules();

  const manager = await import("../../../src/_core/config/manager");
  const apiClient = await import("../../../src/_core/metering/api-client");
  const middleware = await import("../../../src/openai/middleware");
  const decisions = await import("../../../src/openai/decisions");
  const clientModule = await import("../../../src/openai/client");
  const providerDetection = await import("../../../src/openai/provider-detection");

  setConfig = manager.setConfig;
  resetConfig = manager.resetConfig;
  setLogger = manager.setLogger;
  defaultLogger = manager.defaultLogger;
  sendToRevenium = apiClient.sendToRevenium;
  CompletionsInterface = middleware.CompletionsInterface;
  EmbeddingsInterface = middleware.EmbeddingsInterface;
  ResponsesInterface = middleware.ResponsesInterface;
  ImagesInterface = middleware.ImagesInterface;
  AudioSpeechInterface = middleware.AudioSpeechInterface;
  AudioTranscriptionsInterface = middleware.AudioTranscriptionsInterface;
  AudioTranslationsInterface = middleware.AudioTranslationsInterface;
  DecisionsInterface = decisions.DecisionsInterface;
  ReveniumOpenAI = clientModule.ReveniumOpenAI;
  trackImageUsageAsync = middleware.trackImageUsageAsync;
  trackAudioUsageAsync = middleware.trackAudioUsageAsync;
  trackEmbeddingsUsageAsync = middleware.trackEmbeddingsUsageAsync;
  Provider = providerDetection.Provider;

  setConfig(createReveniumConfig());
});

afterEach(() => {
  resetConfig();
  jest.restoreAllMocks();
});

describe("OpenAI chat metering", () => {
  const chatUsageWithCacheWrite: OpenAI.CompletionUsage = {
    prompt_tokens: 10000,
    completion_tokens: 50,
    total_tokens: 10050,
    prompt_tokens_details: { cached_tokens: 4000, cache_write_tokens: 3000 },
  };

  async function meterChat(
    usage: OpenAI.CompletionUsage,
    providerInfo: ProviderInfo = { provider: Provider.OPENAI, isAzure: false },
    chatCall: "create" | "parse" = "create",
  ): Promise<void> {
    const create = jest.fn().mockResolvedValue({
      id: "chatcmpl-metering-001",
      model: "gpt-4.1-nano-2025-04-14",
      choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      usage,
    });
    const completions = new CompletionsInterface(
      openAIClient({ chat: { completions: { create } } }),
      createReveniumConfig(),
      providerInfo,
    );

    const request = {
      model: "gpt-4.1-nano",
      messages: [{ role: "user" as const, content: "hello" }],
    };
    await (chatCall === "parse" ? completions.parse(request) : completions.create(request));
    await flushPromises();
  }

  it("meters a non-streamed chat with the tokens the provider reported", async () => {
    await meterChat({ prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 });

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        operationType: "CHAT",
        model: "gpt-4.1-nano-2025-04-14",
        inputTokenCount: 15,
        outputTokenCount: 5,
        totalTokenCount: 20,
        stopReason: "END",
        isStreamed: false,
      }),
      expect.anything(),
    );
  });

  it("meters a non-streamed chat with the input less the cache write and the write as cache creation", async () => {
    await meterChat(chatUsageWithCacheWrite);

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        inputTokenCount: 7000,
        cacheCreationTokenCount: 3000,
        cacheReadTokenCount: 4000,
        totalTokenCount: 10050,
      }),
      expect.anything(),
    );
    expect(jest.mocked(sendToRevenium).mock.calls[0][0].cacheCreation12hTokenCount).toBeUndefined();
  });

  it("meters chat.completions.parse with the input less the cache write and the write as cache creation", async () => {
    await meterChat(chatUsageWithCacheWrite, undefined, "parse");

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        inputTokenCount: 7000,
        cacheCreationTokenCount: 3000,
        cacheReadTokenCount: 4000,
        totalTokenCount: 10050,
      }),
      expect.anything(),
    );
  });

  it("meters an Azure OpenAI chat with the input less the cache write and the write as cache creation", async () => {
    await meterChat(chatUsageWithCacheWrite, { provider: Provider.AZURE_OPENAI, isAzure: true });

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "Azure",
        inputTokenCount: 7000,
        cacheCreationTokenCount: 3000,
        cacheReadTokenCount: 4000,
      }),
      expect.anything(),
    );
  });

  it("sends the chat input unchanged and warns once when the cache write exceeds the input", async () => {
    const warn = installWarnSpy();

    await meterChat({
      prompt_tokens: 1000,
      completion_tokens: 50,
      total_tokens: 1050,
      prompt_tokens_details: { cache_write_tokens: 2000 },
    });

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ inputTokenCount: 1000, cacheCreationTokenCount: 2000 }),
      expect.anything(),
    );
    expect(warn).toHaveBeenCalledTimes(1);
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

    const meterBridged = (usage: object, providerInfo?: ProviderInfo): Promise<void> =>
      meterChat(usage as OpenAI.CompletionUsage, providerInfo);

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

    it("is left out of an Azure chat that reports no split", async () => {
      await meterBridged(bridgedUsage(), { provider: Provider.AZURE_OPENAI, isAzure: true });

      expect(sentCounts()).toEqual(written1500);
    });
  });
});

describe("OpenAI structured-output parse metering", () => {
  it("meters chat.completions.parse with the tokens the provider reported", async () => {
    const create = jest.fn().mockResolvedValue({
      id: "chatcmpl-parse-001",
      model: "gpt-4.1-nano-2025-04-14",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: '{"answer":"hi"}' },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 15,
        completion_tokens: 5,
        total_tokens: 20,
        completion_tokens_details: { reasoning_tokens: 3 },
      },
    });
    const completions = new CompletionsInterface(
      openAIClient({ chat: { completions: { create } } }),
      createReveniumConfig(),
      { provider: Provider.OPENAI, isAzure: false },
    );

    await completions.parse({
      model: "gpt-4.1-nano",
      messages: [{ role: "user", content: "hello" }],
    });
    await flushPromises();

    expect(create).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionId: "chatcmpl-parse-001",
        inputTokenCount: 15,
        outputTokenCount: 5,
        totalTokenCount: 20,
        reasoningTokenCount: 3,
      }),
      expect.anything(),
    );
  });

  it("meters responses.parse once with its response id", async () => {
    const create = jest.fn().mockResolvedValue({
      id: "resp-parse-001",
      model: "gpt-4o-mini",
      status: "completed",
      output: [],
      usage: {
        input_tokens: 120,
        output_tokens: 30,
        total_tokens: 150,
        input_tokens_details: { cached_tokens: 55 },
      },
    });
    const responses = new ResponsesInterface(
      openAIClient({ responses: { create } }),
      createReveniumConfig(),
      { provider: Provider.OPENAI, isAzure: false },
    );

    await responses.parse({ model: "gpt-4o-mini", input: "hello" });
    await flushPromises();

    expect(create).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionId: "resp-parse-001",
        inputTokenCount: 120,
        cacheReadTokenCount: 55,
      }),
      expect.anything(),
    );
  });
});

describe("OpenAI Decisions metering", () => {
  const decision = {
    model: "gpt-6-luna",
    answers: [{ type: "predicate", name: "is_spam", probability: 0.02 }],
    usage: {
      input_tokens: 10000,
      output_tokens: 50,
      total_tokens: 10050,
      input_tokens_details: {
        cached_tokens: 4000,
        cache_write_tokens: 2000,
        cache_write_tokens_details: { ttl_12h_tokens: 1500 },
      },
      output_tokens_details: { reasoning_tokens: 7 },
    },
  };
  const decisionParams = {
    model: "gpt-6-luna",
    input: "Buy cheap watches now",
    questions: [{ type: "predicate", name: "is_spam", instructions: "Is this spam?" }],
  };

  function decisionsFor(client: Record<string, unknown>) {
    return new DecisionsInterface(openAIClient(client), createReveniumConfig(), {
      provider: Provider.OPENAI,
      isAzure: false,
    });
  }

  function decisionWithInput(inputTokensDetails: Record<string, number>, inputTokens: number) {
    return {
      ...decision,
      usage: {
        ...decision.usage,
        input_tokens: inputTokens,
        total_tokens: inputTokens + decision.usage.output_tokens,
        input_tokens_details: inputTokensDetails,
      },
    };
  }

  it("meters a decision with the input less the cache write and its 12-hour share, keeping the cache read inside it", async () => {
    const create = jest.fn().mockResolvedValue(decision);

    await decisionsFor({ decisions: { create } }).create(decisionParams);
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        operationType: "CHAT",
        model: "gpt-6-luna",
        inputTokenCount: 8000,
        outputTokenCount: 50,
        totalTokenCount: 10050,
        cacheReadTokenCount: 4000,
        cacheCreationTokenCount: 2000,
        cacheCreation12hTokenCount: 1500,
        reasoningTokenCount: 7,
        stopReason: "END",
      }),
      expect.anything(),
    );
  });

  it("sends the input unchanged and warns nothing when the decision wrote nothing to the cache", async () => {
    const warn = installWarnSpy();
    const create = jest.fn().mockResolvedValue(decisionWithInput({ cached_tokens: 4000 }, 10000));

    await decisionsFor({ decisions: { create } }).create(decisionParams);
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        inputTokenCount: 10000,
        cacheReadTokenCount: 4000,
        totalTokenCount: 10050,
      }),
      expect.anything(),
    );
    expect(jest.mocked(sendToRevenium).mock.calls[0][0].cacheCreationTokenCount).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it("sends zero input and warns nothing when the whole input was written to the cache", async () => {
    const warn = installWarnSpy();
    const create = jest
      .fn()
      .mockResolvedValue(decisionWithInput({ cache_write_tokens: 2000 }, 2000));

    await decisionsFor({ decisions: { create } }).create(decisionParams);
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({ inputTokenCount: 0, cacheCreationTokenCount: 2000 }),
      expect.anything(),
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it("sends the input unchanged and warns once when the cache write exceeds the input", async () => {
    const warn = installWarnSpy();
    const create = jest
      .fn()
      .mockResolvedValue(decisionWithInput({ cache_write_tokens: 2000 }, 1000));

    await decisionsFor({ decisions: { create } }).create(decisionParams);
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

  it("throws a clear error and sends nothing when the OpenAI SDK has no decisions resource", async () => {
    await decisionsFor({ decisions: { create: jest.fn().mockResolvedValue(decision) } }).create(
      decisionParams,
    );
    await flushPromises();
    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    jest.mocked(sendToRevenium).mockClear();

    await expect(decisionsFor({}).create(decisionParams)).rejects.toThrow(
      "Decisions API not available in this OpenAI SDK version (requires openai >= 7.30.0)",
    );
    await flushPromises();

    expect(sendToRevenium).not.toHaveBeenCalled();
  });

  it("records a failed decision as an error with zero tokens", async () => {
    const create = jest.fn().mockRejectedValue(new Error("upstream unavailable"));

    await expect(decisionsFor({ decisions: { create } }).create(decisionParams)).rejects.toThrow(
      "upstream unavailable",
    );
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gpt-6-luna",
        inputTokenCount: 0,
        outputTokenCount: 0,
        totalTokenCount: 0,
        stopReason: "ERROR",
        errorReason: "upstream unavailable",
      }),
      expect.anything(),
    );
  });
});

describe("OpenAI structured outputs and Decisions through the Revenium client and the openai SDK", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function serveOpenAI(body: unknown): void {
    global.fetch = createMockFetch({
      jsonBody: body,
      headers: { "content-type": "application/json" },
    });
  }

  function reveniumClient() {
    return new ReveniumOpenAI(
      { ...createReveniumConfig(), openaiApiKey: "sk-test" },
      Provider.OPENAI,
    );
  }

  const answerFormat = {
    type: "json_schema" as const,
    name: "answer",
    strict: true,
    schema: {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    },
  };

  function chatCompletion(finishReason: string) {
    return {
      id: "chatcmpl-sdk-parse",
      object: "chat.completion",
      created: 1767225600,
      model: "gpt-4o-2024-08-06",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: '{"answer":"hi"}', refusal: null },
          finish_reason: finishReason,
          logprobs: null,
        },
      ],
      usage: { prompt_tokens: 21, completion_tokens: 6, total_tokens: 27 },
    };
  }

  it("returns the parsed chat completion and meters its tokens", async () => {
    serveOpenAI(chatCompletion("stop"));

    const completion = await reveniumClient()
      .chat()
      .completions()
      .parse({
        model: "gpt-4o",
        messages: [{ role: "user", content: "hello" }],
        response_format: { type: "json_schema", json_schema: answerFormat },
      });
    await flushPromises();

    expect(completion.choices[0].message.parsed).toEqual({ answer: "hi" });
    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionId: "chatcmpl-sdk-parse",
        model: "gpt-4o-2024-08-06",
        inputTokenCount: 21,
        outputTokenCount: 6,
        totalTokenCount: 27,
        stopReason: "END",
      }),
      expect.anything(),
    );
  });

  it("meters the tokens of a chat parse cut at the length limit and rethrows the parse error", async () => {
    serveOpenAI(chatCompletion("length"));

    await expect(
      reveniumClient()
        .chat()
        .completions()
        .parse({
          model: "gpt-4o",
          messages: [{ role: "user", content: "hello" }],
          response_format: { type: "json_schema", json_schema: answerFormat },
        }),
    ).rejects.toThrow("Could not parse response content as the length limit was reached");
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionId: "chatcmpl-sdk-parse",
        inputTokenCount: 21,
        outputTokenCount: 6,
        totalTokenCount: 27,
        stopReason: "TOKEN_LIMIT",
      }),
      expect.anything(),
    );
  });

  function parsedResponse(outputText: string) {
    return {
      id: "resp-sdk-parse",
      object: "response",
      created_at: 1767225600,
      status: "completed",
      model: "gpt-4o-mini-2024-07-18",
      output: [
        {
          type: "message",
          id: "msg_1",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: outputText, annotations: [] }],
        },
      ],
      usage: {
        input_tokens: 40,
        input_tokens_details: { cached_tokens: 16 },
        output_tokens: 8,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 48,
      },
    };
  }

  it("returns the parsed Responses output and meters its tokens", async () => {
    serveOpenAI(parsedResponse('{"answer":"hi"}'));

    const response = await reveniumClient()
      .responses()
      .parse({
        model: "gpt-4o-mini",
        input: "hello",
        text: { format: answerFormat },
      });
    await flushPromises();

    expect(response.output_parsed).toEqual({ answer: "hi" });
    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionId: "resp-sdk-parse",
        inputTokenCount: 40,
        outputTokenCount: 8,
        totalTokenCount: 48,
        cacheReadTokenCount: 16,
      }),
      expect.anything(),
    );
  });

  it("meters a Responses parse that asks for a tool as END_SEQUENCE", async () => {
    serveOpenAI({
      ...parsedResponse(""),
      output: [
        {
          type: "function_call",
          id: "fc_1",
          call_id: "call_1",
          name: "get_weather",
          arguments: "{}",
          status: "completed",
        },
      ],
    });

    await reveniumClient()
      .responses()
      .parse({
        model: "gpt-4o-mini",
        input: "hello",
        text: { format: answerFormat },
      });
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionId: "resp-sdk-parse",
        inputTokenCount: 40,
        outputTokenCount: 8,
        totalTokenCount: 48,
        cacheReadTokenCount: 16,
        stopReason: "END_SEQUENCE",
      }),
      expect.anything(),
    );
  });

  it("meters the tokens of a Responses parse whose output is not valid JSON and rethrows the parse error", async () => {
    serveOpenAI(parsedResponse('{"answer":'));

    await expect(
      reveniumClient()
        .responses()
        .parse({
          model: "gpt-4o-mini",
          input: "hello",
          text: { format: answerFormat },
        }),
    ).rejects.toThrow(SyntaxError);
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionId: "resp-sdk-parse",
        inputTokenCount: 40,
        outputTokenCount: 8,
        totalTokenCount: 48,
      }),
      expect.anything(),
    );
  });

  it("refuses a decision when the openai SDK has no decisions resource and sends nothing", async () => {
    serveOpenAI({});
    const client = reveniumClient();
    delete (client.getUnderlyingClient() as { decisions?: unknown }).decisions;

    await expect(
      client.decisions().create({
        model: "gpt-6-luna",
        input: "Buy cheap watches now",
        questions: [{ type: "predicate", name: "is_spam", instructions: "Is this spam?" }],
      }),
    ).rejects.toThrow(
      "Decisions API not available in this OpenAI SDK version (requires openai >= 7.30.0)",
    );
    await flushPromises();

    expect(global.fetch).not.toHaveBeenCalled();
    expect(sendToRevenium).not.toHaveBeenCalled();
  });
});

describe("OpenAI call fields on the metered record", () => {
  const chatResponse = {
    id: "chatcmpl-fields-001",
    model: "gpt-4.1-nano-2025-04-14",
    system_fingerprint: "fp_abc",
    choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
  };

  function chatCompletions(create: jest.Mock, isAzure = false) {
    return new CompletionsInterface(
      openAIClient({ chat: { completions: { create } } }),
      createReveniumConfig(),
      { provider: isAzure ? Provider.AZURE_OPENAI : Provider.OPENAI, isAzure },
    );
  }

  beforeEach(() => {
    delete process.env.REVENIUM_CREDENTIAL_ALIAS;
  });

  afterEach(() => {
    delete process.env.REVENIUM_CREDENTIAL_ALIAS;
  });

  function wirePayload(): Record<string, unknown> {
    return JSON.parse(JSON.stringify(jest.mocked(sendToRevenium).mock.calls[0][0]));
  }

  async function chatWith(usageMetadata?: UsageMetadata, isAzure = false): Promise<void> {
    await chatCompletions(jest.fn().mockResolvedValue(chatResponse), isAzure).create({
      model: "gpt-4.1-nano",
      temperature: 0.4,
      messages: [{ role: "user", content: "hello" }],
      usageMetadata,
    });
    await flushPromises();
  }

  it("sends the request temperature, the response fingerprint and no model host for a direct OpenAI chat", async () => {
    await chatWith();

    expect(wirePayload()).toMatchObject({ temperature: 0.4, systemFingerprint: "fp_abc" });
    expect(wirePayload()).not.toHaveProperty("modelHost");
  });

  it("sends the credential alias as the subscriber credential name, the call's over the environment's", async () => {
    process.env.REVENIUM_CREDENTIAL_ALIAS = "env-alias";

    await chatWith();
    await chatWith({ credentialAlias: "call-alias" });

    const records = jest
      .mocked(sendToRevenium)
      .mock.calls.map(([payload]) => JSON.parse(JSON.stringify(payload)));
    expect(records.map((record) => record.subscriber)).toEqual([
      { credential: { name: "env-alias" } },
      { credential: { name: "call-alias" } },
    ]);
    expect(records[0]).not.toHaveProperty("credentialAlias");
  });

  it("lets the caller's usage metadata temperature win over the request temperature", async () => {
    await chatWith({ temperature: 0.9 });

    expect(wirePayload()).toMatchObject({ temperature: 0.9, systemFingerprint: "fp_abc" });
  });

  it("sends the fingerprint the stream chunks report", async () => {
    const chunks = [
      { id: "chatcmpl-fields-002", choices: [{ index: 0, delta: { content: "hi" } }] },
      {
        id: "chatcmpl-fields-002",
        system_fingerprint: "fp_stream",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      },
      { choices: [], usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 } },
    ];
    const create = jest.fn().mockImplementation(async function* () {
      yield* chunks;
    });

    const stream = await chatCompletions(create).create({
      model: "gpt-4.1-nano",
      temperature: 0,
      stream: true,
      messages: [{ role: "user", content: "hello" }],
    });
    for await (const _chunk of stream) {
      void _chunk;
    }
    await flushPromises();

    expect(wirePayload()).toMatchObject({ temperature: 0, systemFingerprint: "fp_stream" });
  });

  it("sends the Azure model host for Azure OpenAI chats", async () => {
    await chatWith(undefined, true);

    expect(wirePayload().modelHost).toBe("azure");
  });

  it("lets the caller's usage metadata model host win over the Azure model host", async () => {
    await chatWith({ modelHost: "self_hosted" }, true);

    expect(wirePayload().modelHost).toBe("self_hosted");
  });

  it("sends the request temperature on a chat the provider rejects", async () => {
    const create = jest.fn().mockRejectedValue(new Error("provider down"));

    await expect(
      chatCompletions(create).create({
        model: "gpt-4.1-nano",
        temperature: 0,
        messages: [{ role: "user", content: "hello" }],
      }),
    ).rejects.toThrow("provider down");
    await flushPromises();

    expect(wirePayload()).toMatchObject({ temperature: 0, stopReason: "ERROR" });
  });

  it("sends the Azure model host for Azure OpenAI embeddings", async () => {
    const create = jest.fn().mockResolvedValue({
      object: "list",
      model: "text-embedding-3-small",
      data: [{ object: "embedding", index: 0, embedding: [0.1] }],
      usage: { prompt_tokens: 8, total_tokens: 8 },
    });
    const embeddings = new EmbeddingsInterface(
      openAIClient({ embeddings: { create } }),
      createReveniumConfig(),
      { provider: Provider.AZURE_OPENAI, isAzure: true },
    );

    await embeddings.create({ model: "text-embedding-3-small", input: "hello" });
    await flushPromises();

    expect(wirePayload()).toMatchObject({ operationType: "EMBED", modelHost: "azure" });
  });

  describe("Responses temperature", () => {
    function completedResponse(id: string, temperature: number) {
      return {
        id,
        model: "gpt-4o-mini",
        status: "completed",
        temperature,
        output: [],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      };
    }

    function responsesWith(client: Record<string, unknown>, isAzure = false) {
      return new ResponsesInterface(openAIClient({ responses: client }), createReveniumConfig(), {
        provider: isAzure ? Provider.AZURE_OPENAI : Provider.OPENAI,
        isAzure,
      });
    }

    it("sends a zero request temperature over the temperature the response echoes", async () => {
      const create = jest.fn().mockResolvedValue(completedResponse("resp-temp-001", 1));

      await responsesWith({ create }).create({
        model: "gpt-4o-mini",
        input: "hello",
        temperature: 0,
      });
      await flushPromises();

      expect(wirePayload().temperature).toBe(0);
    });

    it("sends the Azure model host and no temperature when the request sets none, even when the response echoes one", async () => {
      const create = jest.fn().mockResolvedValue(completedResponse("resp-temp-002", 1));

      await responsesWith({ create }, true).create({ model: "gpt-4o-mini", input: "hello" });
      await flushPromises();

      expect(wirePayload().modelHost).toBe("azure");
      expect(wirePayload()).not.toHaveProperty("temperature");
    });

    it("sends the request temperature on a streamed response", async () => {
      const events = [
        { type: "response.output_text.delta", delta: "hi" },
        { type: "response.completed", response: completedResponse("resp-temp-003", 1) },
      ];
      const create = jest.fn().mockImplementation(async function* () {
        yield* events;
      });

      const stream = (await responsesWith({ create }).create({
        model: "gpt-4o-mini",
        input: "hello",
        temperature: 0.6,
        stream: true,
      })) as AsyncIterable<unknown>;
      for await (const _event of stream) {
        void _event;
      }
      await flushPromises();

      expect(wirePayload()).toMatchObject({ temperature: 0.6, isStreamed: true });
    });

    it("sends the temperature the response reports when a background response submitted elsewhere is collected", async () => {
      const retrieve = jest.fn().mockResolvedValue(completedResponse("resp-temp-004", 0.7));

      await responsesWith({ retrieve }).retrieve("resp-temp-004");
      await flushPromises();

      expect(wirePayload().temperature).toBe(0.7);
    });

    it.each([
      [{ temperature: 0.2 }, 0.2],
      [{}, undefined],
    ])(
      "sends the temperature of the request %p over the one the response echoes when its background response is collected",
      async (requestTemperature, expected) => {
        const responseId = "resp-temp-005";
        const create = jest
          .fn()
          .mockResolvedValue({ id: responseId, model: "gpt-4o-mini", status: "queued" });
        const retrieve = jest.fn().mockResolvedValue(completedResponse(responseId, 1));
        const responses = responsesWith({ create, retrieve });

        await responses.create({
          model: "gpt-4o-mini",
          input: "hello",
          background: true,
          ...requestTemperature,
        });
        await responses.retrieve(responseId);
        await flushPromises();

        expect(wirePayload().temperature).toBe(expected);
      },
    );
  });

  describe("Decisions temperature", () => {
    const decisionParams = {
      model: "gpt-6-luna",
      input: "Buy cheap watches now",
      temperature: 0.3,
      questions: [{ type: "predicate", name: "is_spam", instructions: "Is this spam?" }],
    };

    function decisionsWith(create: jest.Mock) {
      return new DecisionsInterface(
        openAIClient({ decisions: { create } }),
        createReveniumConfig(),
        { provider: Provider.OPENAI, isAzure: false },
      );
    }

    it("sends the request temperature on a decision", async () => {
      const create = jest.fn().mockResolvedValue({
        model: "gpt-6-luna",
        answers: [],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      });

      await decisionsWith(create).create(decisionParams);
      await flushPromises();

      expect(wirePayload().temperature).toBe(0.3);
    });

    it("sends the request temperature on a decision the provider rejects", async () => {
      const create = jest.fn().mockRejectedValue(new Error("provider down"));

      await expect(decisionsWith(create).create(decisionParams)).rejects.toThrow("provider down");
      await flushPromises();

      expect(wirePayload()).toMatchObject({ temperature: 0.3, stopReason: "ERROR" });
    });
  });

  describe("service tiers", () => {
    async function chatServedAs(responseServiceTier: string | null): Promise<void> {
      const create = jest
        .fn()
        .mockResolvedValue({ ...chatResponse, service_tier: responseServiceTier });
      await chatCompletions(create).create({
        model: "gpt-4.1-nano",
        service_tier: "priority",
        messages: [{ role: "user", content: "hello" }],
      });
      await flushPromises();
    }

    it("sends the tier the request asked for and the tier the response was served at", async () => {
      await chatServedAs("default");

      expect(wirePayload()).toMatchObject({
        requestedServiceTier: "priority",
        actualServiceTier: "default",
      });
      expect(wirePayload()).not.toHaveProperty("priorityTier");
    });

    it("sends no served tier when the response reports it as null", async () => {
      await chatServedAs(null);

      expect(wirePayload().requestedServiceTier).toBe("priority");
      expect(wirePayload()).not.toHaveProperty("actualServiceTier");
    });

    it("sends the tier the stream chunks report", async () => {
      const chunks = [
        {
          id: "chatcmpl-tier-001",
          service_tier: "flex",
          choices: [{ index: 0, delta: { content: "hi" } }],
        },
        { id: "chatcmpl-tier-001", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 } },
      ];
      const create = jest.fn().mockImplementation(async function* () {
        yield* chunks;
      });

      const stream = await chatCompletions(create).create({
        model: "gpt-4.1-nano",
        service_tier: "flex",
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      });
      for await (const _chunk of stream) {
        void _chunk;
      }
      await flushPromises();

      expect(wirePayload()).toMatchObject({
        requestedServiceTier: "flex",
        actualServiceTier: "flex",
        isStreamed: true,
      });
    });

    it("sends the tier a Responses create reports", async () => {
      const create = jest.fn().mockResolvedValue({
        id: "resp-tier-001",
        model: "gpt-4o-mini",
        status: "completed",
        service_tier: "flex",
        output: [],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      });
      const responses = new ResponsesInterface(
        openAIClient({ responses: { create } }),
        createReveniumConfig(),
        { provider: Provider.OPENAI, isAzure: false },
      );

      await responses.create({ model: "gpt-4o-mini", input: "hello", service_tier: "auto" });
      await flushPromises();

      expect(wirePayload()).toMatchObject({
        requestedServiceTier: "auto",
        actualServiceTier: "flex",
      });
    });

    it("sends the tier a createStreaming chat asked for and the tier its chunks report", async () => {
      const create = jest.fn().mockImplementation(async function* () {
        yield {
          id: "chatcmpl-tier-002",
          service_tier: "default",
          choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }],
        };
        yield { choices: [], usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 } };
      });

      const stream = await chatCompletions(create).createStreaming({
        model: "gpt-4.1-nano",
        service_tier: "priority",
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      });
      for await (const _chunk of stream) {
        void _chunk;
      }
      await flushPromises();

      expect(wirePayload()).toMatchObject({
        requestedServiceTier: "priority",
        actualServiceTier: "default",
        isStreamed: true,
      });
    });

    function tierResponses(client: Record<string, unknown>) {
      return new ResponsesInterface(openAIClient({ responses: client }), createReveniumConfig(), {
        provider: Provider.OPENAI,
        isAzure: false,
      });
    }

    it("sends the tier a streamed response asked for and the tier its completed response reports", async () => {
      const events = [
        { type: "response.output_text.delta", delta: "hi" },
        {
          type: "response.completed",
          response: {
            id: "resp-tier-002",
            model: "gpt-4o-mini",
            status: "completed",
            service_tier: "default",
            output: [],
            usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
          },
        },
      ];
      const create = jest.fn().mockImplementation(async function* () {
        yield* events;
      });

      const stream = (await tierResponses({ create }).create({
        model: "gpt-4o-mini",
        input: "hello",
        service_tier: "flex",
        stream: true,
      })) as AsyncIterable<unknown>;
      for await (const _event of stream) {
        void _event;
      }
      await flushPromises();

      expect(wirePayload()).toMatchObject({
        requestedServiceTier: "flex",
        actualServiceTier: "default",
        isStreamed: true,
      });
    });

    it("sends only the requested tier on a Responses create the provider rejects", async () => {
      const create = jest.fn().mockRejectedValue(new Error("provider down"));

      await expect(
        tierResponses({ create }).create({
          model: "gpt-4o-mini",
          input: "hello",
          service_tier: "priority",
        }),
      ).rejects.toThrow("provider down");
      await flushPromises();

      expect(wirePayload()).toMatchObject({
        requestedServiceTier: "priority",
        stopReason: "ERROR",
      });
      expect(wirePayload()).not.toHaveProperty("actualServiceTier");
    });

    it.each([
      {
        outcome: "answers",
        create: () =>
          jest.fn().mockResolvedValue({
            model: "gpt-6-luna",
            answers: [],
            usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
          }),
        failed: false,
      },
      {
        outcome: "rejects",
        create: () => jest.fn().mockRejectedValue(new Error("provider down")),
        failed: true,
      },
    ])(
      "sends the tier a decision asked for when the provider $outcome",
      async ({ create, failed }) => {
        const decisions = new DecisionsInterface(
          openAIClient({ decisions: { create: create() } }),
          createReveniumConfig(),
          { provider: Provider.OPENAI, isAzure: false },
        );

        await decisions
          .create({ model: "gpt-6-luna", input: "Buy cheap watches now", service_tier: "flex" })
          .catch(() => undefined);
        await flushPromises();

        expect(wirePayload().requestedServiceTier).toBe("flex");
        expect(wirePayload().stopReason === "ERROR").toBe(failed);
      },
    );

    it("sends only the requested tier on a chat the provider rejects", async () => {
      const create = jest.fn().mockRejectedValue(new Error("provider down"));

      await expect(
        chatCompletions(create).create({
          model: "gpt-4.1-nano",
          service_tier: "priority",
          messages: [{ role: "user", content: "hello" }],
        }),
      ).rejects.toThrow("provider down");
      await flushPromises();

      expect(wirePayload()).toMatchObject({
        requestedServiceTier: "priority",
        stopReason: "ERROR",
      });
      expect(wirePayload()).not.toHaveProperty("actualServiceTier");
    });
  });
});

describe("OpenAI embeddings metering", () => {
  it("meters an embeddings call with its input tokens", async () => {
    const create = jest.fn().mockResolvedValue({
      object: "list",
      model: "text-embedding-3-small",
      data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }],
      usage: { prompt_tokens: 8, total_tokens: 8 },
    });
    const embeddings = new EmbeddingsInterface(
      openAIClient({ embeddings: { create } }),
      createReveniumConfig(),
      { provider: Provider.OPENAI, isAzure: false },
    );

    await embeddings.create({ model: "text-embedding-3-small", input: "hello" });
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        operationType: "EMBED",
        inputTokenCount: 8,
        totalTokenCount: 8,
      }),
      expect.anything(),
    );
  });

  it("sends a failed embeddings record as ERROR with no billable tokens even when tokens are passed", async () => {
    trackEmbeddingsUsageAsync({
      transactionId: "embed-failed-001",
      model: "text-embedding-3-small",
      promptTokens: 8,
      totalTokens: 8,
      duration: 5,
      requestStartTime: Date.now(),
      failed: true,
    });
    await flushPromises();

    expect(sendToRevenium).toHaveBeenCalledWith(
      expect.objectContaining({
        operationType: "EMBED",
        inputTokenCount: 0,
        totalTokenCount: 0,
        stopReason: "ERROR",
      }),
      undefined,
    );
  });
});

describe("OpenAI image, audio and embedding calls the provider rejects", () => {
  const UPLOAD = {} as Uploadable;
  const openAI = () => ({ provider: Provider.OPENAI, isAzure: false });
  let savedRegion: string | undefined;

  beforeEach(() => {
    savedRegion = process.env.REVENIUM_REGION;
    process.env.REVENIUM_REGION = "eu-west-1";
  });

  afterEach(() => {
    if (savedRegion === undefined) delete process.env.REVENIUM_REGION;
    else process.env.REVENIUM_REGION = savedRegion;
  });

  async function settledRecords(): Promise<Record<string, unknown>[]> {
    for (let tick = 0; tick < RECORD_SETTLE_TICKS; tick++) {
      await flushPromises();
    }
    return jest
      .mocked(sendToRevenium)
      .mock.calls.map(([payload]) => payload as unknown as Record<string, unknown>);
  }

  const routes = [
    {
      method: "images.generate",
      success: { data: [{ url: "https://example.com/1.png" }] },
      call: (provider: jest.Mock) =>
        new ImagesInterface(
          { generate: provider } as unknown as OpenAI.Images,
          createReveniumConfig(),
          openAI(),
        ).generate({ model: "gpt-image-1", prompt: "a cat" }),
      record: { operationType: "IMAGE", operationSubtype: "generation", model: "gpt-image-1" },
      failedQuantity: { actualImageCount: 0 },
    },
    {
      method: "images.edit",
      success: { data: [{ url: "https://example.com/1.png" }] },
      call: (provider: jest.Mock) =>
        new ImagesInterface(
          { edit: provider } as unknown as OpenAI.Images,
          createReveniumConfig(),
          openAI(),
        ).edit({ model: "gpt-image-1", image: UPLOAD, prompt: "a cat" }),
      record: { operationType: "IMAGE", operationSubtype: "edit", model: "gpt-image-1" },
      failedQuantity: { actualImageCount: 0 },
    },
    {
      method: "images.createVariation",
      success: { data: [{ url: "https://example.com/1.png" }] },
      call: (provider: jest.Mock) =>
        new ImagesInterface(
          { createVariation: provider } as unknown as OpenAI.Images,
          createReveniumConfig(),
          openAI(),
        ).createVariation({ model: "dall-e-2", image: UPLOAD }),
      record: { operationType: "IMAGE", operationSubtype: "variation", model: "dall-e-2" },
      failedQuantity: { actualImageCount: 0 },
    },
    {
      method: "audio.transcriptions.create",
      success: { text: "hello" },
      call: (provider: jest.Mock) =>
        new AudioTranscriptionsInterface(
          { create: provider } as unknown as OpenAI.Audio.Transcriptions,
          createReveniumConfig(),
          openAI(),
        ).create({ model: "whisper-1", file: UPLOAD }),
      record: { operationType: "AUDIO", operationSubtype: "transcription", model: "whisper-1" },
      failedQuantity: { durationSeconds: 0 },
    },
    {
      method: "audio.translations.create",
      success: { text: "hello" },
      call: (provider: jest.Mock) =>
        new AudioTranslationsInterface(
          { create: provider } as unknown as OpenAI.Audio.Translations,
          createReveniumConfig(),
          openAI(),
        ).create({ model: "whisper-1", file: UPLOAD }),
      record: { operationType: "AUDIO", operationSubtype: "translation", model: "whisper-1" },
      failedQuantity: { durationSeconds: 0 },
    },
    {
      method: "audio.speech.create",
      success: {},
      call: (provider: jest.Mock) =>
        new AudioSpeechInterface(
          { create: provider } as unknown as OpenAI.Audio.Speech,
          createReveniumConfig(),
          openAI(),
        ).create({ model: "tts-1", input: "hello", voice: "alloy" }),
      record: { operationType: "AUDIO", operationSubtype: "tts", model: "tts-1" },
      failedQuantity: {
        characterCount: 0,
        attributes: expect.objectContaining({ requested_character_count: 0 }),
      },
    },
    {
      method: "embeddings.create",
      success: {
        object: "list",
        model: "text-embedding-3-small",
        data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }],
        usage: { prompt_tokens: 8, total_tokens: 8 },
      },
      call: (provider: jest.Mock) =>
        new EmbeddingsInterface(
          openAIClient({ embeddings: { create: provider } }),
          createReveniumConfig(),
          openAI(),
        ).create({ model: "text-embedding-3-small", input: "hello" }),
      record: { operationType: "EMBED", model: "text-embedding-3-small" },
      failedQuantity: { inputTokenCount: 0, totalTokenCount: 0 },
    },
  ];

  it.each(routes)(
    "$method sends one ERROR record with no billable quantity and rethrows the provider error",
    async ({ call, record, failedQuantity }) => {
      const providerError = new OpenAI.BadRequestError(
        400,
        { code: "content_policy_violation", message: "Your request was rejected" },
        "Your request was rejected",
        new Headers(),
      );

      await expect(call(jest.fn().mockRejectedValue(providerError))).rejects.toBe(providerError);

      const records = await settledRecords();
      expect(records).toHaveLength(1);
      expect(records[0]).toEqual(
        expect.objectContaining({
          ...record,
          ...failedQuantity,
          stopReason: "ERROR",
          errorReason: providerError.message,
        }),
      );
    },
  );

  it.each(routes)(
    "$method sends one ERROR record for a rejected call and one END record for the answered retry",
    async ({ call, success, record }) => {
      const provider = jest
        .fn()
        .mockRejectedValueOnce(new Error("Rate limit reached"))
        .mockResolvedValueOnce(success);

      await expect(call(provider)).rejects.toThrow("Rate limit reached");
      expect((await settledRecords()).map((sent) => sent.stopReason)).toEqual(["ERROR"]);

      await call(provider);
      const records = await settledRecords();
      expect(records.map((sent) => sent.stopReason)).toEqual(["ERROR", "END"]);
      expect(records[1]).toEqual(expect.objectContaining({ ...record, stopReason: "END" }));
      expect(records[1].errorReason).toBeUndefined();
    },
  );
});

describe("OpenAI image edit top-level image fields", () => {
  const SOURCE_TRANSACTION_ID = "img-src-1";

  const edit = (provider: jest.Mock) =>
    new ImagesInterface({ edit: provider } as unknown as OpenAI.Images, createReveniumConfig(), {
      provider: Provider.OPENAI,
      isAzure: false,
    }).edit(
      {
        model: "dall-e-2",
        image: {} as Uploadable,
        prompt: "add a hat",
        response_format: "b64_json",
      },
      { sourceTransactionId: SOURCE_TRANSACTION_ID },
    );

  async function sentRecord(): Promise<Record<string, unknown>> {
    for (let tick = 0; tick < RECORD_SETTLE_TICKS; tick++) {
      await flushPromises();
    }
    return jest.mocked(sendToRevenium).mock.calls[0][0] as unknown as Record<string, unknown>;
  }

  it("sends the source image, delivery format and source transaction of an edit", async () => {
    await edit(jest.fn().mockResolvedValue({ data: [{ b64_json: "abc" }] }));

    expect(await sentRecord()).toEqual(
      expect.objectContaining({
        operationType: "IMAGE",
        operationSubtype: "edit",
        sourceImageProvided: true,
        format: "b64_json",
        sourceTransactionId: SOURCE_TRANSACTION_ID,
      }),
    );
  });

  it("still reports the source image of an edit the provider rejects", async () => {
    const providerError = new Error("Your request was rejected");

    await expect(edit(jest.fn().mockRejectedValue(providerError))).rejects.toBe(providerError);

    expect(await sentRecord()).toEqual(
      expect.objectContaining({
        stopReason: "ERROR",
        sourceImageProvided: true,
        actualImageCount: 0,
      }),
    );
  });
});

describe("OpenAI media record environment defaults", () => {
  const MEDIA_ENV_KEYS = [
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "AZURE_REGION",
    "GCP_REGION",
    "GOOGLE_CLOUD_REGION",
    "REVENIUM_REGION",
    "REVENIUM_TICKET_ID",
    "REVENIUM_CREDENTIAL_ALIAS",
  ];
  let savedMediaEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedMediaEnv = Object.fromEntries(MEDIA_ENV_KEYS.map((key) => [key, process.env[key]]));
    for (const key of MEDIA_ENV_KEYS) delete process.env[key];
    process.env.REVENIUM_REGION = "eu-west-1";
    process.env.REVENIUM_TICKET_ID = "ENG-123";
  });

  afterEach(() => {
    jest.useRealTimers();
    for (const key of MEDIA_ENV_KEYS) {
      if (savedMediaEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedMediaEnv[key];
    }
  });

  function trackImageAndSpeech(isAzure: boolean, metadata?: UsageMetadata): void {
    const providerInfo = {
      provider: isAzure ? Provider.AZURE_OPENAI : Provider.OPENAI,
      isAzure,
    };
    trackImageUsageAsync(
      "generation",
      { data: [{ url: "https://example.com/1.png" }] },
      { model: "dall-e-3", prompt: "a cat" },
      Date.now() - 1000,
      1000,
      {},
      providerInfo,
      metadata,
    );
    trackAudioUsageAsync(
      "tts",
      {},
      { model: "tts-1", input: "hello", voice: "alloy" },
      Date.now() - 1000,
      1000,
      {},
      providerInfo,
      metadata,
    );
  }

  async function meterImageAndSpeech(
    isAzure: boolean,
    metadata?: UsageMetadata,
  ): Promise<unknown[]> {
    trackImageAndSpeech(isAzure, metadata);
    await flushPromises();

    return jest
      .mocked(sendToRevenium)
      .mock.calls.map(([payload]) => ({ region: payload.region, ticketId: payload.ticketId }));
  }

  it("sends the credential alias as the subscriber credential name on OpenAI image and audio records", async () => {
    process.env.REVENIUM_CREDENTIAL_ALIAS = "env-alias";
    const recordedSubscribers = () =>
      jest
        .mocked(sendToRevenium)
        .mock.calls.map(([payload]) => JSON.parse(JSON.stringify(payload)).subscriber);

    trackImageAndSpeech(false);
    await flushPromises();
    const fromEnvironment = recordedSubscribers();

    trackImageAndSpeech(false, {
      credentialAlias: "call-alias",
      subscriber: { credential: { name: "team-a" } },
    });
    await flushPromises();

    const envCredential = { credential: { name: "env-alias" } };
    const callerCredential = { credential: { name: "team-a" } };
    expect(fromEnvironment).toEqual([envCredential, envCredential]);
    expect(recordedSubscribers().slice(2)).toEqual([callerCredential, callerCredential]);
    for (const [payload] of jest.mocked(sendToRevenium).mock.calls) {
      expect(payload).not.toHaveProperty("credentialAlias");
    }
  });

  it("reports the environment ticket and server region on OpenAI image and audio records, like chat", async () => {
    const expected = { region: "eu-west-1", ticketId: "ENG-123" };

    expect(await meterImageAndSpeech(false)).toEqual([expected, expected]);
  });

  it("reports the environment ticket but no server region on Azure OpenAI image and audio records", async () => {
    const expected = { region: undefined, ticketId: "ENG-123" };

    expect(await meterImageAndSpeech(true)).toEqual([expected, expected]);
  });

  it("keeps the caller's region on OpenAI image and audio records without looking up the server region", async () => {
    delete process.env.REVENIUM_REGION;
    const regionLookup = jest
      .spyOn(global, "fetch")
      .mockRejectedValue(new Error("no instance metadata service"));
    const expected = { region: "europe-west4", ticketId: "ENG-123" };

    expect(await meterImageAndSpeech(false, { region: "europe-west4" })).toEqual([
      expected,
      expected,
    ]);
    expect(regionLookup).not.toHaveBeenCalled();
  });

  it("stamps OpenAI image and audio records when the response arrives, not when the server region lookup ends", async () => {
    delete process.env.REVENIUM_REGION;
    let answerRegionLookup!: () => void;
    const regionLookupAnswered = new Promise<void>((resolve) => {
      answerRegionLookup = resolve;
    });
    jest.spyOn(global, "fetch").mockImplementation(async () => {
      await regionLookupAnswered;
      return new Response("us-west-2");
    });
    const responseArrived = new Date("2026-10-29T12:00:00.000Z");
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick"], now: responseArrived });

    trackImageAndSpeech(false);
    jest.setSystemTime(responseArrived.getTime() + 900);
    answerRegionLookup();
    await flushPromises();

    const expected = { responseTime: responseArrived.toISOString(), region: "us-west-2" };
    expect(
      jest.mocked(sendToRevenium).mock.calls.map(([payload]) => ({
        responseTime: payload.responseTime,
        region: payload.region,
      })),
    ).toEqual([expected, expected]);
  });
});

describe("OpenAI usage metadata placed inside the request", () => {
  const usageMetadata: UsageMetadata = {
    subscriber: { id: "sub-1", email: "a@example.com" },
    traceId: "trace-1",
    agenticJobId: "job-1",
    organizationName: "org-1",
  };
  const openAI = () => ({ provider: Provider.OPENAI, isAzure: false });
  let savedRegion: string | undefined;

  beforeEach(() => {
    savedRegion = process.env.REVENIUM_REGION;
    process.env.REVENIUM_REGION = "eu-west-1";
  });

  afterEach(() => {
    if (savedRegion === undefined) delete process.env.REVENIUM_REGION;
    else process.env.REVENIUM_REGION = savedRegion;
  });

  async function firstRecord(): Promise<Record<string, unknown>> {
    for (
      let attempt = 0;
      attempt < RECORD_SETTLE_TICKS && jest.mocked(sendToRevenium).mock.calls.length === 0;
      attempt++
    ) {
      await flushPromises();
    }
    expect(sendToRevenium).toHaveBeenCalledTimes(1);
    return jest.mocked(sendToRevenium).mock.calls[0][0] as unknown as Record<string, unknown>;
  }

  function chatCompletion() {
    return {
      id: "chatcmpl-metadata-001",
      model: "gpt-4.1-nano-2025-04-14",
      choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
    };
  }

  function chatMessages(): OpenAI.ChatCompletionMessageParam[] {
    return [{ role: "user", content: "hello" }];
  }

  interface ProviderCall {
    providerCreate: jest.Mock;
    params: Record<string, unknown>;
  }

  const methods: Array<{ method: string; call: () => Promise<ProviderCall> }> = [
    {
      method: "chat completions create",
      call: async () => {
        const providerCreate = jest.fn().mockResolvedValue(chatCompletion());
        const params = { model: "gpt-4.1-nano", messages: chatMessages(), usageMetadata };
        await new CompletionsInterface(
          openAIClient({ chat: { completions: { create: providerCreate } } }),
          createReveniumConfig(),
          openAI(),
        ).create(params);
        return { providerCreate, params };
      },
    },
    {
      method: "chat completions createStreaming",
      call: async () => {
        const providerCreate = jest.fn().mockImplementation(async function* () {
          yield { choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] };
          yield {
            choices: [],
            usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
          };
        });
        const params = {
          model: "gpt-4.1-nano",
          messages: chatMessages(),
          stream: true as const,
          usageMetadata,
        };
        const stream = await new CompletionsInterface(
          openAIClient({ chat: { completions: { create: providerCreate } } }),
          createReveniumConfig(),
          openAI(),
        ).createStreaming(params);
        for await (const chunk of stream) {
          expect(chunk).toBeDefined();
        }
        return { providerCreate, params };
      },
    },
    {
      method: "embeddings create",
      call: async () => {
        const providerCreate = jest.fn().mockResolvedValue({
          object: "list",
          model: "text-embedding-3-small",
          data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }],
          usage: { prompt_tokens: 8, total_tokens: 8 },
        });
        const params = { model: "text-embedding-3-small", input: "hello", usageMetadata };
        await new EmbeddingsInterface(
          openAIClient({ embeddings: { create: providerCreate } }),
          createReveniumConfig(),
          openAI(),
        ).create(params);
        return { providerCreate, params };
      },
    },
    {
      method: "responses create",
      call: async () => {
        const providerCreate = jest.fn().mockResolvedValue({
          id: "resp-metadata-001",
          model: "gpt-4o-mini",
          status: "completed",
          output: [],
          usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
        });
        const params = { model: "gpt-4o-mini", input: "hello", usageMetadata };
        await new ResponsesInterface(
          openAIClient({ responses: { create: providerCreate } }),
          createReveniumConfig(),
          openAI(),
        ).create(params);
        return { providerCreate, params };
      },
    },
    {
      method: "decisions create",
      call: async () => {
        const providerCreate = jest.fn().mockResolvedValue({
          model: "gpt-6-luna",
          answers: [{ type: "predicate", name: "is_spam", probability: 0.02 }],
          usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
        });
        const params = {
          model: "gpt-6-luna",
          input: "Buy cheap watches now",
          questions: [{ type: "predicate", name: "is_spam", instructions: "Is this spam?" }],
          usageMetadata,
        };
        await new DecisionsInterface(
          openAIClient({ decisions: { create: providerCreate } }),
          createReveniumConfig(),
          openAI(),
        ).create(params);
        return { providerCreate, params };
      },
    },
  ];

  it.each(methods)(
    "$method keeps usageMetadata out of the provider request and puts it on the record",
    async ({ call }) => {
      const { providerCreate, params } = await call();

      expect(providerCreate).toHaveBeenCalledTimes(1);
      expect(providerCreate.mock.calls[0][0]).not.toHaveProperty("usageMetadata");
      expect(await firstRecord()).toEqual(
        expect.objectContaining({
          subscriber: expect.objectContaining({ id: "sub-1" }),
          traceId: "trace-1",
          agenticJobId: "job-1",
          organizationName: "org-1",
        }),
      );
      expect(params).toHaveProperty("usageMetadata", usageMetadata);
    },
  );

  it("the second argument is used whole over usageMetadata inside the request", async () => {
    const providerCreate = jest.fn().mockResolvedValue(chatCompletion());

    await new CompletionsInterface(
      openAIClient({ chat: { completions: { create: providerCreate } } }),
      createReveniumConfig(),
      openAI(),
    ).create(
      { model: "gpt-4.1-nano", messages: chatMessages(), usageMetadata },
      { subscriber: { id: "sub-2" } },
    );

    expect(providerCreate.mock.calls[0][0]).not.toHaveProperty("usageMetadata");
    const record = await firstRecord();
    expect(record.subscriber).toEqual(expect.objectContaining({ id: "sub-2" }));
    expect(record.traceId).not.toBe("trace-1");
    expect(record.agenticJobId).not.toBe("job-1");
  });

  it("sends the chat completion record without a per-call job id the metering API would reject", async () => {
    const providerCreate = jest.fn().mockResolvedValue(chatCompletion());

    await new CompletionsInterface(
      openAIClient({ chat: { completions: { create: providerCreate } } }),
      createReveniumConfig(),
      openAI(),
    ).create({ model: "gpt-4.1-nano", messages: chatMessages() }, { agenticJobId: "order #42" });

    expect(await firstRecord()).not.toHaveProperty("agenticJobId");
  });

  it.each([
    {
      method: "images generate",
      call: async () => {
        const generate = jest
          .fn()
          .mockResolvedValue({ data: [{ url: "https://example.com/1.png" }] });
        await new ImagesInterface(
          { generate } as unknown as OpenAI.Images,
          createReveniumConfig(),
          openAI(),
        ).generate({ model: "dall-e-3", prompt: "a cat" }, usageMetadata);
        return generate;
      },
    },
    {
      method: "audio speech create",
      call: async () => {
        const create = jest.fn().mockResolvedValue({});
        await new AudioSpeechInterface(
          { create } as unknown as OpenAI.Audio.Speech,
          createReveniumConfig(),
          openAI(),
        ).create({ model: "tts-1", input: "hello", voice: "alloy" }, usageMetadata);
        return create;
      },
    },
  ])("$method accepts usage metadata as the second argument", async ({ call }) => {
    const providerCall = await call();

    expect(providerCall).toHaveBeenCalledTimes(1);
    expect(providerCall.mock.calls[0][0]).not.toHaveProperty("usageMetadata");
    expect(await firstRecord()).toEqual(
      expect.objectContaining({
        subscriber: expect.objectContaining({ id: "sub-1" }),
        traceId: "trace-1",
      }),
    );
  });

  const UPLOAD = {} as Uploadable;

  it.each([
    {
      method: "images generate",
      call: async () => {
        const generate = jest
          .fn()
          .mockResolvedValue({ data: [{ url: "https://example.com/1.png" }] });
        await new ImagesInterface(
          { generate } as unknown as OpenAI.Images,
          createReveniumConfig(),
          openAI(),
        ).generate({ model: "dall-e-3", prompt: "a cat", usageMetadata });
        return generate;
      },
    },
    {
      method: "images generate with stream true",
      call: async () => {
        const generate = jest.fn().mockResolvedValue({
          async *[Symbol.asyncIterator]() {
            yield { type: "image_generation.completed", b64_json: "final" };
          },
        });
        const stream = await new ImagesInterface(
          { generate } as unknown as OpenAI.Images,
          createReveniumConfig(),
          openAI(),
        ).generate({ model: "gpt-image-1", prompt: "a cat", stream: true, usageMetadata });
        for await (const event of stream) {
          void event;
        }
        return generate;
      },
    },
    {
      method: "images edit",
      call: async () => {
        const edit = jest.fn().mockResolvedValue({ data: [{ url: "https://example.com/1.png" }] });
        await new ImagesInterface(
          { edit } as unknown as OpenAI.Images,
          createReveniumConfig(),
          openAI(),
        ).edit({ model: "gpt-image-1", image: UPLOAD, prompt: "a cat", usageMetadata });
        return edit;
      },
    },
    {
      method: "images createVariation",
      call: async () => {
        const createVariation = jest
          .fn()
          .mockResolvedValue({ data: [{ url: "https://example.com/1.png" }] });
        await new ImagesInterface(
          { createVariation } as unknown as OpenAI.Images,
          createReveniumConfig(),
          openAI(),
        ).createVariation({ image: UPLOAD, usageMetadata });
        return createVariation;
      },
    },
    {
      method: "audio transcriptions create",
      call: async () => {
        const create = jest.fn().mockResolvedValue({ text: "hello" });
        await new AudioTranscriptionsInterface(
          { create } as unknown as OpenAI.Audio.Transcriptions,
          createReveniumConfig(),
          openAI(),
        ).create({ model: "whisper-1", file: UPLOAD, usageMetadata });
        return create;
      },
    },
    {
      method: "audio translations create",
      call: async () => {
        const create = jest.fn().mockResolvedValue({ text: "hello" });
        await new AudioTranslationsInterface(
          { create } as unknown as OpenAI.Audio.Translations,
          createReveniumConfig(),
          openAI(),
        ).create({ model: "whisper-1", file: UPLOAD, usageMetadata });
        return create;
      },
    },
    {
      method: "audio speech create",
      call: async () => {
        const create = jest.fn().mockResolvedValue({});
        await new AudioSpeechInterface(
          { create } as unknown as OpenAI.Audio.Speech,
          createReveniumConfig(),
          openAI(),
        ).create({ model: "tts-1", input: "hello", voice: "alloy", usageMetadata });
        return create;
      },
    },
  ])("$method accepts usageMetadata inside the request", async ({ call }) => {
    const providerCall = await call();

    expect(providerCall).toHaveBeenCalledTimes(1);
    expect(providerCall.mock.calls[0][0]).not.toHaveProperty("usageMetadata");
    expect(await firstRecord()).toEqual(
      expect.objectContaining({
        subscriber: expect.objectContaining({ id: "sub-1" }),
        traceId: "trace-1",
      }),
    );
  });
});

describe("OpenAI calls the provider refuses", () => {
  const rateLimited = () =>
    OpenAI.APIError.generate(
      429,
      { error: { message: "Rate limit reached for gpt-4.1-nano" } },
      undefined,
      new Headers(),
    );

  function chatCompletions(create: jest.Mock) {
    return new CompletionsInterface(
      openAIClient({ chat: { completions: { create } } }),
      createReveniumConfig(),
      { provider: Provider.OPENAI, isAzure: false },
    );
  }

  function wirePayload(): Record<string, unknown> {
    return JSON.parse(JSON.stringify(jest.mocked(sendToRevenium).mock.calls[0][0]));
  }

  const chat = (create: jest.Mock, usageMetadata?: UsageMetadata) =>
    chatCompletions(create).create({
      model: "gpt-4.1-nano",
      messages: [{ role: "user", content: "hello" }],
      usageMetadata,
    });

  it("sends the status code and the provider's reason when a chat is rate limited", async () => {
    const refusal = rateLimited();

    await expect(chat(jest.fn().mockRejectedValue(refusal))).rejects.toBe(refusal);
    await flushPromises();

    expect(wirePayload()).toMatchObject({
      stopReason: "ERROR",
      errorCode: 429,
      errorReason: expect.stringContaining("Rate limit reached"),
    });
    expect(wirePayload()).not.toHaveProperty("billingSkipped");
  });

  it("sends the status code when a streamed chat is refused before it starts", async () => {
    const create = jest.fn().mockRejectedValue(rateLimited());

    await expect(
      chatCompletions(create).createStreaming({
        model: "gpt-4.1-nano",
        messages: [{ role: "user", content: "hello" }],
        stream: true,
      }),
    ).rejects.toThrow("Rate limit reached");
    await flushPromises();

    expect(wirePayload()).toMatchObject({ isStreamed: true, errorCode: 429 });
  });

  it("sends the caller's billing skip on the refused call without adding one itself", async () => {
    await expect(
      chat(jest.fn().mockRejectedValue(rateLimited()), {
        billingSkipped: true,
        skipReason: "FREE_TIER",
      }),
    ).rejects.toThrow();
    await flushPromises();

    expect(wirePayload()).toMatchObject({
      errorCode: 429,
      billingSkipped: true,
      skipReason: "FREE_TIER",
    });
  });

  it("keeps the caller's error code when the provider error carries no status", async () => {
    await expect(
      chat(jest.fn().mockRejectedValue(new Error("socket hang up")), { errorCode: 503 }),
    ).rejects.toThrow("socket hang up");
    await flushPromises();

    expect(wirePayload()).toMatchObject({ errorReason: "socket hang up", errorCode: 503 });
  });

  it("sends the status of an Azure chat refusal along with the Azure model host", async () => {
    const create = jest.fn().mockRejectedValue(rateLimited());
    const completions = new CompletionsInterface(
      openAIClient({ chat: { completions: { create } } }),
      createReveniumConfig(),
      { provider: Provider.AZURE_OPENAI, isAzure: true },
    );

    await expect(
      completions.create({ model: "gpt-4.1-nano", messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toThrow("Rate limit reached");
    await flushPromises();

    expect(wirePayload()).toMatchObject({ modelHost: "azure", errorCode: 429 });
  });

  it("sends the status of a refused Responses call", async () => {
    const create = jest.fn().mockRejectedValue(rateLimited());
    const responses = new ResponsesInterface(
      openAIClient({ responses: { create } }),
      createReveniumConfig(),
      { provider: Provider.OPENAI, isAzure: false },
    );

    await expect(responses.create({ model: "gpt-4o-mini", input: "hello" })).rejects.toThrow(
      "Rate limit reached",
    );
    await flushPromises();

    expect(wirePayload()).toMatchObject({ stopReason: "ERROR", errorCode: 429 });
  });

  it("sends the provider's reason without a status for a Responses stream that fails mid-flight", async () => {
    const refusal = new OpenAI.APIError(
      undefined,
      { message: "Rate limit reached for gpt-4.1-nano" },
      undefined,
      new Headers(),
    );
    const create = jest.fn().mockImplementation(async function* () {
      yield { type: "response.output_text.delta", delta: "hi" };
      throw refusal;
    });
    const responses = new ResponsesInterface(
      openAIClient({ responses: { create } }),
      createReveniumConfig(),
      { provider: Provider.OPENAI, isAzure: false },
    );

    const stream = (await responses.create({
      model: "gpt-4o-mini",
      input: "hello",
      stream: true,
    })) as AsyncIterable<unknown>;
    await expect(async () => {
      for await (const _event of stream) {
        void _event;
      }
    }).rejects.toBe(refusal);
    await flushPromises();

    expect(wirePayload()).toMatchObject({
      stopReason: "ERROR",
      isStreamed: true,
      errorReason: expect.stringContaining("Rate limit reached"),
    });
    expect(wirePayload()).not.toHaveProperty("errorCode");
  });

  describe("Responses the provider reports as failed", () => {
    const failedResponse = {
      id: "resp-failed-001",
      model: "gpt-4o-mini",
      status: "failed",
      error: { code: "server_error", message: "The model failed to generate a response" },
    };

    const responsesWith = (client: Record<string, unknown>) =>
      new ResponsesInterface(openAIClient({ responses: client }), createReveniumConfig(), {
        provider: Provider.OPENAI,
        isAzure: false,
      });

    function expectProviderFailure() {
      expect(wirePayload()).toMatchObject({
        stopReason: "ERROR",
        errorReason: "The model failed to generate a response",
      });
      expect(wirePayload()).not.toHaveProperty("errorCode");
    }

    it("sends the provider's reason when a stream ends with a failed response", async () => {
      const create = jest.fn().mockImplementation(async function* () {
        yield { type: "response.output_text.delta", delta: "hi" };
        yield { type: "response.failed", response: failedResponse };
      });

      const stream = (await responsesWith({ create }).create({
        model: "gpt-4o-mini",
        input: "hello",
        stream: true,
      })) as AsyncIterable<unknown>;
      for await (const _event of stream) {
        void _event;
      }
      await flushPromises();

      expectProviderFailure();
      expect(wirePayload()).toMatchObject({ isStreamed: true });
    });

    it("sends the provider's reason when the call returns a failed response", async () => {
      await responsesWith({ create: jest.fn().mockResolvedValue(failedResponse) }).create({
        model: "gpt-4o-mini",
        input: "hello",
      });
      await flushPromises();

      expectProviderFailure();
    });

    it("sends the provider's reason when a failed background response is collected", async () => {
      await responsesWith({ retrieve: jest.fn().mockResolvedValue(failedResponse) }).retrieve(
        failedResponse.id,
      );
      await flushPromises();

      expectProviderFailure();
    });
  });

  it("sends the status of a refused decision", async () => {
    const create = jest.fn().mockRejectedValue(rateLimited());
    const decisions = new DecisionsInterface(
      openAIClient({ decisions: { create } }),
      createReveniumConfig(),
      { provider: Provider.OPENAI, isAzure: false },
    );

    await expect(
      decisions.create({
        model: "gpt-6-luna",
        input: "Buy cheap watches now",
        questions: [{ type: "predicate", name: "is_spam", instructions: "Is this spam?" }],
      }),
    ).rejects.toThrow("Rate limit reached");
    await flushPromises();

    expect(wirePayload()).toMatchObject({ stopReason: "ERROR", errorCode: 429 });
  });

  it("sends no error reason when the user aborts a streamed chat through its controller", async () => {
    const controller = new AbortController();
    const providerStream = new Stream(
      () =>
        (async function* () {
          for (const content of ["hi", " there"]) {
            if (controller.signal.aborted) return;
            yield {
              id: "chatcmpl-abort-001",
              model: "gpt-4.1-nano",
              choices: [{ index: 0, delta: { content }, finish_reason: null }],
            } as unknown as OpenAI.ChatCompletionChunk;
          }
        })(),
      controller,
    );

    const stream = await chatCompletions(
      jest.fn().mockResolvedValue(providerStream),
    ).createStreaming({
      model: "gpt-4.1-nano",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    });
    for await (const _chunk of stream) {
      void _chunk;
      controller.abort();
    }
    await flushPromises();

    expect(wirePayload()).toMatchObject({ stopReason: "CANCELLED", isStreamed: true });
    expect(wirePayload()).not.toHaveProperty("errorReason");
    expect(wirePayload()).not.toHaveProperty("errorCode");
  });

  it("sends no error reason when a bundled SDK's abort rejects the chat before it starts", async () => {
    const { APIUserAbortError } = await import("openai");
    class MinifiedAbortError extends APIUserAbortError {}
    Object.defineProperty(MinifiedAbortError, "name", { value: "t" });
    const abort = new MinifiedAbortError();

    await expect(chat(jest.fn().mockRejectedValue(abort))).rejects.toBe(abort);
    await flushPromises();

    expect(abort.constructor.name).toBe("t");
    expect(wirePayload()).toMatchObject({ stopReason: "ERROR" });
    expect(wirePayload()).not.toHaveProperty("errorReason");
    expect(wirePayload()).not.toHaveProperty("errorCode");
  });

  it("sends a long provider message cut to 255 characters with the credential redacted", async () => {
    const leakedKey = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789";
    const refusal = Object.assign(new Error(`Invalid key ${leakedKey}. ${"x".repeat(400)}`), {
      status: 401,
    });

    await expect(chat(jest.fn().mockRejectedValue(refusal))).rejects.toBe(refusal);
    await flushPromises();

    const { errorReason } = wirePayload();
    expect(errorReason).toMatch(/^Invalid key /);
    expect(errorReason).toHaveLength(255);
    expect(errorReason).not.toContain(leakedKey);
    expect(wirePayload()).toMatchObject({ errorCode: 401 });
  });

  it("leaves out an empty provider message and keeps its status", async () => {
    const refusal = Object.assign(new Error(""), { status: 503 });

    await expect(chat(jest.fn().mockRejectedValue(refusal))).rejects.toBe(refusal);
    await flushPromises();

    expect(wirePayload()).toMatchObject({ stopReason: "ERROR", errorCode: 503 });
    expect(wirePayload()).not.toHaveProperty("errorReason");
  });

  it("meters nothing when a spending limit refuses the call", async () => {
    const { CostLimitExceeded } = await import("../../../src/_core/resilience/error-handler");
    const refusal = new CostLimitExceeded("rule-1", 10, 12, "DAILY");

    await expect(chat(jest.fn().mockRejectedValue(refusal))).rejects.toBe(refusal);
    await flushPromises();

    expect(sendToRevenium).not.toHaveBeenCalled();
  });

  it("sends neither an error code nor an error reason for a successful chat", async () => {
    await chat(
      jest.fn().mockResolvedValue({
        id: "chatcmpl-ok-001",
        model: "gpt-4.1-nano-2025-04-14",
        choices: [
          { index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
      }),
    );
    await flushPromises();

    expect(wirePayload()).toMatchObject({ stopReason: "END", inputTokenCount: 15 });
    expect(wirePayload()).not.toHaveProperty("errorCode");
    expect(wirePayload()).not.toHaveProperty("errorReason");
  });
});
