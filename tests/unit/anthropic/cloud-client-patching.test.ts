import {
  REVENIUM_BASE_URL,
  createReveniumConfig,
  installRoutingFetch,
  settle,
  waitForMetering,
} from "../../helpers/fixtures";
import { MODEL, REQUEST, jsonResponse } from "../../helpers/anthropic-metering";
import type { Logger } from "../../../src/_core/types/index";

const BEDROCK_BASE_URL = "https://bedrock-runtime.us-east-1.amazonaws.com";
const FOUNDRY_BASE_URL = "https://acme.services.ai.azure.com/anthropic/";
const GOOGLE_CLOUD_BASE_URL =
  "https://claude.googleapis.com/v1/projects/acme/locations/global/workspaces/acme";

const BATCH_ID = "msgbatch_01";

async function parsedMessage(): Promise<unknown> {
  return JSON.parse(await jsonResponse().text());
}

function separateCopyClient(baseURL: string, create: (params: unknown) => Promise<unknown>) {
  class SeparateCopyBatches {
    _client = { baseURL };
    async retrieve(batchId: string): Promise<unknown> {
      return { id: batchId, ended_at: "2026-11-01T11:00:00.000Z" };
    }
    async results(_batchId: string): Promise<AsyncIterable<unknown>> {
      const message = await parsedMessage();
      return {
        async *[Symbol.asyncIterator]() {
          yield { custom_id: "first", result: { type: "succeeded", message } };
        },
      };
    }
  }
  class SeparateCopyMessages {
    static Batches = SeparateCopyBatches;
    _client = { baseURL };
    batches = new SeparateCopyBatches();
    create(params: unknown): Promise<unknown> {
      return create(params);
    }
  }
  class SeparateCopyBetaMessages {
    _client = { baseURL };
    create(params: unknown): Promise<unknown> {
      return create(params);
    }
  }
  class CloudClient {
    messages = new SeparateCopyMessages();
    beta = { messages: new SeparateCopyBetaMessages() };
  }
  return { CloudClient, SeparateCopyMessages, SeparateCopyBetaMessages };
}

function separateCopyCloudModule(create: (params: unknown) => Promise<unknown>) {
  const { CloudClient, ...classes } = separateCopyClient(BEDROCK_BASE_URL, create);
  return { AnthropicBedrock: CloudClient, ...classes };
}

class APIUserAbortError extends Error {}

function isInstalled(packageName: string): boolean {
  try {
    require.resolve(packageName);
    return true;
  } catch {
    return false;
  }
}

