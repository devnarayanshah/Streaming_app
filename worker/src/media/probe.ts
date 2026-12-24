import { spawn } from "node:child_process";
import { z } from "zod";
import { AbortError, abortableDelay } from "../abort";
import { redactSecrets, tailText } from "../redact";

export class PreflightError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PreflightError";
  }
}

export class ProbeProcessError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly diagnostic?: string,
  ) {
    super(message);
    this.name = "ProbeProcessError";
  }
}

export type SourceAudio = {
  codec: string;
  channels: number;
  sampleRate: number | null;
  channelLayout: string | null;
};

export type SourceInfo = {
  video: {
    codec: string;
    width: number;
    height: number;
    fps: number;
    pixFmt: string;
    rotation: number;
  };
  audio: SourceAudio | null;
  durationSeconds: number | null;
};

const sideDataSchema = z
  .object({
    rotation: z.number().optional(),
    side_data_type: z.string().optional(),
  })
  .loose();

const streamSchema = z
  .object({
    codec_type: z.string().optional(),
    codec_name: z.string().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
    pix_fmt: z.string().optional(),
    avg_frame_rate: z.string().optional(),
    r_frame_rate: z.string().optional(),
    bit_rate: z.string().optional(),
    channels: z.number().optional(),
    channel_layout: z.string().optional(),
    sample_rate: z.string().optional(),
    color_transfer: z.string().optional(),
    color_primaries: z.string().optional(),
    bits_per_raw_sample: z.string().optional(),
    bits_per_sample: z.number().optional(),
    field_order: z.string().optional(),
    side_data_list: z.array(sideDataSchema).optional(),
    tags: z.record(z.string(), z.unknown()).optional(),
  })
  .loose();

const probeSchema = z
  .object({
    streams: z.array(streamSchema).default([]),
    format: z
      .object({
        duration: z.string().optional(),
      })
      .loose()
      .optional(),
  })
  .loose();

type ProbeStream = z.infer<typeof streamSchema>;

const TEN_BIT_PIX_FMT_RE =
  /(?:10|12|14|16)(?:le|be)?$|^p0(?:10|12|16)|^gbrp(?:10|12|16)|^gray(?:10|12|16)/i;
const HDR_TRANSFERS = new Set(["smpte2084", "arib-std-b67"]);
const INTERLACED_FIELD_ORDERS = new Set(["tt", "bb", "tb", "bt"]);

export function parseFrameRate(value: string | undefined): number | null {
  if (!value) return null;
  const [numeratorText, denominatorText] = value.split("/");
  if (numeratorText === undefined || denominatorText === undefined) {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
  }
  const numerator = Number(numeratorText);
  const denominator = Number(denominatorText);
  if (
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    numerator <= 0 ||
    denominator <= 0
  ) {
    return null;
  }
  const fps = numerator / denominator;
  return Number.isFinite(fps) && fps > 0 ? fps : null;
}

function rotationFor(stream: ProbeStream): number {
  let rotation = 0;
  for (const sideData of stream.side_data_list ?? []) {
    if (typeof sideData.rotation === "number" && Number.isFinite(sideData.rotation)) {
      rotation = sideData.rotation;
      break;
    }
  }
  if (rotation === 0 && stream.tags) {
    const raw = stream.tags.rotate;
    const parsed = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : 0;
    if (Number.isFinite(parsed)) rotation = parsed;
  }
  return Math.round(rotation);
}

function hasHdrMetadata(stream: ProbeStream): boolean {
  const transfer = stream.color_transfer?.toLowerCase();
  if (transfer && HDR_TRANSFERS.has(transfer)) return true;
  for (const sideData of stream.side_data_list ?? []) {
    const type = sideData.side_data_type?.toLowerCase() ?? "";
    if (
      type.includes("mastering display") ||
      type.includes("content light level")
    ) {
      return true;
    }
  }
  return false;
}

function isHighBitDepth(stream: ProbeStream): boolean {
  const pixFmt = stream.pix_fmt ?? "";
  if (TEN_BIT_PIX_FMT_RE.test(pixFmt)) return true;
  const raw = Number(stream.bits_per_raw_sample);
  if (Number.isFinite(raw) && raw > 8) return true;
  if (typeof stream.bits_per_sample === "number" && stream.bits_per_sample > 8) {
    return true;
  }
  return false;
}

