import type {
  CallableTool,
  EmbedContentParameters,
  GenerateContentParameters,
  GoogleGenAI as GoogleGenAIClient,
  Part,
} from "@google/genai";
import type { EnforcementRule } from "../../../src/_core/enforcement/cache";
import type { Logger } from "../../../src/_core/types/index";
import {
  createGeminiReply,
  createJsonResponse,
  createReveniumConfig,
  createSseResponse,
  drain,
  installRoutingFetch,
  REVENIUM_BASE_URL,
  settle,
  stubGoogleAuth,
  waitForMetering,
  type MeteringBody,
} from "../../helpers/fixtures";

stubGoogleAuth();

const MODEL = "gemini-3.5-flash-lite";
const EMBEDDING_MODEL = "gemini-embedding-001";
const GOOGLE_API_HOST = "googleapis.com";
const SECOND_COPY_API_KEY = "hak_second_copy_key";
const ATTRIBUTION_FIELDS = [
  "subscriber",
  "organizationName",
  "productName",
  "taskType",
  "agent",
  "traceId",
] as const;
const EMBEDDING_REPLY = { embeddings: [{ values: [0.1] }], usageMetadata: {} };

function geminiReply(promptTokenCount: number, candidatesTokenCount: number, parts?: Part[]) {
  return createGeminiReply(
    {
      promptTokenCount,
      candidatesTokenCount,
      totalTokenCount: promptTokenCount + candidatesTokenCount,
    },
    parts,
  );
}

function streamedParts(parts: Part[]) {
  return { candidates: [{ content: { role: "model", parts } }] };
}

const ANSWER_IN_PIECES = [
  streamedParts([{ text: "The answer" }]),
  streamedParts([{ text: " is" }]),
  geminiReply(12, 3, [{ text: " 42." }]),
];

const originalFetch = global.fetch;
const googleRequests: { url: string; body: Record<string, unknown> }[] = [];
let GoogleGenAI: typeof GoogleGenAIClient;

function routeGoogle(reply: (url: string) => Response) {
  return (url: string, init?: RequestInit): Response => {
    if (!url.includes(GOOGLE_API_HOST)) return new Response(null, { status: 404 });
    googleRequests.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
    return reply(url);
  };
}

function importMiddleware() {
  return import("../../../src/google/genai/index");
}

async function createClient(): Promise<GoogleGenAIClient> {
  await importMiddleware();
  return new GoogleGenAI({ apiKey: "google-api-key" });
}

async function collectMetering(bodies: MeteringBody[], expectedCount = 1): Promise<MeteringBody[]> {
  await waitForMetering(bodies, expectedCount);
  await settle();
  return bodies;
}

function subscriberByModel(bodies: MeteringBody[]): Record<string, unknown> {
  return Object.fromEntries(bodies.map((body) => [body.model, body.subscriber]));
}

function attributionOf(body: MeteringBody | undefined): Partial<MeteringBody> {
  return Object.fromEntries(ATTRIBUTION_FIELDS.map((field) => [field, body?.[field]]));
}

async function breachBlockRule(filters: EnforcementRule["filters"]) {
  const manager = await import("../../../src/_core/config/manager");
  const { setRules, emptyEnforcementSnapshot } =
    await import("../../../src/_core/enforcement/cache");
  const { ruleScopeOf } = await import("../../../src/_core/enforcement/engine");
  const breachedBlockRule: EnforcementRule = {
    ruleId: 7,
    threshold: 10,
    currentValue: 42.5,
    periodType: "DAILY",
    action: "BLOCK",
    breached: true,
    shadowMode: false,
    filters,
  };
  setRules(ruleScopeOf(manager.getConfig())!.key, {
    ...emptyEnforcementSnapshot(),
    rules: [breachedBlockRule],
  });
}

function meteringApiKeys(): string[] {
  return (global.fetch as jest.Mock).mock.calls
    .filter(([url]) => String(url).startsWith(REVENIUM_BASE_URL))
    .map(([, init]) => init.headers["x-api-key"]);
}

beforeEach(async () => {
  jest.resetModules();
  googleRequests.length = 0;
  ({ GoogleGenAI } = await import("@google/genai"));
  const manager = await import("../../../src/_core/config/manager");
  manager.setConfig(createReveniumConfig({ capturePrompts: true }));
});

afterEach(() => {
  global.fetch = originalFetch;
  delete process.env.GOOGLE_API_KEY;
  delete process.env.GOOGLE_GENAI_USE_VERTEXAI;
  jest.restoreAllMocks();
});