describe("cloud clients on their own @anthropic-ai/sdk copy", () => {
  const originalFetch = global.fetch;
  let wrapper: typeof import("../../../src/anthropic/wrapper");
  let manager: typeof import("../../../src/_core/config/manager");

  async function loadMiddleware(): Promise<void> {
    manager = await import("../../../src/_core/config/manager");
    wrapper = await import("../../../src/anthropic/wrapper");
    manager.setConfig(createReveniumConfig({ reveniumBaseUrl: REVENIUM_BASE_URL }));
  }

  beforeEach(() => {
    jest.resetModules();
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
  });

  afterEach(() => {
    wrapper?.unpatchAnthropic();
    manager?.setLogger(manager.defaultLogger);
    jest.dontMock("@anthropic-ai/bedrock-sdk");
    jest.dontMock("@anthropic-ai/vertex-sdk");
    jest.restoreAllMocks();
    global.fetch = originalFetch;
    delete process.env.ANTHROPIC_API_KEY;
  });

  it("patches their classes before patchAnthropic returns, and unpatching restores them", async () => {
    const cloud = separateCopyCloudModule(parsedMessage);
    const originalCreate = cloud.SeparateCopyMessages.prototype.create;
    const originalBetaCreate = cloud.SeparateCopyBetaMessages.prototype.create;
    jest.doMock("@anthropic-ai/bedrock-sdk", () => cloud);
    await loadMiddleware();

    wrapper.patchAnthropic();

    expect(cloud.SeparateCopyMessages.prototype.create).not.toBe(originalCreate);
    expect(cloud.SeparateCopyBetaMessages.prototype.create).not.toBe(originalBetaCreate);
    await expect(wrapper.anthropicReady()).resolves.toBeUndefined();

    wrapper.unpatchAnthropic();

    expect(cloud.SeparateCopyMessages.prototype.create).toBe(originalCreate);
    expect(cloud.SeparateCopyBetaMessages.prototype.create).toBe(originalBetaCreate);
  });

  it("meters a call through the separate copy once, labelled AWS", async () => {
    const cloud = separateCopyCloudModule(parsedMessage);
    jest.doMock("@anthropic-ai/bedrock-sdk", () => cloud);
    await loadMiddleware();
    const bodies = installRoutingFetch(jsonResponse);
    wrapper.patchAnthropic();

    const message = (await new cloud.AnthropicBedrock().messages.create(REQUEST)) as {
      model: string;
    };

    expect(message.model).toBe(MODEL);
    expect(await waitForMetering(bodies)).toMatchObject({ provider: "AWS" });
    await settle();
    expect(bodies).toHaveLength(1);
  });

  it("meters a caller abort from the separate copy as cancelled", async () => {
    const cloud = separateCopyCloudModule(async () => {
      throw new APIUserAbortError("Request was aborted.");
    });
    jest.doMock("@anthropic-ai/bedrock-sdk", () => cloud);
    await loadMiddleware();
    const bodies = installRoutingFetch(jsonResponse);
    wrapper.patchAnthropic();

    await expect(new cloud.AnthropicBedrock().messages.create(REQUEST)).rejects.toThrow(
      "Request was aborted.",
    );

    expect(await waitForMetering(bodies)).toMatchObject({ stopReason: "CANCELLED" });
  });

  it("warns that calls go unmetered when a cloud client cannot be built", async () => {
    jest.doMock("@anthropic-ai/vertex-sdk", () => ({
      AnthropicVertex: class {
        constructor() {
          throw new Error("unsupported options");
        }
      },
    }));
    await loadMiddleware();
    const logger: Logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    manager.setLogger(logger);

    expect(() => wrapper.patchAnthropic()).not.toThrow();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("its clients could not be patched"),
      { packageName: "@anthropic-ai/vertex-sdk", reason: "unsupported options" },
    );
  });

  describe("AnthropicFoundry", () => {
    afterEach(() => {
      jest.dontMock("@anthropic-ai/foundry-sdk");
    });

    it("meters a call through the separate copy once, labelled Foundry", async () => {
      const { CloudClient: AnthropicFoundry } = separateCopyClient(FOUNDRY_BASE_URL, parsedMessage);
      jest.doMock("@anthropic-ai/foundry-sdk", () => ({ AnthropicFoundry }), {
        virtual: !isInstalled("@anthropic-ai/foundry-sdk"),
      });
      await loadMiddleware();
      const bodies = installRoutingFetch(jsonResponse);
      wrapper.patchAnthropic();

      await new AnthropicFoundry().messages.create(REQUEST);

      expect(await waitForMetering(bodies)).toMatchObject({ provider: "Foundry" });
      await settle();
      expect(bodies).toHaveLength(1);
    });
  });

  describe("AnthropicGoogleCloud", () => {
    afterEach(() => {
      jest.dontMock("@anthropic-ai/google-cloud-sdk");
    });

    it("meters a call through the separate copy once, labelled Google", async () => {
      const { CloudClient: AnthropicGoogleCloud } = separateCopyClient(
        GOOGLE_CLOUD_BASE_URL,
        parsedMessage,
      );
      jest.doMock("@anthropic-ai/google-cloud-sdk", () => ({ AnthropicGoogleCloud }), {
        virtual: !isInstalled("@anthropic-ai/google-cloud-sdk"),
      });
      await loadMiddleware();
      const bodies = installRoutingFetch(jsonResponse);
      wrapper.patchAnthropic();

      await new AnthropicGoogleCloud().messages.create(REQUEST);

      expect(await waitForMetering(bodies)).toMatchObject({ provider: "Google" });
      await settle();
      expect(bodies).toHaveLength(1);
    });

    it("meters batch results read through the separate copy as Google with no model host", async () => {
      const { CloudClient: AnthropicGoogleCloud } = separateCopyClient(
        GOOGLE_CLOUD_BASE_URL,
        parsedMessage,
      );
      jest.doMock("@anthropic-ai/google-cloud-sdk", () => ({ AnthropicGoogleCloud }), {
        virtual: !isInstalled("@anthropic-ai/google-cloud-sdk"),
      });
      await loadMiddleware();
      const bodies = installRoutingFetch(jsonResponse);
      wrapper.patchAnthropic();

      const lines = await new AnthropicGoogleCloud().messages.batches.results(BATCH_ID);
      for await (const line of lines) expect(line).toMatchObject({ custom_id: "first" });

      const body = await waitForMetering(bodies);
      expect(body).toMatchObject({ provider: "Google", pricingTier: "BATCH" });
      expect(body).not.toHaveProperty("modelHost");
      await settle();
      expect(bodies).toHaveLength(1);
    });
  });
});
