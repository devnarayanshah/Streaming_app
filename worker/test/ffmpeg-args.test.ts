import { describe, expect, test } from "bun:test";
import { buildFfmpegArgs } from "../src/media/ffmpeg-args";
import { buildLadder } from "../src/media/ladder";
import type { SourceInfo } from "../src/media/probe";

function source(withAudio: boolean): SourceInfo {
  return {
    video: {
      codec: "h264",
      width: 1920,
      height: 1080,
      fps: 60,
      pixFmt: "yuv420p",
      rotation: 0,
    },
    audio: withAudio
      ? {
          codec: "aac",
          channels: 2,
          sampleRate: 48000,
          channelLayout: "stereo",
        }
      : null,
    durationSeconds: null,
  };
}

describe("buildFfmpegArgs", () => {
  const renditions = buildLadder({ width: 1920, height: 1080, fps: 60 });

  test("builds per-stream H.264/AAC fMP4 HLS arguments", () => {
    const args = buildFfmpegArgs({
      inputUrl: "rtsp://mediamtx:8554/live/streamkey_0123456789abcdef",
      source: source(true),
      renditions,
      runDir: "/hls/session/1/",
      segmentDurationSeconds: 2,
      playlistSize: 30,
    });

    expect(args).toContain("-rtsp_transport");
    expect(args).toContain("-timeout");
    expect(args).not.toContain("-rw_timeout");
    expect(args.indexOf("-timeout")).toBeLessThan(args.indexOf("-i"));
    expect(args).toContain("-progress");
    expect(args).toContain("pipe:1");
    expect(args).not.toContain("-master_pl_name");
    expect(args).not.toContain("-tune");
    expect(args).not.toContain("-delete_segments");

    // Every rendition gets its own video + audio stream options.
    for (const rendition of renditions) {
      const i = rendition.index;
      expect(args).toContain(`-c:v:${i}`);
      expect(args).toContain(`-preset:v:${i}`);
      expect(args).toContain(`-profile:v:${i}`);
      expect(args).toContain(`-level:v:${i}`);
      expect(args).toContain(`-g:v:${i}`);
      expect(args).toContain(`-keyint_min:v:${i}`);
      expect(args).toContain(`-sc_threshold:v:${i}`);
      expect(args).toContain(`-force_key_frames:v:${i}`);
      expect(args).toContain(`-b:v:${i}`);
      expect(args).toContain(`-maxrate:v:${i}`);
      expect(args).toContain(`-bufsize:v:${i}`);
      expect(args).toContain(`-pix_fmt:v:${i}`);
      expect(args).toContain(`-c:a:${i}`);
      expect(args).toContain(`-b:a:${i}`);
      expect(args).toContain(`-ac:a:${i}`);
      expect(args).toContain(`-ar:a:${i}`);
    }

    const filterIndex = args.indexOf("-filter_complex");
    const filter = args[filterIndex + 1]!;
    expect(filter).toContain("[0:v]split=4");
    expect(filter).toContain("fps=60");
    expect(filter).toContain("fps=30");
    expect(filter).toContain("scale=1920:1080");
    expect(filter).toContain("scale=854:480");
    expect(filter).toContain(
      "[0:a]aresample=async=1:first_pts=0,aformat=channel_layouts=stereo",
    );
    expect(filter).toContain("loudnorm=I=-14:TP=-1.5:LRA=11");
    expect(filter).toContain("asplit=4");
    expect(filter).not.toContain("anullsrc");

    const flagsIndex = args.indexOf("-hls_flags");
    expect(args[flagsIndex + 1]).toBe("independent_segments+temp_file");
    const typeIndex = args.indexOf("-hls_segment_type");
    expect(args[typeIndex + 1]).toBe("fmp4");
    const mapIndex = args.indexOf("-var_stream_map");
    expect(args[mapIndex + 1]).toBe("v:0,a:0 v:1,a:1 v:2,a:2 v:3,a:3");
    expect(args[args.length - 1]).toBe("/hls/session/1/%v/index.m3u8");
    expect(args).toContain("/hls/session/1/%v/seg_%06d.m4s");
    expect(args).not.toContain("-shortest");
  });

  test("adds a silent audio input and -shortest when the source has no audio", () => {
    const args = buildFfmpegArgs({
      inputUrl: "/tmp/input.mp4",
      source: source(false),
      renditions: renditions.slice(0, 1),
      runDir: "/tmp/out/1",
      segmentDurationSeconds: 2,
      playlistSize: 30,
    });

    expect(args).not.toContain("-rtsp_transport");
    expect(args).not.toContain("-timeout");
    const firstInput = args.indexOf("-i");
    expect(args[firstInput + 1]).toBe("/tmp/input.mp4");
    expect(args).toContain("-f");
    expect(args).toContain("lavfi");
    expect(args).toContain("anullsrc=channel_layout=stereo:sample_rate=48000");
    const filter = args[args.indexOf("-filter_complex") + 1]!;
    expect(filter).toContain("[1:a]");
    expect(filter).not.toContain("[0:a]");
    expect(filter).not.toContain("split=");
    expect(filter).toContain("scale=1920:1080");
    expect(args).toContain("-shortest");
  });

  test("uses a direct filter chain for a single rendition with audio", () => {
    const args = buildFfmpegArgs({
      inputUrl: "rtsp://mediamtx/live/x",
      source: source(true),
      renditions: renditions.slice(0, 1),
      runDir: "/tmp/out/1",
      segmentDurationSeconds: 4,
      playlistSize: 12,
    });
    const filter = args[args.indexOf("-filter_complex") + 1]!;
    expect(filter).not.toContain("split=");
    expect(filter).toContain("[0:v]fps=60");
    expect(filter).toContain("[0:a]aresample=");
    expect(args).toContain("4");
    expect(args).toContain("12");
    expect(args[args.indexOf("-hls_time") + 1]).toBe("4");
    expect(args[args.indexOf("-hls_list_size") + 1]).toBe("12");
    expect(args[args.indexOf("-var_stream_map") + 1]).toBe("v:0,a:0");
  });

  test("requires at least one rendition", () => {
    expect(() =>
      buildFfmpegArgs({
        inputUrl: "/tmp/input.mp4",
        source: source(true),
        renditions: [],
        runDir: "/tmp/out/1",
        segmentDurationSeconds: 2,
        playlistSize: 30,
      }),
    ).toThrow(/renditions/);
  });
});
