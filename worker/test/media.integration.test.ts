import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AbortError } from "../src/abort";
import { runFfmpegProcess } from "../src/media/encoder";
import { buildFfmpegArgs } from "../src/media/ffmpeg-args";
import {
  ensureSessionRunDirs,
  masterPlaylistPath,
  readTextIfExists,
  sessionDir,
  variantDir,
} from "../src/media/files";
import { buildLadder } from "../src/media/ladder";
import {
  buildMasterPlaylist,
  extractReferencedRuns,
  isVariantPlaylistPlayable,
  parseVariantPlaylist,
} from "../src/media/playlist";
import {
  parseFfprobeOutput,
  probeWithRetries,
  runFfprobe,
} from "../src/media/probe";
import { cleanupTempDir, makeTempDir } from "./helpers";

async function runCommand(args: string[]): Promise<void> {
  const child = Bun.spawn(args, { stdout: "ignore", stderr: "pipe" });
  const exitCode = await child.exited;
  if (exitCode !== 0) {
    const stderr = await new Response(child.stderr).text();
    throw new Error(`command failed (${exitCode}): ${stderr.slice(0, 500)}`);
  }
}

async function makeInput(
  dir: string,
  name: string,
  options: {
    size: string;
    fps: number;
    durationSeconds: number;
    audio: boolean;
  },
): Promise<string> {
  const output = join(dir, name);
  const args = [
    "ffmpeg",
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=${options.size}:rate=${options.fps}:duration=${options.durationSeconds}`,
  ];
  if (options.audio) {
    args.push(
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:sample_rate=48000:duration=${options.durationSeconds}`,
    );
  }
  args.push(
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
  );
  if (options.audio) {
    args.push("-c:a", "aac", "-b:a", "96k", "-shortest");
  }
  args.push(output);
  await runCommand(args);
  return output;
}

