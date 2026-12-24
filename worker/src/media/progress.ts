export type FfmpegProgressSnapshot = {
  frame: number | null;
  fps: number | null;
  bitrateKbps: number | null;
  totalSizeBytes: number | null;
  outTimeMs: number | null;
  dupFrames: number | null;
  dropFrames: number | null;
  speed: number | null;
  progress: "continue" | "end";
};

function parseNumeric(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "N/A") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseBitrate(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  const match = /^([0-9]+(?:\.[0-9]+)?)kbits\/s$/i.exec(trimmed);
  if (!match?.[1]) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseSpeed(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim().replace(/x$/i, "");
  if (trimmed === "" || trimmed === "N/A") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseTime(value: string | undefined): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  const match = /^(\d+):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const fraction = match[4] ? Number(`0.${match[4]}`) : 0;
  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    !Number.isFinite(seconds) ||
    !Number.isFinite(fraction)
  ) {
    return null;
  }
  return Math.round((hours * 3600 + minutes * 60 + seconds + fraction) * 1000);
}

export function parseProgressBlock(
  block: Record<string, string>,
): FfmpegProgressSnapshot | null {
  const progress = block.progress;
  if (progress !== "continue" && progress !== "end") return null;

  const outTimeUs = parseNumeric(block.out_time_us);
  const outTimeMs =
    block.out_time !== undefined
      ? parseTime(block.out_time)
      : outTimeUs !== null
        ? Math.round(outTimeUs / 1000)
        : null;

  return {
    frame: parseNumeric(block.frame),
    fps: parseNumeric(block.fps),
    bitrateKbps: parseBitrate(block.bitrate),
    totalSizeBytes: parseNumeric(block.total_size),
    outTimeMs,
    dupFrames: parseNumeric(block.dup_frames),
    dropFrames: parseNumeric(block.drop_frames),
    speed: parseSpeed(block.speed),
    progress,
  };
}

// FFmpeg `-progress pipe:1` emits key=value lines and terminates each block
// with `progress=continue|end`. Chunks may split lines arbitrarily.
export class FfmpegProgressParser {
  private partialLine = "";
  private block: Record<string, string> = {};

  push(chunk: string): FfmpegProgressSnapshot[] {
    const snapshots: FfmpegProgressSnapshot[] = [];
    const lines = (this.partialLine + chunk).split(/\r?\n/);
    this.partialLine = lines.pop() ?? "";

    for (const rawLine of lines) {
      this.consumeLine(rawLine, snapshots);
    }
    return snapshots;
  }

  flush(): FfmpegProgressSnapshot[] {
    const snapshots: FfmpegProgressSnapshot[] = [];
    if (this.partialLine.length > 0) {
      this.consumeLine(this.partialLine, snapshots);
      this.partialLine = "";
    }
    return snapshots;
  }

  private consumeLine(line: string, snapshots: FfmpegProgressSnapshot[]): void {
    const trimmed = line.trim();
    if (trimmed === "") return;

    const separator = trimmed.indexOf("=");
    if (separator <= 0) return;
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim();
    this.block[key] = value;

    if (key === "progress") {
      const snapshot = parseProgressBlock(this.block);
      this.block = {};
      if (snapshot) snapshots.push(snapshot);
    }
  }
}