describe("Google GenAI customer client metering", () => {
  it("meters a generateContent call with an image part and a system instruction on the customer's client", async () => {
    const bodies = installRoutingFetch(routeGoogle(() => createJsonResponse(geminiReply(270, 4))));
    const ai = await createClient();

    await ai.models.generateContent({
      model: MODEL,
      contents: [
        {
          role: "user",
          parts: [
            { text: "What shape is this?" },
            { inlineData: { mimeType: "image/png", data: "aGk=" } },
          ],
        },
      ],
      config: { systemInstruction: "Answer in five words." },
      usageMetadata: { subscriber: { id: "sub-image" } },
    });

    const [body] = await collectMetering(bodies);
    expect(bodies).toHaveLength(1);
    expect(body).toMatchObject({
      inputTokenCount: 270,
      outputTokenCount: 4,
      model: MODEL,
      modelSource: "GOOGLE",
      systemPrompt: "Answer in five words.",
      inputMessages: "What shape is this?\n[IMAGE]",
      subscriber: { id: "sub-image" },
    });
    expect(googleRequests[0].body).not.toHaveProperty("usageMetadata");
  });

  it.each([
    { route: "not streamed", isStreaming: false },
    { route: "streamed", isStreaming: true },
  ])("meters each automatic function calling round, $route", async ({ isStreaming }) => {
    const call: Part = { functionCall: { name: "getWeather", args: { city: "Lisbon" } } };
    const askingRound = isStreaming
      ? [streamedParts([call]), geminiReply(10, 2, [{ text: "" }])]
      : [geminiReply(10, 2, [call])];
    const rounds = [askingRound, [geminiReply(25, 6)]];
    const bodies = installRoutingFetch(
      routeGoogle(() => {
        const chunks = rounds[googleRequests.length - 1];
        return isStreaming ? createSseResponse(chunks) : createJsonResponse(chunks[0]);
      }),
    );
    const weatherTool: CallableTool = {
      tool: async () => ({ functionDeclarations: [{ name: "getWeather" }] }),
      callTool: async () => [{ functionResponse: { name: "getWeather", response: { temp: 21 } } }],
    };
    const ai = await createClient();

    const request = {
      model: MODEL,
      contents: "Weather in Lisbon?",
      config: { tools: [weatherTool] },
    };

    if (isStreaming) await drain(await ai.models.generateContentStream(request));
    else await ai.models.generateContent(request);

    await collectMetering(bodies, 2);
    expect(googleRequests).toHaveLength(2);
    const recordedRounds = bodies.map((body) => [
      body.inputTokenCount,
      body.outputTokenCount,
      body.stopReason,
    ]);
    expect(recordedRounds.sort()).toEqual([
      [10, 2, "END_SEQUENCE"],
      [25, 6, "END"],
    ]);
  });

  it("keeps usageMetadata on a call with tools and generation settings", async () => {
    const bodies = installRoutingFetch(routeGoogle(() => createJsonResponse(geminiReply(40, 8))));
    const ai = await createClient();

    await ai.models.generateContent({
      model: MODEL,
      contents: "Look up order 42",
      config: {
        tools: [{ functionDeclarations: [{ name: "lookupOrder" }] }],
        temperature: 0.2,
      },
      usageMetadata: { subscriber: { id: "sub-tools" } },
    });

    const [body] = await collectMetering(bodies);
    expect(body).toMatchObject({
      model: MODEL,
      inputTokenCount: 40,
      outputTokenCount: 8,
      subscriber: { id: "sub-tools" },
      temperature: 0.2,
    });
    expect(googleRequests[0].body).not.toHaveProperty("usageMetadata");
  });

  it("sends a zero temperature and no model host for a Gemini API call", async () => {
    const bodies = installRoutingFetch(routeGoogle(() => createJsonResponse(geminiReply(4, 1))));
    const ai = await createClient();

    await ai.models.generateContent({
      model: MODEL,
      contents: "Hello",
      config: { temperature: 0 },
    });

    const [body] = await collectMetering(bodies);
    expect(body).toMatchObject({ modelSource: "GOOGLE", temperature: 0 });
    expect(body).not.toHaveProperty("modelHost");
  });

  it("meters a stream and an embedding on the customer's client", async () => {
    const bodies = installRoutingFetch(
      routeGoogle((url) => {
        if (url.includes(":streamGenerateContent")) {
          return createSseResponse([
            { candidates: [{ content: { role: "model", parts: [{ text: "A " }] } }] },
            geminiReply(12, 3),
          ]);
        }
        if (url.includes(":countTokens")) return createJsonResponse({ totalTokens: 5 });
        return createJsonResponse({ embeddings: [{ values: [0.1, 0.2] }] });
      }),
    );
    const ai = await createClient();

    await drain(
      await ai.models.generateContentStream({
        model: MODEL,
        contents: "Hello",
        usageMetadata: { subscriber: { id: "sub-stream" } },
      }),
    );
    await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: "Hello",
      usageMetadata: { subscriber: { id: "sub-embed" } },
    });

    await collectMetering(bodies, 2);
    expect(bodies).toHaveLength(2);
    expect(bodies.find((body) => body.operationType === "CHAT")).toMatchObject({
      isStreamed: true,
      inputTokenCount: 12,
      outputTokenCount: 3,
      subscriber: { id: "sub-stream" },
    });
    expect(bodies.find((body) => body.operationType === "EMBED")).toMatchObject({
      model: EMBEDDING_MODEL,
      inputTokenCount: 5,
      subscriber: { id: "sub-embed" },
    });
    expect(googleRequests.map(({ body }) => body)).not.toContainEqual(
      expect.objectContaining({ usageMetadata: expect.anything() }),
    );
  });

  it.each(["gemini-embedding-001", "gemini-embedding-2", "text-embedding-005"])(
    "meters an embedding with %s on a Vertex client with the caller's usageMetadata",
    async (embeddingModel) => {
      const bodies = installRoutingFetch(
        routeGoogle((url) => {
          if (url.includes(":predict")) {
            return createJsonResponse({
              predictions: [{ embeddings: { values: [0.1], statistics: { token_count: 6 } } }],
            });
          }
          if (url.includes(":countTokens")) return createJsonResponse({ totalTokens: 6 });
          return createJsonResponse({
            embedding: { values: [0.1] },
            usageMetadata: { promptTokenCount: 6 },
          });
        }),
      );
      await importMiddleware();
      const ai = new GoogleGenAI({
        vertexai: true,
        project: "test-project",
        location: "us-central1",
      });

      await ai.models.embedContent({
        model: embeddingModel,
        contents: "Hello",
        usageMetadata: { subscriber: { id: "sub-vertex-embed" } },
      });

      const [body] = await collectMetering(bodies);
      expect(bodies).toHaveLength(1);
      expect(body).toMatchObject({
        model: embeddingModel,
        modelSource: "GOOGLE_VERTEX_AI",
        operationType: "EMBED",
        inputTokenCount: 6,
        subscriber: { id: "sub-vertex-embed" },
      });
      expect(googleRequests.map(({ body }) => body)).not.toContainEqual(
        expect.objectContaining({ usageMetadata: expect.anything() }),
      );
    },
  );

  it("records the same attribution on an embedding as on a chat with the same usageMetadata", async () => {
    const usageMetadata = {
      subscriber: {
        id: "sub-attributed",
        email: "ana@example.com",
        credential: { name: "ana-key", value: "secret" },
      },
      organizationName: "Acme",
      productName: "Search",
      taskType: "lookup",
      agent: "search-agent",
      traceId: "trace-42",
    };
    const bodies = installRoutingFetch(
      routeGoogle((url) =>
        url.includes(":generateContent")
          ? createJsonResponse(geminiReply(9, 1))
          : createJsonResponse(EMBEDDING_REPLY),
      ),
    );
    const ai = await createClient();

    await ai.models.generateContent({ model: MODEL, contents: "Hello", usageMetadata });
    await ai.models.embedContent({ model: EMBEDDING_MODEL, contents: "Hello", usageMetadata });

    await collectMetering(bodies, 2);
    const chatBody = bodies.find((body) => body.operationType === "CHAT");
    const embedBody = bodies.find((body) => body.operationType === "EMBED");
    expect(chatBody).toMatchObject({ subscriber: { id: "sub-attributed" } });
    expect(Object.values(attributionOf(chatBody))).not.toContain(undefined);
    expect(attributionOf(embedBody)).toEqual(attributionOf(chatBody));
  });

  it("meters a Vertex client as GOOGLE_VERTEX_AI", async () => {
    const bodies = installRoutingFetch(routeGoogle(() => createJsonResponse(geminiReply(7, 2))));
    await importMiddleware();
    const ai = new GoogleGenAI({
      vertexai: true,
      project: "test-project",
      location: "us-central1",
    });

    await ai.models.generateContent({
      model: MODEL,
      contents: "Hello",
      config: { temperature: 0.6 },
    });

    const [body] = await collectMetering(bodies);
    expect(googleRequests[0].url).toContain("us-central1-aiplatform.googleapis.com");
    expect(body).toMatchObject({
      modelSource: "GOOGLE_VERTEX_AI",
      inputTokenCount: 7,
      modelHost: "vertex",
      temperature: 0.6,
    });
  });

  it("meters a chat created with usageMetadata once per message", async () => {
    const bodies = installRoutingFetch(routeGoogle(() => createJsonResponse(geminiReply(9, 1))));
    const ai = await createClient();
    const chat = ai.chats.create({
      model: MODEL,
      usageMetadata: { subscriber: { id: "sub-chat" } },
    });

    await chat.sendMessage({ message: "Hi" });
    await chat.sendMessage({ message: "And again" });

    await collectMetering(bodies, 2);
    expect(bodies).toHaveLength(2);
    expect(bodies.map((body) => body.subscriber)).toEqual([{ id: "sub-chat" }, { id: "sub-chat" }]);
    expect(googleRequests.map(({ body }) => body)).not.toContainEqual(
      expect.objectContaining({ usageMetadata: expect.anything() }),
    );
  });

  it("meters a streamed chat message with the chat's usageMetadata", async () => {
    const bodies = installRoutingFetch(routeGoogle(() => createSseResponse([geminiReply(9, 1)])));
    const ai = await createClient();
    const chat = ai.chats.create({
      model: MODEL,
      usageMetadata: { subscriber: { id: "sub-chat-stream" } },
    });

    await drain(await chat.sendMessageStream({ message: "Hi" }));

    const [body] = await collectMetering(bodies);
    expect(body).toMatchObject({
      isStreamed: true,
      inputTokenCount: 9,
      subscriber: { id: "sub-chat-stream" },
    });
    expect(googleRequests[0].body).not.toHaveProperty("usageMetadata");
  });

  it.each([
    ["Gemini API", { apiKey: "google-api-key" }],
    ["Vertex AI", { vertexai: true, project: "test-project", location: "us-central1" }],
  ])("captures the whole answer of a %s stream, in order", async (_api, clientOptions) => {
    const bodies = installRoutingFetch(
      routeGoogle(() =>
        createSseResponse([
          streamedParts([{ text: "Let me think", thought: true }]),
          streamedParts([{ text: "The answer" }]),
          streamedParts([{ text: " is" }, { text: " " }]),
          { candidates: [{ index: 1, content: { role: "model", parts: [{ text: "Another" }] } }] },
          streamedParts([{ functionCall: { name: "lookup", args: {} } }]),
          geminiReply(12, 3, [{ text: "42." }]),
          { usageMetadata: { totalTokenCount: 15 } },
        ]),
      ),
    );
    await importMiddleware();
    const ai = new GoogleGenAI(clientOptions);

    await drain(await ai.models.generateContentStream({ model: MODEL, contents: "Hello" }));

    const [body] = await collectMetering(bodies);
    expect(body).toMatchObject({
      outputResponse: "The answer is 42.",
      promptsTruncated: false,
      inputTokenCount: 12,
      outputTokenCount: 3,
      totalTokenCount: 15,
    });
  });

  it("stops a captured streamed answer at the prompt size limit and reports it as truncated", async () => {
    const manager = await import("../../../src/_core/config/manager");
    manager.setConfig(createReveniumConfig({ capturePrompts: true, maxPromptSize: 12 }));
    const bodies = installRoutingFetch(routeGoogle(() => createSseResponse(ANSWER_IN_PIECES)));
    const ai = await createClient();

    await drain(await ai.models.generateContentStream({ model: MODEL, contents: "Hello" }));

    const [body] = await collectMetering(bodies);
    expect(body).toMatchObject({ outputResponse: "The answer i", promptsTruncated: true });
  });

  it("redacts a credential split across pieces at the prompt size limit", async () => {
    const manager = await import("../../../src/_core/config/manager");
    manager.setConfig(createReveniumConfig({ capturePrompts: true, maxPromptSize: 20 }));
    const bodies = installRoutingFetch(
      routeGoogle(() =>
        createSseResponse([
          streamedParts([{ text: "Key: sk-proj-BBBB" }]),
          geminiReply(12, 3, [{ text: "B".repeat(44) }]),
        ]),
      ),
    );
    const ai = await createClient();

    await drain(await ai.models.generateContentStream({ model: MODEL, contents: "Hello" }));

    const [body] = await collectMetering(bodies);
    expect(body).toMatchObject({ outputResponse: "Key: sk-proj-***REDA", promptsTruncated: true });
  });

  it("captures the part of a streamed answer the customer read before stopping", async () => {
    const bodies = installRoutingFetch(routeGoogle(() => createSseResponse(ANSWER_IN_PIECES)));
    const ai = await createClient();

    for await (const chunk of await ai.models.generateContentStream({
      model: MODEL,
      contents: "Hello",
    })) {
      if (chunk.text === " is") break;
    }

    const [body] = await collectMetering(bodies);
    expect(body).toMatchObject({ outputResponse: "The answer is" });
  });

  it("captures the pieces received before a stream breaks and rethrows the failure", async () => {
    const receivedPieces = await createSseResponse(ANSWER_IN_PIECES.slice(0, 2)).text();
    const bodies = installRoutingFetch(
      routeGoogle(
        () =>
          new Response(`${receivedPieces}data: {"candidates"`, {
            headers: { "content-type": "text/event-stream" },
          }),
      ),
    );
    const ai = await createClient();

    await expect(
      ai.models.generateContentStream({ model: MODEL, contents: "Hello" }).then(drain),
    ).rejects.toThrow();

    const [body] = await collectMetering(bodies);
    expect(bodies).toHaveLength(1);
    expect(body).toMatchObject({ outputResponse: "The answer is", stopReason: "ERROR" });
  });

  it.each([
    { capturePrompts: true, recordedAnswer: "The answer is 42." },
    { capturePrompts: false, recordedAnswer: undefined },
  ])(
    "forwards every piece of a stream unchanged with capturePrompts $capturePrompts",
    async ({ capturePrompts, recordedAnswer }) => {
      const bodies = installRoutingFetch(routeGoogle(() => createSseResponse(ANSWER_IN_PIECES)));
      const ai = await createClient();
      const received: unknown[] = [];

      for await (const chunk of await ai.models.generateContentStream({
        model: MODEL,
        contents: "Hello",
        usageMetadata: { capturePrompts },
      })) {
        received.push(chunk.candidates);
      }

      const [body] = await collectMetering(bodies);
      expect(received).toEqual(ANSWER_IN_PIECES.map(({ candidates }) => candidates));
      expect(body).toMatchObject({ inputTokenCount: 12, outputTokenCount: 3, totalTokenCount: 15 });
      expect(body.outputResponse).toBe(recordedAnswer);
    },
  );

  it("sends one record when a second copy of the middleware loads against the same SDK", async () => {
    const bodies = installRoutingFetch(routeGoogle(() => createJsonResponse(geminiReply(5, 1))));
    const sdk = await import("@google/genai");
    const ai = await createClient();
    await jest.isolateModulesAsync(async () => {
      jest.doMock("@google/genai", () => sdk);
      const secondCopy = await import("../../../src/google/models-patch");
      secondCopy.patchGoogleGenAI();
    });
    jest.dontMock("@google/genai");

    await ai.models.generateContent({
      model: MODEL,
      contents: "Hello",
      usageMetadata: { subscriber: { id: "sub-once" } },
    });

    const [body] = await collectMetering(bodies);
    await settle();
    expect(bodies).toHaveLength(1);
    expect(body).toMatchObject({ subscriber: { id: "sub-once" } });
  });

  it("meters a client created before the middleware was imported", async () => {
    const bodies = installRoutingFetch(routeGoogle(() => createJsonResponse(geminiReply(5, 1))));
    const ai = new GoogleGenAI({ apiKey: "google-api-key" });
    await importMiddleware();

    await ai.models.generateContent({ model: MODEL, contents: "Hello" });

    const [body] = await collectMetering(bodies);
    expect(body).toMatchObject({ model: MODEL, inputTokenCount: 5 });
  });

  it("meters an embedding on a client created before the middleware was imported, and carries usageMetadata on one created after", async () => {
    const bodies = installRoutingFetch(
      routeGoogle((url) =>
        url.includes(":countTokens")
          ? createJsonResponse({ totalTokens: 5 })
          : createJsonResponse({ embeddings: [{ values: [0.1, 0.2] }] }),
      ),
    );
    const earlyClient = new GoogleGenAI({ apiKey: "google-api-key" });
    const lateClient = await createClient();

    await earlyClient.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: "Hello",
      usageMetadata: { subscriber: { id: "sub-early-client" } },
    });
    await lateClient.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: "Hello",
      usageMetadata: { subscriber: { id: "sub-late-client" } },
    });

    await collectMetering(bodies, 2);
    expect(bodies).toHaveLength(2);
    const embeddingRecord = expect.objectContaining({
      operationType: "EMBED",
      model: EMBEDDING_MODEL,
      inputTokenCount: 5,
    });
    expect(bodies).toEqual([embeddingRecord, embeddingRecord]);
    expect(bodies).toContainEqual(
      expect.objectContaining({ subscriber: { id: "sub-late-client" } }),
    );
    expect(googleRequests.map(({ body }) => body)).not.toContainEqual(
      expect.objectContaining({ usageMetadata: expect.anything() }),
    );
  });

  it("keeps each overlapping embedding's usageMetadata on its own record", async () => {
    const bodies = installRoutingFetch(routeGoogle(() => createJsonResponse(EMBEDDING_REPLY)));
    const ai = await createClient();

    await Promise.all([
      ai.models.embedContent({
        model: "gemini-embedding-001",
        contents: "Hello",
        usageMetadata: { subscriber: { id: "sub-first" } },
      }),
      ai.models.embedContent({
        model: "text-embedding-004",
        contents: "Hello",
        usageMetadata: { subscriber: { id: "sub-second" } },
      }),
      ai.models.embedContent({ model: "embedding-001", contents: "Hello" }),
    ]);

    await collectMetering(bodies, 3);
    expect(subscriberByModel(bodies)).toEqual({
      "gemini-embedding-001": { id: "sub-first" },
      "text-embedding-004": { id: "sub-second" },
      "embedding-001": undefined,
    });
  });

  it("does not attribute an embedding started inside another caller's embedding request to that caller", async () => {
    let nestedEmbedding: Promise<unknown> | undefined;
    const bodies = installRoutingFetch(
      routeGoogle(() => {
        nestedEmbedding ??= earlyClient.models.embedContent({
          model: "text-embedding-004",
          contents: "Nested",
        });
        return createJsonResponse(EMBEDDING_REPLY);
      }),
    );
    const earlyClient = new GoogleGenAI({ apiKey: "google-api-key" });
    const ai = await createClient();

    await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: "Hello",
      usageMetadata: { subscriber: { id: "sub-outer" } },
    });
    await nestedEmbedding;

    await collectMetering(bodies, 2);
    expect(subscriberByModel(bodies)).toEqual({
      [EMBEDDING_MODEL]: { id: "sub-outer" },
      "text-embedding-004": undefined,
    });
  });

  it("keeps a prototype embedContent callable and attributed when the SDK does not assign it per client", async () => {
    const { Models } = await import("@google/genai");
    const modelsPrototype = Models.prototype as unknown as Record<string, unknown>;
    modelsPrototype.embedContentInternal = async () => EMBEDDING_REPLY;
    modelsPrototype.embedContent = function (
      this: { embedContentInternal(params: EmbedContentParameters): Promise<unknown> },
      params: EmbedContentParameters,
    ) {
      return this.embedContentInternal({ model: params.model, contents: params.contents });
    };
    const bodies = installRoutingFetch(routeGoogle(() => createJsonResponse(EMBEDDING_REPLY)));
    const ai = await createClient();
    Reflect.deleteProperty(ai.models, "embedContent");

    await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: "Hello",
      usageMetadata: { subscriber: { id: "sub-prototype" } },
    });

    const [body] = await collectMetering(bodies);
    expect(body).toMatchObject({ operationType: "EMBED", subscriber: { id: "sub-prototype" } });
  });

  it.each([
    ["CONTINUATION", "TOKEN_LIMIT"],
    ["MALFORMED_RESPONSE", "ERROR"],
  ])(
    "records a reply Google finished with %s as %s, streamed or not, without an unknown finish reason warning",
    async (finishReason, stopReason) => {
      const reply = geminiReply(20, 8);
      const finishedReply = { ...reply, candidates: [{ ...reply.candidates[0], finishReason }] };
      const bodies = installRoutingFetch(
        routeGoogle((url) =>
          url.includes(":streamGenerateContent")
            ? createSseResponse([finishedReply])
            : createJsonResponse(finishedReply),
        ),
      );
      const ai = await createClient();
      const warnings: string[] = [];
      const manager = await import("../../../src/_core/config/manager");
      manager.setLogger({
        debug: () => undefined,
        info: () => undefined,
        warn: (message: string) => {
          warnings.push(message);
        },
        error: () => undefined,
      });

      await ai.models.generateContent({ model: MODEL, contents: "Hello" });
      await drain(await ai.models.generateContentStream({ model: MODEL, contents: "Hello" }));

      await collectMetering(bodies, 2);
      expect(bodies).toHaveLength(2);
      expect(bodies).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ isStreamed: false, stopReason, outputTokenCount: 8 }),
          expect.objectContaining({ isStreamed: true, stopReason, outputTokenCount: 8 }),
        ]),
      );
      expect(warnings).not.toContain("Unknown Google finish reason, mapping to default");
    },
  );

  it.each([
    ["the SDK resumes it automatically", true, undefined, "END"],
    ["automatic continuation is turned off", true, false, "TOKEN_LIMIT"],
    ["the SDK cannot resume it automatically", false, undefined, "TOKEN_LIMIT"],
  ])(
    "records a non-streamed CONTINUATION reply carrying a continuation token when %s",
    async (_scenario, sdkResumesReplies, automaticContinuation, stopReason) => {
      const { Models } = await import("@google/genai");
      const reply = geminiReply(20, 8);
      const continuedReply = {
        ...reply,
        candidates: [
          { ...reply.candidates[0], finishReason: "CONTINUATION", continuationToken: "next-hop" },
        ],
      };
      const modelsPrototype = Models.prototype as unknown as Record<string, unknown>;
      modelsPrototype.generateContentInternal = async () => continuedReply;
      if (sdkResumesReplies) {
        modelsPrototype.generateContentWithContinuation = async () => continuedReply;
      } else {
        Reflect.deleteProperty(modelsPrototype, "generateContentWithContinuation");
      }
      const bodies = installRoutingFetch(routeGoogle(() => createJsonResponse(reply)));
      const ai = await createClient();
      const models = ai.models as unknown as {
        generateContentInternal(params: GenerateContentParameters): Promise<unknown>;
      };
      const config: Record<string, unknown> = { automaticContinuation };

      await models.generateContentInternal({ model: MODEL, contents: "Hello", config });

      await collectMetering(bodies);
      expect(bodies).toEqual([
        expect.objectContaining({ isStreamed: false, stopReason, outputTokenCount: 8 }),
      ]);
    },
  );

  it("records a Google failure on the customer's client as one error with zero tokens and rethrows it", async () => {
    const bodies = installRoutingFetch(
      routeGoogle(() =>
        createJsonResponse(
          { error: { code: 400, message: "Invalid image", status: "INVALID_ARGUMENT" } },
          400,
        ),
      ),
    );
    const ai = await createClient();

    await expect(ai.models.generateContent({ model: MODEL, contents: "Hello" })).rejects.toThrow(
      /Invalid image/,
    );

    const [body] = await collectMetering(bodies);
    expect(bodies).toHaveLength(1);
    expect(body).toMatchObject({ stopReason: "ERROR", inputTokenCount: 0, outputTokenCount: 0 });
  });

  it("refuses a call on the customer's client under a breached BLOCK cost control before Google is called", async () => {
    const manager = await import("../../../src/_core/config/manager");
    manager.setConfig(createReveniumConfig({ capturePrompts: true, reveniumTeamId: "team-1" }));
    const bodies = installRoutingFetch(routeGoogle(() => createJsonResponse(geminiReply(5, 1))));
    const ai = await createClient();
    const { CostLimitExceeded } = await import("../../../src/_core/resilience/error-handler");
    await breachBlockRule([]);

    await expect(
      ai.models.generateContent({ model: MODEL, contents: "Hello" }),
    ).rejects.toBeInstanceOf(CostLimitExceeded);

    await settle();
    expect(googleRequests).toHaveLength(0);
    expect(bodies).toHaveLength(0);
  });

  it("refuses an embedding and a chat for a subscriber under a breached BLOCK cost control", async () => {
    const manager = await import("../../../src/_core/config/manager");
    manager.setConfig(createReveniumConfig({ capturePrompts: true, reveniumTeamId: "team-1" }));
    installRoutingFetch(routeGoogle(() => createJsonResponse(EMBEDDING_REPLY)));
    const ai = await createClient();
    const { CostLimitExceeded } = await import("../../../src/_core/resilience/error-handler");
    await breachBlockRule([
      { dimension: "SUBSCRIBER", operator: "IS", value: "sub-blocked", values: [] },
    ]);
    const blocked = { usageMetadata: { subscriber: { id: "sub-blocked" } } };

    await expect(
      ai.models.embedContent({ model: EMBEDDING_MODEL, contents: "Hello", ...blocked }),
    ).rejects.toBeInstanceOf(CostLimitExceeded);
    await expect(
      ai.models.generateContent({ model: MODEL, contents: "Hello", ...blocked }),
    ).rejects.toBeInstanceOf(CostLimitExceeded);
    await ai.models.embedContent({
      model: EMBEDDING_MODEL,
      contents: "Hello",
      usageMetadata: { subscriber: { id: "sub-allowed" } },
    });

    await settle();
    expect(googleRequests.filter(({ url }) => !url.includes(":countTokens"))).toHaveLength(1);
  });

  it("warns about a missing surface and keeps metering the rest", async () => {
    const warnings: { message: string; meta: unknown }[] = [];
    const manager = await import("../../../src/_core/config/manager");
    manager.setLogger({
      debug: () => undefined,
      info: () => undefined,
      warn: (message: string, meta?: unknown) => warnings.push({ message, meta }),
      error: () => undefined,
    } as Logger);
    const { Models } = await import("@google/genai");
    Reflect.deleteProperty(Models.prototype, "generateContentStreamInternal");
    const bodies = installRoutingFetch(routeGoogle(() => createJsonResponse(geminiReply(5, 1))));
    const ai = await createClient();
    const { isGoogleGenAIPatched } = await importMiddleware();

    await ai.models.generateContent({ model: MODEL, contents: "Hello" });

    await collectMetering(bodies);
    expect(bodies).toHaveLength(1);
    expect(warnings).toEqual([
      expect.objectContaining({ meta: { surface: "generateContentStreamInternal" } }),
    ]);
    expect(isGoogleGenAIPatched(ai)).toBe(false);
  });

  it("reports a client from another @google/genai copy as not metered", async () => {
    const ai = await createClient();
    const { isGoogleGenAIPatched } = await importMiddleware();
    let foreignClient!: GoogleGenAIClient;
    await jest.isolateModulesAsync(async () => {
      const foreignSdk = await import("@google/genai");
      foreignClient = new foreignSdk.GoogleGenAI({ apiKey: "google-api-key" });
    });

    expect(isGoogleGenAIPatched(ai)).toBe(true);
    expect(isGoogleGenAIPatched(foreignClient)).toBe(false);
  });

  it("meters a second middleware copy's controller with that copy's configuration", async () => {
    process.env.GOOGLE_API_KEY = "google-api-key";
    const bodies = installRoutingFetch(routeGoogle(() => createJsonResponse(geminiReply(9, 1))));
    const sdk = await import("@google/genai");
    await importMiddleware();
    let secondCopy!: Awaited<ReturnType<typeof importMiddleware>>;
    await jest.isolateModulesAsync(async () => {
      jest.doMock("@google/genai", () => sdk);
      secondCopy = await importMiddleware();
      secondCopy.configure(createReveniumConfig({ reveniumApiKey: SECOND_COPY_API_KEY }));
    });
    jest.dontMock("@google/genai");

    await new secondCopy.GoogleGenAIController().createChat(["Hi"], MODEL);

    await collectMetering(bodies);
    expect(meteringApiKeys()).toEqual([SECOND_COPY_API_KEY]);
  });

  it("the GoogleGenAIController chat sends one record per message with the conversation sent on that turn", async () => {
    process.env.GOOGLE_API_KEY = "google-api-key";
    const bodies = installRoutingFetch(routeGoogle(() => createJsonResponse(geminiReply(9, 1))));
    const { GoogleGenAIController } = await importMiddleware();

    await new GoogleGenAIController().createChat(["Hi", "And again"], MODEL);

    await collectMetering(bodies, 2);
    expect(bodies).toHaveLength(2);
    expect(bodies.map((body) => body.inputMessages).sort()).toEqual([
      "Hi",
      "Hi\n\nhi\n\nAnd again",
    ]);
  });

  it("the GoogleGenAIController records GOOGLE_VERTEX_AI when GOOGLE_GENAI_USE_VERTEXAI is set", async () => {
    process.env.GOOGLE_API_KEY = "google-api-key";
    process.env.GOOGLE_GENAI_USE_VERTEXAI = "true";
    const bodies = installRoutingFetch(routeGoogle(() => createJsonResponse(geminiReply(9, 1))));
    const { GoogleGenAIController } = await importMiddleware();

    await new GoogleGenAIController().createChat(["Hi"], MODEL);

    const [body] = await collectMetering(bodies);
    expect(googleRequests[0].url).toContain("aiplatform.googleapis.com");
    expect(body).toMatchObject({ modelSource: "GOOGLE_VERTEX_AI", inputTokenCount: 9 });
  });
});

