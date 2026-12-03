import { resetConfig, setLogger } from "../../../src/_core/config/manager";
import {
  readMp4DurationSeconds,
  resolveUpscaleDurationSeconds,
} from "../../../src/google/vertex/video-duration";
import { createMp4Box, createMp4Video } from "../../helpers/fixtures";

const EIGHT_SECOND_VIDEO = createMp4Video({ timescale: 1000, duration: 8000 });
const FFMPEG_EIGHT_SECOND_HEADER = Buffer.from(
  "000000206674797069736f6d0000020069736f6d69736f32617663316d703431000006f16d6f6f76" +
    "0000006c6d766864000000000000000000000000000003e800001f40000100000100000000000000" +
    "000000000001000000000000000000000000000000010000000000000000000000000000400000" +
    "0000000000000000000000000000000000000000000000000000000002",
  "hex",
);

function withUInt32At(video: Buffer, marker: string, delta: number, value: number): Buffer {
  const copy = Buffer.from(video);
  copy.writeUInt32BE(value, copy.indexOf(marker, 0, "latin1") + delta);
  return copy;
}

describe("readMp4DurationSeconds", () => {
  it("reads a version 0 movie header", () => {
    expect(readMp4DurationSeconds(EIGHT_SECOND_VIDEO)).toBe(8);
  });

  it("reads the movie header of an MP4 written by ffmpeg", () => {
    expect(readMp4DurationSeconds(FFMPEG_EIGHT_SECOND_HEADER)).toBe(8);
  });

  it("reads a last box whose zero size extends to the end of the file", () => {
    expect(readMp4DurationSeconds(withUInt32At(EIGHT_SECOND_VIDEO, "moov", -4, 0))).toBe(8);
  });

  it("reads a version 1 movie header without rounding", () => {
    const video = createMp4Video({ timescale: 90000, duration: 675000, mvhdVersion: 1 });
    expect(readMp4DurationSeconds(video)).toBe(7.5);
  });

  it("reads a movie header stored after the media data", () => {
    const video = createMp4Video({
      timescale: 1000,
      duration: 8000,
      boxesBeforeMovie: [createMp4Box("mdat", Buffer.alloc(1024 * 1024))],
    });
    expect(readMp4DurationSeconds(video)).toBe(8);
  });

  it("walks past a box declared with a 64-bit size", () => {
    const video = createMp4Video({
      timescale: 1000,
      duration: 8000,
      boxesBeforeMovie: [createMp4Box("mdat", Buffer.alloc(64), { largesize: true })],
    });
    expect(readMp4DurationSeconds(video)).toBe(8);
  });

  it.each([
    ["a zero duration", createMp4Video({ timescale: 1000, duration: 0 })],
    ["a zero timescale", createMp4Video({ timescale: 0, duration: 8000 })],
    ["an unknown duration", createMp4Video({ timescale: 1000, duration: 0xffffffff })],
    ["bytes that are not an MP4", Buffer.from("video", "base64")],
    ["random bytes", Buffer.from([0x00, 0x00, 0x00, 0x03, 0x6d, 0x6f, 0x6f, 0x76, 0xff, 0x01])],
    ["a truncated movie header", EIGHT_SECOND_VIDEO.subarray(0, EIGHT_SECOND_VIDEO.length - 90)],
    [
      "a box larger than the file",
      Buffer.concat([createMp4Box("mdat", Buffer.alloc(16)).fill(0xff, 0, 4), EIGHT_SECOND_VIDEO]),
    ],
    ["an empty buffer", Buffer.alloc(0)],
    ["an unknown movie header version", withUInt32At(EIGHT_SECOND_VIDEO, "mvhd", 4, 0x02000000)],
  ])("returns undefined for %s", (_case, bytes) => {
    expect(readMp4DurationSeconds(bytes)).toBeUndefined();
  });
});

describe("resolveUpscaleDurationSeconds", () => {
  const warn = jest.fn();

  beforeEach(() => {
    setLogger({ debug: jest.fn(), info: jest.fn(), warn, error: jest.fn() });
  });

  afterEach(() => resetConfig());

  it("prefers the stated source duration over the measured length", () => {
    expect(
      resolveUpscaleDurationSeconds({
        model: "veo-2.0-generate-001",
        referenceVideo: EIGHT_SECOND_VIDEO.toString("base64"),
        sourceDurationSeconds: 12,
      }),
    ).toBe(12);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([[0], [-5], [NaN], [Infinity]])(
    "measures the reference video when the stated duration is %p",
    (sourceDurationSeconds) => {
      expect(
        resolveUpscaleDurationSeconds({
          model: "veo-2.0-generate-001",
          referenceVideo: EIGHT_SECOND_VIDEO.toString("base64"),
          sourceDurationSeconds,
        }),
      ).toBe(8);
    },
  );

  it("measures the reference video when no duration is stated", () => {
    expect(
      resolveUpscaleDurationSeconds({
        model: "veo-2.0-generate-001",
        referenceVideo: EIGHT_SECOND_VIDEO.toString("base64"),
      }),
    ).toBe(8);
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns when the duration cannot be resolved", () => {
    expect(
      resolveUpscaleDurationSeconds({ model: "veo-2.0-generate-001", referenceVideo: "video" }),
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      "No Vertex upscale duration resolved, omitting durationSeconds",
      { model: "veo-2.0-generate-001" },
    );
  });
});
