import { describe, expect, test } from "bun:test";
import {
  FfmpegProgressParser,
  parseProgressBlock,
} from "../src/media/progress";

describe("FfmpegProgressParser", () => {
  test("parses progress blocks split across arbitrary chunks", () => {
    const parser = new FfmpegProgressParser();
    const snapshots = [
      ...parser.push("frame=120\nfps=60.0\nbitrate=6123.4kbits/s\n"),
      ...parser.push("total_size=123456\nout_time_ms=2000000\n"),
      ...parser.push(
        "out_time=00:00:02.000000\ndup_frames=0\ndrop_frames=1\nspeed=1.02x\nprogress=continue\n",
      ),
    ];

    expect(snapshots).toEqual([
      {
        frame: 120,
        fps: 60,
        bitrateKbps: 6123.4,
        totalSizeBytes: 123456,
        outTimeMs: 2000,
        dupFrames: 0,
        dropFrames: 1,
        speed: 1.02,
        progress: "continue",
      },
    ]);
  });

  test("handles CRLF, N/A values, missing keys, and flush", () => {
    const parser = new FfmpegProgressParser();
    expect(
      parser.push(
        "frame=1\r\nfps=N/A\r\nbitrate=N/A\r\ntotal_size=N/A\r\nspeed=N/A\r\nprogress=continue\r\n",
      ),
    ).toEqual([
      {
        frame: 1,
        fps: null,
        bitrateKbps: null,
        totalSizeBytes: null,
        outTimeMs: null,
        dupFrames: null,
        dropFrames: null,
        speed: null,
        progress: "continue",
      },
    ]);

    const final = parser.push("frame=2\nprogress=end");
    expect(final).toHaveLength(0);
    expect(parser.flush()).toHaveLength(1);
    expect(parser.flush()).toHaveLength(0);
  });

  test("ignores malformed lines and non-terminal progress values", () => {
    const parser = new FfmpegProgressParser();
    expect(parser.push("garbage\nprogress=maybe\n")).toEqual([]);
    expect(parseProgressBlock({ progress: "maybe" })).toBeNull();
    expect(parseProgressBlock({ progress: "end", out_time_us: "1500" })).toEqual({
      frame: null,
      fps: null,
      bitrateKbps: null,
      totalSizeBytes: null,
      outTimeMs: 2,
      dupFrames: null,
      dropFrames: null,
      speed: null,
      progress: "end",
    });
  });
});
