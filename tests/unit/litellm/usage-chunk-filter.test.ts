import { createUsageChunkFilter } from "../../../src/litellm/usage-chunk-filter";

const CONTENT_EVENT = 'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}';
const USAGE_ONLY_EVENT =
  'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":7,"total_tokens":18}}';
const LEGACY_USAGE_EVENT =
  'data: {"choices":[{"index":0,"delta":{}}],"usage":{"prompt_tokens":11,"completion_tokens":7,"total_tokens":18}}';
const FINAL_EVENT_WITH_USAGE =
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":7,"total_tokens":18}}';
const DONE_EVENT = "data: [DONE]";

async function filter(parts: string[]): Promise<string> {
  const encoder = new TextEncoder();
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      parts.forEach((part) => controller.enqueue(encoder.encode(part)));
      controller.close();
    },
  });
  return new Response(source.pipeThrough(createUsageChunkFilter())).text();
}

describe("createUsageChunkFilter", () => {
  it("drops a usage-only event split in the middle of its JSON across two chunks", async () => {
    const usageSplitAt = USAGE_ONLY_EVENT.indexOf("prompt_tokens");

    const text = await filter([
      `${CONTENT_EVENT}\n\n${USAGE_ONLY_EVENT.slice(0, usageSplitAt)}`,
      `${USAGE_ONLY_EVENT.slice(usageSplitAt)}\n\n${DONE_EVENT}\n\n`,
    ]);

    expect(text).toBe(`${CONTENT_EVENT}\n\n${DONE_EVENT}\n\n`);
  });

  it("drops a usage-only event separated by CRLF and keeps the original separators", async () => {
    const text = await filter([
      `${CONTENT_EVENT}\r\n\r\n${USAGE_ONLY_EVENT}\r\n\r\n${DONE_EVENT}\r\n\r\n`,
    ]);

    expect(text).toBe(`${CONTENT_EVENT}\r\n\r\n${DONE_EVENT}\r\n\r\n`);
  });

  it("drops the usage event a LiteLLM proxy before 1.109 sends with one empty choice", async () => {
    const text = await filter([`${CONTENT_EVENT}\n\n${LEGACY_USAGE_EVENT}\n\n${DONE_EVENT}\n\n`]);

    expect(text).toBe(`${CONTENT_EVENT}\n\n${DONE_EVENT}\n\n`);
  });

  it("keeps a final event that carries choices along with usage", async () => {
    const stream = `${CONTENT_EVENT}\n\n${FINAL_EVENT_WITH_USAGE}\n\n${DONE_EVENT}\n\n`;

    expect(await filter([stream])).toBe(stream);
  });

  it("applies the rule to a trailing event without a separator", async () => {
    expect(await filter([`${CONTENT_EVENT}\n\n${USAGE_ONLY_EVENT}`])).toBe(`${CONTENT_EVENT}\n\n`);
    expect(await filter([`${USAGE_ONLY_EVENT}\n\n${CONTENT_EVENT}`])).toBe(CONTENT_EVENT);
  });
});
