import {
  extractModelSource,
  extractProvider,
  extractModelName,
  isValidModelFormat,
} from "../../../src/litellm/provider-mapper";
import { Provider, getProviderMetadata } from "../../../src/openai/provider-detection";
import { buildGoogleEnforcementCriteria } from "../../../src/google/utils";
import { detectAnthropicRoute } from "../../../src/anthropic/provider-detection";

describe("extractModelSource", () => {
  it("detects OpenAI models by pattern", () => {
    expect(extractModelSource("gpt-4")).toBe("OPENAI");
    expect(extractModelSource("gpt-3.5-turbo")).toBe("OPENAI");
    expect(extractModelSource("text-embedding-ada-002")).toBe("OPENAI");
  });

  it("detects Anthropic models by pattern", () => {
    expect(extractModelSource("claude-3-sonnet")).toBe("ANTHROPIC");
  });

  it("detects Google models by pattern", () => {
    expect(extractModelSource("gemini-pro")).toBe("GOOGLE");
  });

  it("detects provider by prefix", () => {
    expect(extractModelSource("openai/gpt-4")).toBe("OPENAI");
    expect(extractModelSource("anthropic/claude-3")).toBe("ANTHROPIC");
    expect(extractModelSource("vertex_ai/gemini-pro")).toBe("GOOGLE_VERTEX_AI");
    expect(extractModelSource("azure/gpt-4")).toBe("AZURE");
    expect(extractModelSource("cohere/command-r")).toBe("COHERE");
    expect(extractModelSource("together_ai/llama-3")).toBe("TOGETHER");
    expect(extractModelSource("groq/llama2-70b")).toBe("GROQ");
    expect(extractModelSource("mistral/mistral-large")).toBe("MISTRAL");
    expect(extractModelSource("ollama/llama2")).toBe("OLLAMA");
  });

  it("falls back to LITELLM for unknown models", () => {
    expect(extractModelSource("custom-model-xyz")).toBe("LITELLM");
  });
});

describe("extractProvider", () => {
  it("returns display name by prefix", () => {
    expect(extractProvider("openai/gpt-4")).toBe("OpenAI");
    expect(extractProvider("anthropic/claude-3")).toBe("Anthropic");
    expect(extractProvider("vertex_ai/gemini-pro")).toBe("Google");
  });

  it("returns display name by pattern", () => {
    expect(extractProvider("gpt-4")).toBe("OpenAI");
    expect(extractProvider("claude-3-sonnet")).toBe("Anthropic");
  });

  it("returns prefix for totally unknown models", () => {
    expect(extractProvider("myprefix/mymodel")).toBe("myprefix");
  });

  it("returns Unknown for non-prefixed unknown models", () => {
    expect(extractProvider("custommodel")).toBe("Unknown");
  });
});