describe("real FFmpeg media pipeline", () => {
  test(
    "probes and encodes a mono-variant source with audio into playable fMP4 HLS",
    async () => {
      const root = await makeTempDir();
      try {
        const input = await makeInput(root, "input-audio.mp4", {
          size: "640x360",
          fps: 30,
          durationSeconds: 2,
          audio: true,
        });
        const raw = await runFfprobe({
          ffprobePath: "ffprobe",
          inputUrl: input,
          timeoutMs: 10_000,
        });
        const source = parseFfprobeOutput(raw);
        expect(source.video).toMatchObject({ width: 640, height: 360, fps: 30 });
        expect(source.audio).not.toBeNull();

        const renditions = buildLadder(
          {
            width: source.video.width,
            height: source.video.height,
            fps: source.video.fps,
          },
          { segmentDurationSeconds: 1 },
        );
        expect(renditions.map((r) => r.name)).toEqual(["360p30"]);

        const sessionId = randomUUID();
        const run = 1;
        await ensureSessionRunDirs({
          hlsRoot: root,
          sessionId,
          run,
          variantCount: renditions.length,
        });
        const args = buildFfmpegArgs({
          inputUrl: input,
          source,
          renditions,
          runDir: join(sessionDir(root, sessionId), String(run)),
          segmentDurationSeconds: 1,
          playlistSize: 5,
        });

        const snapshots: number[] = [];
        await runFfmpegProcess({
          ffmpegPath: "ffmpeg",
          args,
          secrets: [input],
          signal: new AbortController().signal,
          stopTimeoutMs: 2000,
          onProgress: (snapshot) => {
            if (snapshot.progress === "end") snapshots.push(1);
          },
        });
        expect(snapshots.length).toBeGreaterThan(0);

        const vDir = variantDir(root, sessionId, run, 0);
        const playlistText = await readTextIfExists(join(vDir, "index.m3u8"));
        expect(playlistText).not.toBeNull();
        const playlist = parseVariantPlaylist(playlistText!);
        expect(playlist).not.toBeNull();
        expect(playlist!.segments.length).toBeGreaterThanOrEqual(1);
        expect(playlist!.mapUri).not.toBeNull();
        expect(
          isVariantPlaylistPlayable(playlist!, (uri) =>
            existsSync(join(vDir, uri)),
          ),
        ).toBe(true);

        const files = await readdir(vDir);
        expect(files.some((file) => file.endsWith(".m4s"))).toBe(true);
        expect(files).toContain(playlist!.mapUri!);

        const master = buildMasterPlaylist({
          run,
          renditions,
          readyVariants: [0],
        });
        await writeFile(masterPlaylistPath(root, sessionId), master);
        const masterText = await readTextIfExists(
          masterPlaylistPath(root, sessionId),
        );
        expect(masterText).toContain("1/0/index.m3u8");
        expect(masterText).toContain("avc1.64001e,mp4a.40.2");
        expect([...extractReferencedRuns(masterText!)]).toEqual([1]);
      } finally {
        await cleanupTempDir(root);
      }
    },
    60_000,
  );

  test(
    "probes and encodes a multi-variant 720p30 source",
    async () => {
      const root = await makeTempDir();
      try {
        const input = await makeInput(root, "input-720p.mp4", {
          size: "1280x720",
          fps: 30,
          durationSeconds: 1.5,
          audio: true,
        });
        const source = await probeWithRetries({
          ffprobePath: "ffprobe",
          inputUrl: input,
          timeoutMs: 10_000,
          attempts: 2,
          retryDelayMs: 10,
        });
        expect(source.video).toMatchObject({ width: 1280, height: 720, fps: 30 });

        const renditions = buildLadder(
          {
            width: source.video.width,
            height: source.video.height,
            fps: source.video.fps,
          },
          { segmentDurationSeconds: 1 },
        );
        expect(renditions.map((r) => r.name)).toEqual([
          "720p30",
          "480p30",
          "360p30",
        ]);

        const sessionId = randomUUID();
        const run = 1;
        await ensureSessionRunDirs({
          hlsRoot: root,
          sessionId,
          run,
          variantCount: renditions.length,
        });
        const args = buildFfmpegArgs({
          inputUrl: input,
          source,
          renditions,
          runDir: join(sessionDir(root, sessionId), String(run)),
          segmentDurationSeconds: 1,
          playlistSize: 5,
        });
        await runFfmpegProcess({
          ffmpegPath: "ffmpeg",
          args,
          secrets: [input],
          signal: new AbortController().signal,
          stopTimeoutMs: 2000,
        });

        for (const rendition of renditions) {
          const vDir = variantDir(root, sessionId, run, rendition.index);
          const playlistText = await readTextIfExists(join(vDir, "index.m3u8"));
          expect(playlistText).not.toBeNull();
          const playlist = parseVariantPlaylist(playlistText!);
          expect(playlist).not.toBeNull();
          expect(
            isVariantPlaylistPlayable(playlist!, (uri) =>
              existsSync(join(vDir, uri)),
            ),
          ).toBe(true);
        }

        const master = buildMasterPlaylist({
          run,
          renditions,
          readyVariants: renditions.map((r) => r.index),
        });
        expect(master).toContain("1/0/index.m3u8");
        expect(master).toContain("1/1/index.m3u8");
        expect(master).toContain("1/2/index.m3u8");
        expect(master).toContain("RESOLUTION=1280x720");
        expect(master).toContain("RESOLUTION=854x480");
        expect(master).toContain("RESOLUTION=640x360");
        expect([...extractReferencedRuns(master)]).toEqual([1]);
      } finally {
        await cleanupTempDir(root);
      }
    },
    60_000,
  );

  test(
    "encodes a video-only source with anullsrc silent audio",
    async () => {
      const root = await makeTempDir();
      try {
        const input = await makeInput(root, "input-no-audio.mp4", {
          size: "640x360",
          fps: 30,
          durationSeconds: 1.5,
          audio: false,
        });
        const raw = await runFfprobe({
          ffprobePath: "ffprobe",
          inputUrl: input,
          timeoutMs: 10_000,
        });
        const source = parseFfprobeOutput(raw);
        expect(source.audio).toBeNull();

        const renditions = buildLadder(
          {
            width: source.video.width,
            height: source.video.height,
            fps: source.video.fps,
          },
          { segmentDurationSeconds: 1 },
        );
        const sessionId = randomUUID();
        const run = 1;
        await ensureSessionRunDirs({
          hlsRoot: root,
          sessionId,
          run,
          variantCount: renditions.length,
        });
        const args = buildFfmpegArgs({
          inputUrl: input,
          source,
          renditions,
          runDir: join(sessionDir(root, sessionId), String(run)),
          segmentDurationSeconds: 1,
          playlistSize: 5,
        });
        expect(args).toContain("anullsrc=channel_layout=stereo:sample_rate=48000");
        expect(args).toContain("-shortest");

        await runFfmpegProcess({
          ffmpegPath: "ffmpeg",
          args,
          secrets: [input],
          signal: new AbortController().signal,
          stopTimeoutMs: 2000,
        });

        const vDir = variantDir(root, sessionId, run, 0);
        const playlistText = await readTextIfExists(join(vDir, "index.m3u8"));
        expect(playlistText).not.toBeNull();
        const playlist = parseVariantPlaylist(playlistText!);
        expect(playlist).not.toBeNull();
        expect(
          isVariantPlaylistPlayable(playlist!, (uri) =>
            existsSync(join(vDir, uri)),
          ),
        ).toBe(true);
      } finally {
        await cleanupTempDir(root);
      }
    },
    60_000,
  );

  test(
    "encodes a portrait source without upscaling",
    async () => {
      const root = await makeTempDir();
      try {
        const input = await makeInput(root, "input-portrait.mp4", {
          size: "360x640",
          fps: 30,
          durationSeconds: 1.5,
          audio: true,
        });
        const raw = await runFfprobe({
          ffprobePath: "ffprobe",
          inputUrl: input,
          timeoutMs: 10_000,
        });
        const source = parseFfprobeOutput(raw);
        expect(source.video).toMatchObject({ width: 360, height: 640 });

        const renditions = buildLadder(
          {
            width: source.video.width,
            height: source.video.height,
            fps: source.video.fps,
          },
          { segmentDurationSeconds: 1 },
        );
        expect(renditions.map((r) => [r.width, r.height])).toEqual([
          [360, 640],
        ]);

        const sessionId = randomUUID();
        const run = 1;
        await ensureSessionRunDirs({
          hlsRoot: root,
          sessionId,
          run,
          variantCount: renditions.length,
        });
        const args = buildFfmpegArgs({
          inputUrl: input,
          source,
          renditions,
          runDir: join(sessionDir(root, sessionId), String(run)),
          segmentDurationSeconds: 1,
          playlistSize: 5,
        });
        expect(args[args.indexOf("-filter_complex") + 1]).toContain(
          "scale=360:640",
        );
        await runFfmpegProcess({
          ffmpegPath: "ffmpeg",
          args,
          secrets: [input],
          signal: new AbortController().signal,
          stopTimeoutMs: 2000,
        });
        const vDir = variantDir(root, sessionId, run, 0);
        const playlistText = await readTextIfExists(join(vDir, "index.m3u8"));
        const playlist = parseVariantPlaylist(playlistText ?? "");
        expect(playlist).not.toBeNull();
        expect(
          isVariantPlaylistPlayable(playlist!, (uri) =>
            existsSync(join(vDir, uri)),
          ),
        ).toBe(true);
      } finally {
        await cleanupTempDir(root);
      }
    },
    60_000,
  );

  test("reports redacted spawn failures and rejects pre-aborted runs", async () => {
    const secret = "/nonexistent/ffmpeg-secret-token";
    try {
      await runFfmpegProcess({
        ffmpegPath: secret,
        args: [],
        secrets: [secret],
        signal: new AbortController().signal,
        stopTimeoutMs: 100,
      });
      throw new Error("expected spawn failure");
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      const failure = error as { code?: string; details?: { diagnostic?: string } };
      expect(failure.code).toBe("ffmpeg_spawn_failed");
      expect(failure.details?.diagnostic).not.toContain("ffmpeg-secret-token");
      expect(failure.details?.diagnostic).toContain("[redacted]");
    }

    const controller = new AbortController();
    controller.abort();
    await expect(
      runFfmpegProcess({
        ffmpegPath: "ffmpeg",
        args: [],
        secrets: [],
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(AbortError);
  });
});
