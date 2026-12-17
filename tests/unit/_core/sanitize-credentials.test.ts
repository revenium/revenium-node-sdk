import { extractPrompts, sanitizeCredentials } from "../../../src/_core/prompt/extraction";

const randomPart = (length: number) => "A1b2C3d4E5f6G7h8I9j0".repeat(5).slice(0, length);

const googleKey = "AIza" + randomPart(35);
const xaiKey = "xai-" + randomPart(80);
const falKey = "1f2e3d4c-5b6a-4978-8a6b-5c4d3e2f1a0b" + ":" + "0123456789abcdef".repeat(2);
const legacyReveniumKey = "hak_" + "aL7Z9jw_" + "20a033c6fbcb453ba9c797971c237080";
const reveniumKey = (scope: string) => `rev_${scope}_` + "XPozX1E_" + "deadbeef".repeat(8);

describe("sanitizeCredentials", () => {
  it.each([
    ["Google Gemini", googleKey, "AIza***REDACTED***"],
    ["xAI", xaiKey, "xai-***REDACTED***"],
    ["fal", falKey, "***REDACTED_FAL_KEY***"],
    ["Revenium legacy", legacyReveniumKey, "hak_***REDACTED***"],
    ["Revenium metering", reveniumKey("mk"), "rev_mk_***REDACTED***"],
    ["Revenium read", reveniumKey("rk"), "rev_rk_***REDACTED***"],
    ["Revenium write", reveniumKey("sk"), "rev_sk_***REDACTED***"],
  ])("masks a %s key pasted alone", (_provider, key, masked) => {
    const sanitized = sanitizeCredentials(`Use this key: ${key} please`);

    expect(sanitized).toBe(`Use this key: ${masked} please`);
  });

  it("masks a Google key passed in a URL query string", () => {
    const sanitized = sanitizeCredentials(
      `curl "https://generativelanguage.googleapis.com/v1beta/models?key=${googleKey}"`,
    );

    expect(sanitized).not.toContain(googleKey);
  });

  it.each([
    ["OpenAI", "sk-" + randomPart(48), "sk-***REDACTED***"],
    ["Anthropic", "sk-ant-" + randomPart(40), "sk-ant-***REDACTED***"],
    ["Perplexity", "pplx-" + randomPart(40), "pplx-***REDACTED***"],
  ])("still masks an %s key", (_provider, key, masked) => {
    expect(sanitizeCredentials(`key ${key}`)).toBe(`key ${masked}`);
  });

  it("leaves ordinary text unchanged", () => {
    const text =
      "Summarize the rev_customer_subscription_id column and the hak_ prefix docs for xai-grok users.";

    expect(sanitizeCredentials(text)).toBe(text);
  });
});

describe("extractPrompts", () => {
  it("masks provider and Revenium keys in captured input and output", () => {
    const prompts = extractPrompts(
      [{ role: "user", content: `Gemini ${googleKey}, Revenium ${reveniumKey("sk")}` }],
      `fal ${falKey}`,
      { capturePrompts: true },
    );

    expect(prompts?.inputMessages).toBe(
      "[user]\nGemini AIza***REDACTED***, Revenium rev_sk_***REDACTED***",
    );
    expect(prompts?.outputResponse).toBe("fal ***REDACTED_FAL_KEY***");
  });
});
