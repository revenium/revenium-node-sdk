import { getLogger } from "../../_core/config/manager.js";
import type { IVideoUpscaleRequest } from "../types.js";
import { toPositiveCount } from "../utils.js";

const BOX_HEADER_BYTES = 8;
const LARGE_BOX_HEADER_BYTES = 16;
const UNKNOWN_DURATION_32 = 0xffffffffn;
const UNKNOWN_DURATION_64 = 0xffffffffffffffffn;

interface Mp4Box {
  type: string;
  start: number;
  end: number;
}

function readBox(bytes: Buffer, offset: number, limit: number): Mp4Box | undefined {
  if (offset + BOX_HEADER_BYTES > limit) return undefined;
  const size = bytes.readUInt32BE(offset);
  const type = bytes.toString("latin1", offset + 4, offset + BOX_HEADER_BYTES);

  if (size === 0) return { type, start: offset + BOX_HEADER_BYTES, end: limit };

  const headerBytes = size === 1 ? LARGE_BOX_HEADER_BYTES : BOX_HEADER_BYTES;
  if (offset + headerBytes > limit) return undefined;

  const boxSize = size === 1 ? Number(bytes.readBigUInt64BE(offset + BOX_HEADER_BYTES)) : size;
  if (boxSize < headerBytes) return undefined;
  return { type, start: offset + headerBytes, end: Math.min(offset + boxSize, limit) };
}

function findBox(bytes: Buffer, type: string, start: number, end: number): Mp4Box | undefined {
  let offset = start;
  while (offset < end) {
    const box = readBox(bytes, offset, end);
    if (!box || box.type === type) return box;
    offset = box.end;
  }
  return undefined;
}

function toSeconds(
  timescale: number,
  duration: bigint,
  unknownDuration: bigint,
): number | undefined {
  if (timescale === 0 || duration === 0n || duration === unknownDuration) return undefined;
  return Number(duration) / timescale;
}

function readMovieHeaderSeconds(bytes: Buffer, { start, end }: Mp4Box): number | undefined {
  const version = bytes[start];
  if (version === 0 && end - start >= 20) {
    const duration = BigInt(bytes.readUInt32BE(start + 16));
    return toSeconds(bytes.readUInt32BE(start + 12), duration, UNKNOWN_DURATION_32);
  }
  if (version === 1 && end - start >= 32) {
    const duration = bytes.readBigUInt64BE(start + 24);
    return toSeconds(bytes.readUInt32BE(start + 20), duration, UNKNOWN_DURATION_64);
  }
  return undefined;
}

export function readMp4DurationSeconds(bytes: Buffer): number | undefined {
  const movie = findBox(bytes, "moov", 0, bytes.length);
  const movieHeader = movie && findBox(bytes, "mvhd", movie.start, movie.end);
  return movieHeader && readMovieHeaderSeconds(bytes, movieHeader);
}

export function resolveUpscaleDurationSeconds(request: IVideoUpscaleRequest): number | undefined {
  const seconds =
    toPositiveCount(request.sourceDurationSeconds) ??
    readMp4DurationSeconds(Buffer.from(request.referenceVideo, "base64"));
  if (seconds === undefined) {
    getLogger().warn("No Vertex upscale duration resolved, omitting durationSeconds", {
      model: request.model,
    });
  }
  return seconds;
}
