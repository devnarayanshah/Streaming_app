import { describe, expect, test } from "bun:test";
import {
  PreflightError,
  ProbeProcessError,
  fprobeArgs,
  parseFfprobeOutput,
  parseFrameRate,
  runFfprobe,
} from "../src/media/probe";

function probeJson(overrides: {
  streams?: unknown[];
  format?: unknown;
} = {}) {
  return {
    streams: overrides.streams ?? [
      {
        codec_type: "video",
        codec_name: "h264",
        width: 1920,
        height: 1080,
        pix_fmt: "yuv420p",
        avg_frame_rate: "60/1",
        r_frame_rate: "60/1",
        field_order: "progressive",
      },
      {
        codec_type: "audio",
        codec_name: "aac",
        channels: 2,
        channel_layout: "stereo",
        sample_rate: "48000",
      },
    ],
    format: overrides.format ?? { duration: "123.4" },
  };
}

describe("parseFrameRate", () => {
  test("parses rational and numeric frame rates", () => {
    expect(parseFrameRate("60/1")).toBe(60);
    expect(parseFrameRate("30000/1001")).toBeCloseTo(29.97);
    expect(parseFrameRate("24")).toBe(24);
    expect(parseFrameRate("0/0")).toBeNull();
    expect(parseFrameRate("30/0")).toBeNull();
    expect(parseFrameRate(undefined)).toBeNull();
  });
});