const CITY_USAGE = { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 };
const SPOKEN_PART = { text: "Checking." };
const CALL_PART = { functionCall: { name: "getWeather", args: { city: "Oslo" } } };
const PER_CALL_FIELDS = [
  "transactionId",
  "requestTime",
  "responseTime",
  "completionStartTime",
  "requestDuration",
  "timeToFirstToken",
] as const;

const APIS = [
  {
    api: "Google AI",
    importEntry: () => import("../../../src/google/genai/index"),
    options: { apiKey: "google-api-key" },
  },
  {
    api: "Vertex AI",
    importEntry: () => import("../../../src/google/vertex/index"),
    options: { vertexai: true, project: "test-project", location: "us-central1" },
  },
];

function answer(parts?: unknown[], finishReason?: string, usageMetadata?: object) {
  return {
    candidates: [{ ...(parts && { content: { role: "model", parts } }), finishReason }],
    usageMetadata,
  };
}

function stopped(parts?: unknown[]) {
  return answer(parts, "STOP", CITY_USAGE);
}

const ROUTES = [
  { route: "not streamed", isStreaming: false, replies: (parts: unknown[]) => [stopped(parts)] },
  {
    route: "streamed beside STOP",
    isStreaming: true,
    replies: (parts: unknown[]) => [stopped(parts)],
  },
  {
    route: "streamed one chunk before STOP",
    isStreaming: true,
    replies: (parts: unknown[]) => [answer(parts), stopped([{ text: "" }])],
  },
];

