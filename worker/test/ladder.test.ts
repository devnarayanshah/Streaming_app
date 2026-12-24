import { describe, expect, test } from "bun:test";
import {
  AUDIO_BITRATE_KBPS,
  buildLadder,
  computeH264Level,
} from "../src/media/ladder";

describe("buildLadder", () => {
  test("builds the full 1080p60 ladder with accurate metadata", () => {
    const ladder = buildLadder({ width: 1920, height: 1080, fps: 60 });
    expect(ladder.map((r) => [r.name, r.width, r.height, r.fps])).toEqual([
      ["1080p60", 1920, 1080, 60],
      ["720p60", 1280, 720, 60],
      ["480p30", 854, 480, 30],
      ["360p30", 640, 360, 30],
    ]);
    expect(ladder.map((r) => r.videoBitrateKbps)).toEqual([
      6000, 3000, 1500, 800,
    ]);
    expect(ladder.map((r) => r.index)).toEqual([0, 1, 2, 3]);
    expect(ladder.map((r) => r.gopFrames)).toEqual([120, 120, 60, 60]);
    expect(ladder.map((r) => r.level)).toEqual([42, 32, 31, 30]);
    expect(ladder.map((r) => r.codecs)).toEqual([
      "avc1.64002a,mp4a.40.2",
      "avc1.640020,mp4a.40.2",
      "avc1.64001f,mp4a.40.2",
      "avc1.64001e,mp4a.40.2",
    ]);

    const top = ladder[0]!;
    expect(top.audioBitrateKbps).toBe(AUDIO_BITRATE_KBPS);
    expect(top.maxRateKbps).toBe(6600);
    expect(top.bufferSizeKbps).toBe(12_000);
    expect(top.bandwidth).toBe((6600 + 128) * 1000);
    expect(top.averageBandwidth).toBe((6000 + 128) * 1000);
    expect(top.resolution).toBe("1920x1080");
  });

  test("caps at source resolution and frame rate without upscaling", () => {
    const ladder = buildLadder({ width: 1280, height: 720, fps: 30 });
    expect(ladder.map((r) => [r.width, r.height, r.fps])).toEqual([
      [1280, 720, 30],
      [854, 480, 30],
      [640, 360, 30],
    ]);
    expect(ladder.map((r) => r.videoBitrateKbps)).toEqual([3000, 1500, 800]);
    expect(ladder.map((r) => r.name)).toEqual(["720p30", "480p30", "360p30"]);
  });

  test("deduplicates equal dimensions keeping the lower candidate bitrate", () => {
    const ladder = buildLadder({ width: 1280, height: 720, fps: 30 });
    expect(ladder[0]!.name).toBe("720p30");
    expect(ladder[0]!.videoBitrateKbps).toBe(3000);

    const tiny = buildLadder({ width: 320, height: 180, fps: 24 });
    expect(tiny).toHaveLength(1);
    expect(tiny[0]).toMatchObject({
      width: 320,
      height: 180,
      fps: 24,
      videoBitrateKbps: 800,
      name: "360p24",
    });
  });

  test("swaps candidate boxes for portrait sources", () => {
    const ladder = buildLadder({ width: 1080, height: 1920, fps: 60 });
    expect(ladder.map((r) => [r.width, r.height, r.fps])).toEqual([
      [1080, 1920, 60],
      [720, 1280, 60],
      [480, 854, 30],
      [360, 640, 30],
    ]);
    expect(ladder.map((r) => r.videoBitrateKbps)).toEqual([
      6000, 3000, 1500, 800,
    ]);
  });

  test("produces even dimensions without upscaling odd sources", () => {
    const ladder = buildLadder({ width: 1919, height: 1079, fps: 59.94 });
    for (const rendition of ladder) {
      expect(rendition.width % 2).toBe(0);
      expect(rendition.height % 2).toBe(0);
      expect(rendition.width).toBeLessThanOrEqual(1918);
      expect(rendition.height).toBeLessThanOrEqual(1078);
    }
    expect(ladder[0]!.fps).toBe(59.94);
  });

  test("validates source input", () => {
    expect(() => buildLadder({ width: 0, height: 1080, fps: 60 })).toThrow();
    expect(() => buildLadder({ width: 1920, height: 1080, fps: 0 })).toThrow();
    expect(() =>
      buildLadder({ width: Number.NaN, height: 1080, fps: 60 }),
    ).toThrow();
  });
});

describe("computeH264Level", () => {
  test("selects levels from dimensions and bitrate", () => {
    expect(computeH264Level(640, 360, 30, 800)).toBe(30);
    expect(computeH264Level(1280, 720, 30, 3000)).toBe(31);
    expect(computeH264Level(1920, 1080, 30, 6000)).toBe(40);
    expect(computeH264Level(1920, 1080, 60, 6000)).toBe(42);
  });
});