describe("provider resolution shared with the direct integrations", () => {
  it.each([
    ["gemini/gemini-2.5-flash", "Google", "GOOGLE"],
    ["vertex_ai/gemini-2.5-flash", "Google", "GOOGLE_VERTEX_AI"],
    ["vertex_ai_beta/gemini-2.5-flash", "Google", "GOOGLE_VERTEX_AI"],
    ["gemini-2.5-flash", "Google", "GOOGLE"],
    ["gemini/text-embedding-004", "Google", "GOOGLE"],
    ["azure/gpt-4o", "Azure", "AZURE"],
    ["mistral-large-latest", "Mistral", "MISTRAL"],
    ["open-mixtral-8x22b", "Mistral", "MISTRAL"],
    ["codestral-latest", "Mistral", "MISTRAL"],
    ["pixtral-12b-2409", "Mistral", "MISTRAL"],
    ["ministral-8b-latest", "Mistral", "MISTRAL"],
    ["magistral-medium-latest", "Mistral", "MISTRAL"],
    ["devstral-small-latest", "Mistral", "MISTRAL"],
    ["voxtral-mini-latest", "Mistral", "MISTRAL"],
    ["mathstral-7b", "Mistral", "MISTRAL"],
    ["llama-3.1-8b-instant", "Unknown", "LITELLM"],
    ["bedrock/anthropic.claude-3-5-sonnet-20241022-v2:0", "AWS", "ANTHROPIC"],
    ["bedrock/converse/anthropic.claude-3-5-sonnet-20241022-v2:0", "AWS", "ANTHROPIC"],
    ["bedrock/mistral.mistral-large-2402-v1:0", "AWS", "MISTRAL"],
    ["bedrock/meta.llama3-1-70b-instruct-v1:0", "AWS", "LITELLM"],
    ["bedrock/amazon.nova-pro-v1:0", "AWS", "LITELLM"],
    ["bedrock/cohere.command-r-plus-v1:0", "AWS", "COHERE"],
    ["bedrock/openai.gpt-oss-120b-1:0", "AWS", "OPENAI"],
  ])("resolves %s to provider %s and source %s", (model, provider, source) => {
    expect(extractProvider(model)).toBe(provider);
    expect(extractModelSource(model)).toBe(source);
  });

  it("labels Azure the same as the OpenAI client configured for Azure", () => {
    expect(extractProvider("azure/gpt-4o")).toBe(
      getProviderMetadata({ provider: Provider.AZURE_OPENAI, isAzure: true }).provider,
    );
  });

  it("labels Gemini the same as the Google integration", () => {
    expect(extractProvider("gemini/gemini-2.5-flash")).toBe(
      buildGoogleEnforcementCriteria("gemini-2.5-flash").provider,
    );
  });

  it("labels Llama Together AI only when together_ai/ serves it", () => {
    expect(extractProvider("llama-3.3-70b-versatile")).not.toBe("Together AI");
    expect(extractProvider("groq/llama-3.1-8b-instant")).toBe("Groq");
    expect(extractModelSource("groq/llama-3.1-8b-instant")).toBe("GROQ");
    expect(extractProvider("together_ai/meta-llama/Llama-3-8b")).toBe("Together AI");
    expect(extractModelSource("together_ai/meta-llama/Llama-3-8b")).toBe("TOGETHER");
  });

  it("labels an unprefixed Mistral model Mistral and an ollama/ one Ollama", () => {
    expect(extractProvider("mistral-small-latest")).toBe("Mistral");
    expect(extractProvider("ollama/mistral")).toBe("Ollama");
    expect(extractModelSource("ollama/mistral")).toBe("OLLAMA");
  });

  it("labels Claude on Vertex AI the same as the Anthropic integration on Vertex AI", () => {
    expect(extractProvider("vertex_ai/claude-sonnet-4@20250514")).toBe(
      detectAnthropicRoute("https://us-east5-aiplatform.googleapis.com/v1").provider,
    );
  });

  it("labels Claude on Bedrock the same as the Anthropic integration on Bedrock", () => {
    expect(extractProvider("bedrock/anthropic.claude-3-5-sonnet-20241022-v2:0")).toBe(
      detectAnthropicRoute("https://bedrock-runtime.us-east-1.amazonaws.com").provider,
    );
  });
});

describe("extractModelName", () => {
  it("strips prefix from prefixed models", () => {
    expect(extractModelName("openai/gpt-4")).toBe("gpt-4");
    expect(extractModelName("anthropic/claude-3")).toBe("claude-3");
  });

  it("returns model as-is when no prefix", () => {
    expect(extractModelName("gpt-4")).toBe("gpt-4");
  });

  it("handles multiple slashes", () => {
    expect(extractModelName("vertex_ai/google/gemini-pro")).toBe("google/gemini-pro");
  });
});

describe("isValidModelFormat", () => {
  it("returns true for valid formats", () => {
    expect(isValidModelFormat("gpt-4")).toBe(true);
    expect(isValidModelFormat("openai/gpt-4")).toBe(true);
    expect(isValidModelFormat("claude-3.5-sonnet")).toBe(true);
  });

  it("returns false for empty or invalid", () => {
    expect(isValidModelFormat("")).toBe(false);
    expect(isValidModelFormat("  ")).toBe(false);
    expect(isValidModelFormat(null as unknown as string)).toBe(false);
    expect(isValidModelFormat(undefined as unknown as string)).toBe(false);
  });

  it("rejects models with special characters", () => {
    expect(isValidModelFormat("model name with spaces")).toBe(false);
    expect(isValidModelFormat("model@provider")).toBe(false);
  });
});