function perCallFields(body: MeteringBody): Partial<MeteringBody> {
  return Object.fromEntries(
    PER_CALL_FIELDS.filter((field) => field in body).map((field) => [field, body[field]]),
  );
}

const WHOLE_RECORD_ROWS = APIS.flatMap((api) =>
  ROUTES.flatMap((route) =>
    [true, false].map((capturePrompts) => ({ ...api, ...route, capturePrompts })),
  ),
);

const STREAMED_ARGUMENTS = [
  answer([{ functionCall: { name: "getWeather", willContinue: true } }]),
  answer([{ functionCall: { partialArgs: [{ jsonPath: "$.city", stringValue: "Oslo" }] } }]),
  answer([{ functionCall: {} }]),
  stopped([{ text: "" }]),
];

const STOP_REASON_ROWS: {
  scenario: string;
  stopReason: string;
  chunks: unknown[];
  isStreaming?: boolean;
  stopsEarly?: boolean;
  breaks?: boolean;
}[] = [
  {
    scenario: "function call cut off at the token limit",
    stopReason: "TOKEN_LIMIT",
    chunks: [answer([CALL_PART], "MAX_TOKENS", CITY_USAGE)],
  },
  {
    scenario: "function call stopped for safety",
    stopReason: "ERROR",
    chunks: [answer([CALL_PART], "SAFETY", CITY_USAGE)],
  },
  {
    scenario: "function call with another finish reason",
    stopReason: "END",
    chunks: [answer([CALL_PART], "OTHER", CITY_USAGE)],
  },
  {
    scenario: "code execution answer",
    stopReason: "END",
    chunks: [stopped([{ executableCode: { language: "PYTHON", code: "1" } }, SPOKEN_PART])],
  },
  {
    scenario: "tool call that Google runs itself",
    stopReason: "END",
    chunks: [stopped([{ toolCall: { toolType: "GOOGLE_SEARCH_WEB" } }, SPOKEN_PART])],
  },
  {
    scenario: "function call only in a second candidate",
    stopReason: "END",
    chunks: [
      {
        candidates: [
          { index: 0, content: { role: "model", parts: [SPOKEN_PART] }, finishReason: "STOP" },
          { index: 1, content: { role: "model", parts: [CALL_PART] }, finishReason: "STOP" },
        ],
        usageMetadata: CITY_USAGE,
      },
    ],
  },
  {
    scenario: "stream abandoned before STOP",
    stopReason: "END",
    chunks: [answer([CALL_PART]), stopped([{ text: "" }])],
    isStreaming: true,
    stopsEarly: true,
  },
  {
    scenario: "stream that breaks after STOP",
    stopReason: "ERROR",
    chunks: [stopped([CALL_PART])],
    isStreaming: true,
    breaks: true,
  },
  {
    scenario: "function call with streamed arguments",
    stopReason: "END_SEQUENCE",
    chunks: STREAMED_ARGUMENTS,
    isStreaming: true,
  },
  {
    scenario: "function call followed after STOP by a usage-only chunk",
    stopReason: "END_SEQUENCE",
    chunks: [answer([CALL_PART], "STOP"), { usageMetadata: CITY_USAGE }],
    isStreaming: true,
  },
  {
    scenario: "function call with no text before a STOP with no content",
    stopReason: "END_SEQUENCE",
    chunks: [answer([CALL_PART]), stopped()],
    isStreaming: true,
  },
  {
    scenario: "streamed function call followed by a second candidate cut off at the token limit",
    stopReason: "TOKEN_LIMIT",
    chunks: [
      answer([CALL_PART], "STOP"),
      {
        candidates: [
          {
            index: 1,
            content: { role: "model", parts: [SPOKEN_PART] },
            finishReason: "MAX_TOKENS",
          },
        ],
        usageMetadata: CITY_USAGE,
      },
    ],
    isStreaming: true,
  },
  {
    scenario: "function call with neither name nor arguments",
    stopReason: "END_SEQUENCE",
    chunks: [stopped([{ functionCall: {} }])],
  },
];

