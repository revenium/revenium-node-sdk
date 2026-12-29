import { validateConfig } from "../../../src/_core/config/validator";
import {
  captureFailure,
  createReveniumConfig,
  keyWithInside,
  MALFORMED_KEY_SHAPES,
  malformedKeyWith,
} from "../../helpers/fixtures";

const failureOfKey = (reveniumApiKey: string) =>
  captureFailure(() => validateConfig(createReveniumConfig({ reveniumApiKey })));

describe("validateConfig", () => {
  it.each([
    ["line feed", "\n"],
    ["carriage return", "\r"],
    ["NUL", "\0"],
    ["character above 255", "\u0100"],
  ])("does not stop the caller on a malformed key (%s)", async (_name, character) => {
    const error = await failureOfKey(keyWithInside(character));

    expect(error?.name).toBeUndefined();
  });

  it.each(MALFORMED_KEY_SHAPES)("does not stop the caller on a key with %s", async (shape) => {
    const error = await failureOfKey(malformedKeyWith(shape));

    expect(error?.name).toBeUndefined();
  });

  it.each([
    ["trailing line feed", "", "\n"],
    ["trailing carriage return and line feed", "", "\r\n"],
    ["leading space", " ", ""],
    ["no-break space at both ends", "\u00a0", "\u00a0"],
  ])("accepts a key with whitespace at an end (%s)", async (_name, before, after) => {
    const error = await failureOfKey(`${before}${createReveniumConfig().reveniumApiKey}${after}`);

    expect(error?.name).toBeUndefined();
  });

  it("still refuses a key made of whitespace only", async () => {
    const error = await failureOfKey(" \n ");

    expect(error?.message).toContain("Invalid Revenium API key format");
  });

  it("accepts a valid config", () => {
    expect(() => validateConfig(createReveniumConfig())).not.toThrow();
  });

  it("throws when API key is missing", () => {
    expect(() => validateConfig(createReveniumConfig({ reveniumApiKey: "" }))).toThrow(
      "Revenium API key is required",
    );
  });

  it("throws when API key lacks valid prefix", () => {
    expect(() => validateConfig(createReveniumConfig({ reveniumApiKey: "invalid_key" }))).toThrow(
      'should start with "hak_" or "rev_"',
    );
  });

  it("accepts API key with rev_ prefix", () => {
    expect(() =>
      validateConfig(createReveniumConfig({ reveniumApiKey: "rev_mk_3By1Ra6_abc123" })),
    ).not.toThrow();
    expect(() =>
      validateConfig(createReveniumConfig({ reveniumApiKey: "rev_sk_3By1Ra6_abc123" })),
    ).not.toThrow();
  });

  it("throws when base URL is missing", () => {
    expect(() => validateConfig(createReveniumConfig({ reveniumBaseUrl: "" }))).toThrow(
      "base URL is missing",
    );
  });

  it("throws when base URL is malformed", () => {
    expect(() => validateConfig(createReveniumConfig({ reveniumBaseUrl: "not-a-url" }))).toThrow(
      "Invalid Revenium base URL format",
    );
  });

  it("accepts various valid URL formats", () => {
    const urls = [
      "https://api.revenium.ai",
      "http://localhost:3000",
      "https://custom-host.com/path",
    ];
    for (const url of urls) {
      expect(() => validateConfig(createReveniumConfig({ reveniumBaseUrl: url }))).not.toThrow();
    }
  });
});
