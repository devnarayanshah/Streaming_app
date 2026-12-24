import type { SourceInfo } from "./probe";
import type { Rendition } from "./ladder";

export const RTSP_INPUT_TIMEOUT_US = 15_000_000;

export type FfmpegArgsInput = {
  inputUrl: string;
  source: SourceInfo;
  renditions: Rendition[];
  runDir: string;
  segmentDurationSeconds: number;
  playlistSize: number;
};

function formatNumber(value: number): string {
  return Number(value.toFixed(3)).toString();
}

function isRtspUrl(value: string): boolean {
  return value.startsWith("rtsp://") || value.startsWith("rtsps://");
}

export function buildFfmpegArgs({
  inputUrl,
  source,
  renditions,
  runDir,
  segmentDurationSeconds,
  playlistSize,
}: FfmpegArgsInput): string[] {
  if (renditions.length === 0) {
    throw new Error("cannot encode without renditions");
  }

  const hasSourceAudio = source.audio !== null;
  const audioInputIndex = hasSourceAudio ? 0 : 1;
  const cleanedRunDir = runDir.replace(/\/+$/, "");

  const args: string[] = [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-nostats",
    "-fflags",
    "+genpts",
  ];
  if (isRtspUrl(inputUrl)) {
    // RTSP's I/O timeout is `-timeout` (microseconds); `-rw_timeout` is not an
    // RTSP demuxer option and makes FFmpeg 8 reject the input.
    args.push(
      "-rtsp_transport",
      "tcp",
      "-timeout",
      String(RTSP_INPUT_TIMEOUT_US),
    );
  }
  args.push("-i", inputUrl);

  if (!hasSourceAudio) {
    // Build a real silent audio input before asplit so every rendition gets
    // its own AAC output stream (FFmpeg rejects reusing one output stream).
    args.push(
      "-f",
      "lavfi",
      "-i",
      "anullsrc=channel_layout=stereo:sample_rate=48000",
    );
  }

  const filters: string[] = [];
  const variantCount = renditions.length;

  if (variantCount > 1) {
    filters.push(
      `[0:v]split=${variantCount}${renditions
        .map((_, index) => `[v${index}]`)
        .join("")}`,
    );
    for (const rendition of renditions) {
      filters.push(
        `[v${rendition.index}]fps=${formatNumber(rendition.fps)},` +
          `scale=${rendition.width}:${rendition.height}:flags=bicubic,` +
          `format=yuv420p,setsar=1[v${rendition.index}out]`,
      );
    }
  } else {
    const rendition = renditions[0]!;
    filters.push(
      `[0:v]fps=${formatNumber(rendition.fps)},` +
        `scale=${rendition.width}:${rendition.height}:flags=bicubic,` +
        `format=yuv420p,setsar=1[v${rendition.index}out]`,
    );
  }

  const audioChain =
    `[${audioInputIndex}:a]aresample=async=1:first_pts=0,` +
    `aformat=channel_layouts=stereo,` +
    `loudnorm=I=-14:TP=-1.5:LRA=11`;
  if (variantCount > 1) {
    filters.push(
      `${audioChain},asplit=${variantCount}${renditions
        .map((rendition) => `[a${rendition.index}]`)
        .join("")}`,
    );
  } else {
    filters.push(`${audioChain}[a${renditions[0]!.index}]`);
  }

  args.push("-filter_complex", filters.join(";"));

  for (const rendition of renditions) {
    args.push(
      "-map",
      `[v${rendition.index}out]`,
      `-c:v:${rendition.index}`,
      "libx264",
      `-preset:v:${rendition.index}`,
      "veryfast",
      `-profile:v:${rendition.index}`,
      "high",
      `-level:v:${rendition.index}`,
      String(rendition.level),
      `-pix_fmt:v:${rendition.index}`,
      "yuv420p",
      `-b:v:${rendition.index}`,
      `${rendition.videoBitrateKbps}k`,
      `-maxrate:v:${rendition.index}`,
      `${rendition.maxRateKbps}k`,
      `-bufsize:v:${rendition.index}`,
      `${rendition.bufferSizeKbps}k`,
      `-g:v:${rendition.index}`,
      String(rendition.gopFrames),
      `-keyint_min:v:${rendition.index}`,
      String(rendition.gopFrames),
      `-sc_threshold:v:${rendition.index}`,
      "0",
      `-force_key_frames:v:${rendition.index}`,
      `expr:gte(t,n_forced*${formatNumber(segmentDurationSeconds)})`,
    );
  }

  for (const rendition of renditions) {
    args.push(
      "-map",
      `[a${rendition.index}]`,
      `-c:a:${rendition.index}`,
      "aac",
      `-b:a:${rendition.index}`,
      `${rendition.audioBitrateKbps}k`,
      `-ac:a:${rendition.index}`,
      "2",
      `-ar:a:${rendition.index}`,
      "48000",
    );
  }

  if (!hasSourceAudio) {
    args.push("-shortest");
  }

  args.push(
    "-progress",
    "pipe:1",
    "-f",
    "hls",
    "-hls_time",
    formatNumber(segmentDurationSeconds),
    "-hls_list_size",
    String(playlistSize),
    "-hls_flags",
    "independent_segments+temp_file",
    "-hls_segment_type",
    "fmp4",
    "-hls_fmp4_init_filename",
    "init.mp4",
    "-hls_segment_filename",
    `${cleanedRunDir}/%v/seg_%06d.m4s`,
    "-var_stream_map",
    renditions
      .map((rendition) => `v:${rendition.index},a:${rendition.index}`)
      .join(" "),
    `${cleanedRunDir}/%v/index.m3u8`,
  );

  return args;
}