describe("parseFfprobeOutput", () => {
  test("extracts video, audio, fps, and duration", () => {
    const info = parseFfprobeOutput(probeJson());
    expect(info.video).toEqual({
      codec: "h264",
      width: 1920,
      height: 1080,
      fps: 60,
      pixFmt: "yuv420p",
      rotation: 0,
    });
    expect(info.audio).toEqual({
      codec: "aac",
      channels: 2,
      sampleRate: 48000,
      channelLayout: "stereo",
    });
    expect(info.durationSeconds).toBe(123.4);
  });

  test("accepts video-only sources with null audio", () => {
    const info = parseFfprobeOutput(
      probeJson({
        streams: [
          {
            codec_type: "video",
            codec_name: "h264",
            width: 1280,
            height: 720,
            pix_fmt: "yuv420p",
            avg_frame_rate: "30/1",
          },
        ],
      }),
    );
    expect(info.audio).toBeNull();
    expect(info.video.width).toBe(1280);
  });

  test("rejects audio-only and missing video streams", () => {
    expect(() =>
      parseFfprobeOutput(
        probeJson({
          streams: [
            { codec_type: "audio", codec_name: "aac", channels: 2 },
          ],
        }),
      ),
    ).toThrow(PreflightError);
    try {
      parseFfprobeOutput(
        probeJson({ streams: [{ codec_type: "audio", codec_name: "aac" }] }),
      );
    } catch (error) {
      expect((error as PreflightError).code).toBe("audio_only_unsupported");
    }
  });

  test("rejects HDR transfer characteristics and metadata side data", () => {
    const cases = [
      { color_transfer: "smpte2084" },
      { color_transfer: "arib-std-b67" },
      {
        side_data_list: [
          { side_data_type: "Mastering display metadata" },
        ],
      },
      {
        side_data_list: [
          { side_data_type: "Content light level metadata" },
        ],
      },
    ];
    for (const extra of cases) {
      const raw = probeJson();
      (raw.streams[0] as Record<string, unknown>) = {
        ...(raw.streams[0] as Record<string, unknown>),
        ...extra,
      };
      try {
        parseFfprobeOutput(raw);
        throw new Error("expected HDR rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(PreflightError);
        expect((error as PreflightError).code).toBe("hdr_unsupported");
      }
    }
  });

  test("rejects high-bit-depth pixel formats and metadata", () => {
    const variants = [
      { pix_fmt: "yuv420p10le" },
      { pix_fmt: "p010le" },
      { pix_fmt: "gbrp12le" },
      { bits_per_raw_sample: "10" },
      { bits_per_sample: 10 },
    ];
    for (const extra of variants) {
      const raw = probeJson();
      raw.streams[0] = { ...(raw.streams[0] as object), ...extra };
      try {
        parseFfprobeOutput(raw);
        throw new Error("expected bit-depth rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(PreflightError);
        expect((error as PreflightError).code).toBe("bit_depth_unsupported");
      }
    }
  });

  test("rejects interlaced streams", () => {
    for (const fieldOrder of ["tt", "bb", "tb", "bt"]) {
      const raw = probeJson();
      raw.streams[0] = {
        ...(raw.streams[0] as object),
        field_order: fieldOrder,
      };
      try {
        parseFfprobeOutput(raw);
        throw new Error("expected interlaced rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(PreflightError);
        expect((error as PreflightError).code).toBe("interlaced_unsupported");
      }
    }
  });

  test("rejects invalid or missing frame rates", () => {
    for (const frameRate of ["0/0", "0/1", "abc", undefined]) {
      const raw = probeJson();
      raw.streams[0] = {
        ...(raw.streams[0] as object),
        avg_frame_rate: frameRate,
        r_frame_rate: frameRate,
      };
      try {
        parseFfprobeOutput(raw);
        throw new Error("expected fps rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(PreflightError);
        expect((error as PreflightError).code).toBe("invalid_frame_rate");
      }
    }
  });

  test("swaps display dimensions for 90-degree rotation side data or rotate tag", () => {
    const rotated = probeJson();
    rotated.streams[0] = {
      ...(rotated.streams[0] as object),
      side_data_list: [{ rotation: -90 }],
    };
    const rotatedInfo = parseFfprobeOutput(rotated);
    expect(rotatedInfo.video.rotation).toBe(-90);
    expect(rotatedInfo.video.width).toBe(1080);
    expect(rotatedInfo.video.height).toBe(1920);

    const tagged = probeJson();
    tagged.streams[0] = {
      ...(tagged.streams[0] as object),
      tags: { rotate: "90" },
    };
    const taggedInfo = parseFfprobeOutput(tagged);
    expect(taggedInfo.video.rotation).toBe(90);
    expect(taggedInfo.video.width).toBe(1080);
    expect(taggedInfo.video.height).toBe(1920);

    const upsideDown = probeJson();
    upsideDown.streams[0] = {
      ...(upsideDown.streams[0] as object),
      side_data_list: [{ rotation: 180 }],
    };
    expect(parseFfprobeOutput(upsideDown)).toMatchObject({
      video: { width: 1920, height: 1080, rotation: 180 },
    });
  });

  test("rejects malformed ffprobe JSON", () => {
    expect(() => parseFfprobeOutput(null)).toThrow(PreflightError);
    expect(() => parseFfprobeOutput({ streams: "nope" })).toThrow(PreflightError);
  });
});

describe("ffprobe process helpers", () => {
  test("adds RTSP transport options only for RTSP URLs", () => {
    expect(fprobeArgs("rtsp://mediamtx/live/key")).toContain("-rtsp_transport");
    expect(fprobeArgs("rtsps://mediamtx/live/key")).toContain(
      "-rtsp_transport",
    );
    expect(fprobeArgs("/tmp/input.mp4")).not.toContain("-rtsp_transport");
  });

  test("reports spawn failures as ProbeProcessError", async () => {
    await expect(
      runFfprobe({
        ffprobePath: "/nonexistent/ffprobe",
        inputUrl: "live/abcdefghijklmnop",
        timeoutMs: 1000,
      }),
    ).rejects.toMatchObject({ code: "probe_spawn_failed" });
  });

  test("keeps diagnostics redacted on ffprobe failure", async () => {
    const secret = "rtsp://mediamtx:8554/live/streamkey_0123456789abcdef";
    try {
      await runFfprobe({
        ffprobePath: "ffprobe",
        inputUrl: secret,
        timeoutMs: 2000,
        secrets: [secret],
      });
      throw new Error("expected probe failure");
    } catch (error) {
      expect(error).toBeInstanceOf(ProbeProcessError);
      expect((error as ProbeProcessError).diagnostic ?? "").not.toContain(
        "streamkey_0123456789abcdef",
      );
    }
  });
});
