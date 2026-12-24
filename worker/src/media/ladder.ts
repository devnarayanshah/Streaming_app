export const AUDIO_BITRATE_KBPS = 128;
export const AUDIO_CODEC = "mp4a.40.2";

export type LadderCandidate = {
  label: string;
  width: number;
  height: number;
  fps: number;
  videoBitrateKbps: number;
};

export const LADDER_CANDIDATES: readonly LadderCandidate[] = [
  { label: "1080p", width: 1920, height: 1080, fps: 60, videoBitrateKbps: 6000 },
  { label: "720p", width: 1280, height: 720, fps: 60, videoBitrateKbps: 3000 },
  { label: "480p", width: 854, height: 480, fps: 30, videoBitrateKbps: 1500 },
  { label: "360p", width: 640, height: 360, fps: 30, videoBitrateKbps: 800 },
];

export type Rendition = {
  index: number;
  name: string;
  width: number;
  height: number;
  fps: number;
  videoBitrateKbps: number;
  audioBitrateKbps: number;
  maxRateKbps: number;
  bufferSizeKbps: number;
  gopFrames: number;
  level: number;
  avcCodec: string;
  audioCodec: string;
  codecs: string;
  bandwidth: number;
  averageBandwidth: number;
  resolution: string;
};

export type LadderSource = {
  width: number;
  height: number;
  fps: number;
};

type LevelLimit = {
  level: number;
  maxFrameSize: number;
  maxMacroblocksPerSecond: number;
  maxBitrateKbps: number;
};

// Common H.264 High profile levels. Derived from macroblock size/rate and
// peak video bitrate so the manifest CODECS string and `-level` agree.
const LEVELS: readonly LevelLimit[] = [
  { level: 30, maxFrameSize: 1620, maxMacroblocksPerSecond: 40_500, maxBitrateKbps: 12_500 },
  { level: 31, maxFrameSize: 5120, maxMacroblocksPerSecond: 108_000, maxBitrateKbps: 17_500 },
  { level: 32, maxFrameSize: 5120, maxMacroblocksPerSecond: 216_000, maxBitrateKbps: 20_000 },
  { level: 40, maxFrameSize: 8192, maxMacroblocksPerSecond: 245_760, maxBitrateKbps: 25_000 },
  { level: 41, maxFrameSize: 8192, maxMacroblocksPerSecond: 245_760, maxBitrateKbps: 62_500 },
  { level: 42, maxFrameSize: 8704, maxMacroblocksPerSecond: 522_240, maxBitrateKbps: 62_500 },
];

function evenFloor(value: number): number {
  return Math.max(2, 2 * Math.floor(value / 2));
}

function evenRound(value: number): number {
  return Math.max(2, 2 * Math.round(value / 2));
}

function roundFps(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function computeH264Level(
  width: number,
  height: number,
  fps: number,
  maxBitrateKbps: number,
): number {
  const frameSize = Math.ceil(width / 16) * Math.ceil(height / 16);
  const macroblocksPerSecond = frameSize * fps;
  for (const limit of LEVELS) {
    if (
      frameSize <= limit.maxFrameSize &&
      macroblocksPerSecond <= limit.maxMacroblocksPerSecond &&
      maxBitrateKbps <= limit.maxBitrateKbps
    ) {
      return limit.level;
    }
  }
  return 42;
}

function codecsForLevel(level: number): string {
  const levelIdc = level.toString(16).padStart(2, "0");
  return `avc1.6400${levelIdc},${AUDIO_CODEC}`;
}

export function buildLadder(
  source: LadderSource,
  options: { segmentDurationSeconds?: number } = {},
): Rendition[] {
  if (
    !Number.isFinite(source.width) ||
    !Number.isFinite(source.height) ||
    !Number.isFinite(source.fps) ||
    source.width < 2 ||
    source.height < 2 ||
    source.fps <= 0
  ) {
    throw new Error("invalid source dimensions or frame rate");
  }

  const segmentDurationSeconds = options.segmentDurationSeconds ?? 2;
  const portrait = source.height > source.width;
  const sourceEvenWidth = evenFloor(source.width);
  const sourceEvenHeight = evenFloor(source.height);

  type Scaled = {
    candidate: LadderCandidate;
    width: number;
    height: number;
    fps: number;
    totalBitrateKbps: number;
  };

  const byKey = new Map<string, Scaled>();
  for (const candidate of LADDER_CANDIDATES) {
    const boxWidth = portrait ? candidate.height : candidate.width;
    const boxHeight = portrait ? candidate.width : candidate.height;

    // Fit the source aspect ratio inside the candidate's box without ever
    // upscaling: source dimensions cap both axes.
    const scale = Math.min(1, boxWidth / source.width, boxHeight / source.height);
    const width = Math.min(
      evenRound(source.width * scale),
      sourceEvenWidth,
      evenFloor(boxWidth),
    );
    const height = Math.min(
      evenRound(source.height * scale),
      sourceEvenHeight,
      evenFloor(boxHeight),
    );
    const fps = roundFps(Math.min(candidate.fps, source.fps));
    const key = `${width}x${height}@${fps}`;
    const totalBitrateKbps = candidate.videoBitrateKbps + AUDIO_BITRATE_KBPS;
    const existing = byKey.get(key);
    if (!existing || totalBitrateKbps < existing.totalBitrateKbps) {
      byKey.set(key, { candidate, width, height, fps, totalBitrateKbps });
    }
  }

  const ordered = [...byKey.values()].sort((a, b) => {
    const area = b.width * b.height - a.width * a.height;
    if (area !== 0) return area;
    if (b.fps !== a.fps) return b.fps - a.fps;
    return b.totalBitrateKbps - a.totalBitrateKbps;
  });

  return ordered.map((entry, index) => {
    const videoBitrateKbps = entry.candidate.videoBitrateKbps;
    const maxRateKbps = Math.round(videoBitrateKbps * 1.1);
    const bufferSizeKbps = videoBitrateKbps * 2;
    const level = computeH264Level(
      entry.width,
      entry.height,
      entry.fps,
      videoBitrateKbps,
    );
    const avcCodec = `avc1.6400${level.toString(16).padStart(2, "0")}`;
    const gopFrames = Math.max(
      1,
      Math.round(entry.fps * segmentDurationSeconds),
    );
    return {
      index,
      name: `${entry.candidate.label}${Math.round(entry.fps)}`,
      width: entry.width,
      height: entry.height,
      fps: entry.fps,
      videoBitrateKbps,
      audioBitrateKbps: AUDIO_BITRATE_KBPS,
      maxRateKbps,
      bufferSizeKbps,
      gopFrames,
      level,
      avcCodec,
      audioCodec: AUDIO_CODEC,
      codecs: codecsForLevel(level),
      bandwidth: (maxRateKbps + AUDIO_BITRATE_KBPS) * 1000,
      averageBandwidth: (videoBitrateKbps + AUDIO_BITRATE_KBPS) * 1000,
      resolution: `${entry.width}x${entry.height}`,
    };
  });
}
