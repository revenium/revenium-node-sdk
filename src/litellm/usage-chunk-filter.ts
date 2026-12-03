import { parseSSEDataLine } from "./sse-parser.js";

const EVENT_SEPARATOR = /\r?\n\r?\n/;

interface StreamChoice {
  delta?: Record<string, unknown> | null;
  finish_reason?: string | null;
}

interface StreamChunk {
  choices?: StreamChoice[];
  usage?: unknown;
}

const isEmptyChoice = (choice: StreamChoice): boolean =>
  !choice.finish_reason && Object.values(choice.delta ?? {}).every((value) => value == null);

function isUsageOnlyChunk(chunk: StreamChunk): boolean {
  return Boolean(chunk.usage) && Array.isArray(chunk.choices) && chunk.choices.every(isEmptyChoice);
}

function isUsageOnlyLine(line: string): boolean {
  const chunk = parseSSEDataLine(line);
  return typeof chunk === "object" && chunk !== null && isUsageOnlyChunk(chunk);
}

function isUsageOnlyEvent(event: string): boolean {
  return event.split(/\r?\n/).some(isUsageOnlyLine);
}

export function createUsageChunkFilter(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const encoder = new TextEncoder();
  let buffer = "";

  const emitUnlessUsageOnly = (
    controller: TransformStreamDefaultController<Uint8Array>,
    event: string,
    separator: string,
  ): void => {
    if (!isUsageOnlyEvent(event)) controller.enqueue(encoder.encode(event + separator));
  };

  return new TransformStream({
    transform(bytes, controller) {
      buffer += decoder.decode(bytes, { stream: true });
      let match = EVENT_SEPARATOR.exec(buffer);
      while (match) {
        emitUnlessUsageOnly(controller, buffer.slice(0, match.index), match[0]);
        buffer = buffer.slice(match.index + match[0].length);
        match = EVENT_SEPARATOR.exec(buffer);
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer) emitUnlessUsageOnly(controller, buffer, "");
    },
  });
}