export function parseFfprobeOutput(raw: unknown): SourceInfo {
  const parsed = probeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PreflightError("probe_invalid_output", "Invalid ffprobe output");
  }

  const videoStreams = parsed.data.streams.filter(
    (stream) => stream.codec_type === "video",
  );
  const audioStreams = parsed.data.streams.filter(
    (stream) => stream.codec_type === "audio",
  );

  const video = videoStreams[0];
  if (!video) {
    throw new PreflightError("audio_only_unsupported", "Source has no video stream");
  }
  if (!video.codec_name || !video.width || !video.height) {
    throw new PreflightError("invalid_video_stream", "Video stream metadata is incomplete");
  }
  if (video.width < 16 || video.height < 16) {
    throw new PreflightError("invalid_video_dimensions", "Video dimensions are too small");
  }
  if (hasHdrMetadata(video)) {
    throw new PreflightError("hdr_unsupported", "HDR sources are not supported");
  }
  if (isHighBitDepth(video)) {
    throw new PreflightError(
      "bit_depth_unsupported",
      "Only 8-bit video sources are supported",
    );
  }
  const fieldOrder = video.field_order?.toLowerCase();
  if (fieldOrder && INTERLACED_FIELD_ORDERS.has(fieldOrder)) {
    throw new PreflightError(
      "interlaced_unsupported",
      "Interlaced sources are not supported",
    );
  }

  const fps =
    parseFrameRate(video.avg_frame_rate) ?? parseFrameRate(video.r_frame_rate);
  if (fps === null || fps < 1) {
    throw new PreflightError("invalid_frame_rate", "Source frame rate is unsupported");
  }

  const rotation = rotationFor(video);
  const swap = Math.abs(rotation) % 180 === 90;
  const width = swap ? video.height : video.width;
  const height = swap ? video.width : video.height;

  let audio: SourceAudio | null = null;
  const firstAudio = audioStreams[0];
  if (firstAudio) {
    audio = {
      codec: firstAudio.codec_name ?? "unknown",
      channels: firstAudio.channels ?? 2,
      sampleRate: firstAudio.sample_rate ? Number(firstAudio.sample_rate) : null,
      channelLayout: firstAudio.channel_layout ?? null,
    };
  }

  const durationRaw = parsed.data.format?.duration;
  const durationSeconds = durationRaw ? Number(durationRaw) : null;

  return {
    video: {
      codec: video.codec_name,
      width,
      height,
      fps,
      pixFmt: video.pix_fmt ?? "unknown",
      rotation,
    },
    audio,
    durationSeconds:
      durationSeconds !== null && Number.isFinite(durationSeconds) && durationSeconds > 0
        ? durationSeconds
        : null,
  };
}

export function fprobeArgs(inputUrl: string): string[] {
  return [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    ...(inputUrl.startsWith("rtsp://") || inputUrl.startsWith("rtsps://")
      ? ["-rtsp_transport", "tcp"]
      : []),
    inputUrl,
  ];
}

export function runFfprobe({
  ffprobePath,
  inputUrl,
  timeoutMs,
  signal,
  secrets = [inputUrl],
}: {
  ffprobePath: string;
  inputUrl: string;
  timeoutMs: number;
  signal?: AbortSignal;
  secrets?: string[];
}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AbortError());
      return;
    }
    const child = spawn(ffprobePath, fprobeArgs(inputUrl), {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const kill = () => {
      if (!child.killed) child.kill("SIGKILL");
    };

    const onAbort = () => {
      aborted = true;
      kill();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    timer.unref?.();

    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 2 * 1024 * 1024) {
        stdout += chunk.toString("utf8");
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = tailText(stderr + chunk.toString("utf8"), 4096);
    });
    child.on("error", (error) => {
      finish(() =>
        reject(
          new ProbeProcessError(
            "probe_spawn_failed",
            "Failed to start ffprobe",
            error.name,
          ),
        ),
      );
    });
    child.on("close", (code, closeSignal) => {
      finish(() => {
        if (aborted) {
          reject(new AbortError());
          return;
        }
        if (timedOut) {
          reject(new ProbeProcessError("probe_timeout", "ffprobe timed out"));
          return;
        }
        if (code !== 0) {
          reject(
            new ProbeProcessError(
              "probe_failed",
              "ffprobe failed",
              redactSecrets(stderr, secrets),
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new ProbeProcessError("probe_invalid_output", "Invalid ffprobe JSON"));
        }
        void closeSignal;
      });
    });
  });
}

export async function probeWithRetries({
  ffprobePath,
  inputUrl,
  timeoutMs,
  attempts,
  retryDelayMs = 500,
  signal,
  secrets,
  onAttemptError,
}: {
  ffprobePath: string;
  inputUrl: string;
  timeoutMs: number;
  attempts: number;
  retryDelayMs?: number;
  signal?: AbortSignal;
  secrets?: string[];
  onAttemptError?: (error: Error, attempt: number) => void;
}): Promise<SourceInfo> {
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (signal?.aborted) throw new AbortError();
    try {
      const raw = await runFfprobe({
        ffprobePath,
        inputUrl,
        timeoutMs,
        signal,
        secrets,
      });
      return parseFfprobeOutput(raw);
    } catch (error) {
      if (error instanceof AbortError) throw error;
      const normalized =
        error instanceof Error ? error : new Error("probe_failed");
      lastError = normalized;
      onAttemptError?.(normalized, attempt);
      // Preflight validation failures are deterministic for the same source.
      if (normalized instanceof PreflightError) {
        throw normalized;
      }
      if (attempt < attempts) {
        try {
          await abortableDelay(retryDelayMs, signal);
        } catch (delayError) {
          if (delayError instanceof AbortError) throw delayError;
          throw delayError;
        }
      }
    }
  }
  throw lastError ?? new ProbeProcessError("probe_failed", "ffprobe failed");
}