async function askAboutWeather(ai: GoogleGenAIClient, isStreaming: boolean, stopsEarly = false) {
  const request = { model: MODEL, contents: "Weather in Oslo?" };
  if (!isStreaming) {
    await ai.models.generateContent(request);
    return;
  }
  for await (const chunk of await ai.models.generateContentStream(request)) {
    if (stopsEarly && chunk) break;
  }
}

async function googleReply(
  chunks: unknown[],
  isStreaming: boolean,
  breaks = false,
): Promise<() => Response> {
  if (!isStreaming) return () => createJsonResponse(chunks[0]);
  if (!breaks) return () => createSseResponse(chunks);
  const received = await createSseResponse(chunks).text();
  return () =>
    new Response(`${received}data: {"candidates"`, {
      headers: { "content-type": "text/event-stream" },
    });
}

describe("Gemini answers that ask for a function call", () => {
  it.each(WHOLE_RECORD_ROWS)(
    "changes only the stop reason of a $api answer, $route, with capturePrompts $capturePrompts",
    async ({ importEntry, options, isStreaming, replies, capturePrompts }) => {
      const manager = await import("../../../src/_core/config/manager");
      manager.setConfig(createReveniumConfig({ capturePrompts }));
      const textReply = await googleReply(replies([SPOKEN_PART]), isStreaming);
      const toolReply = await googleReply(replies([SPOKEN_PART, CALL_PART]), isStreaming);
      const bodies = installRoutingFetch(
        routeGoogle(() => (googleRequests.length === 1 ? textReply() : toolReply())),
      );
      await importEntry();
      const ai = new GoogleGenAI(options);

      await askAboutWeather(ai, isStreaming);
      await collectMetering(bodies);
      await askAboutWeather(ai, isStreaming);
      await collectMetering(bodies, 2);

      const [textRecord, toolRecord] = bodies;
      expect(textRecord.stopReason).toBe("END");
      expect(toolRecord).toStrictEqual({
        ...textRecord,
        ...perCallFields(toolRecord),
        stopReason: "END_SEQUENCE",
      });
    },
  );

  it.each(STOP_REASON_ROWS)(
    "records a $scenario as $stopReason",
    async ({ chunks, stopReason, isStreaming = false, stopsEarly, breaks }) => {
      const reply = await googleReply(chunks, isStreaming, breaks);
      const bodies = installRoutingFetch(routeGoogle(reply));
      const ai = await createClient();

      const asked = askAboutWeather(ai, isStreaming, stopsEarly);
      if (breaks) await expect(asked).rejects.toThrow();
      else await asked;

      await collectMetering(bodies);
      expect(bodies).toHaveLength(1);
      expect(bodies[0].stopReason).toBe(stopReason);
    },
  );
});
