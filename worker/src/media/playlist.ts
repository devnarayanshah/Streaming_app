import type { Rendition } from "./ladder";

const RUN_RE = /^[1-9][0-9]{0,5}$/;
const VARIANT_RE = /^[0-9]{1,3}$/;
const SAFE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ALLOWED_MEDIA_EXTENSIONS = new Set([".m4s", ".mp4", ".ts"]);

export type VariantSegment = {
  uri: string;
  durationSeconds: number;
};

export type VariantPlaylist = {
  mediaSequence: number;
  targetDurationSeconds: number | null;
  mapUri: string | null;
  segments: VariantSegment[];
  hasEndList: boolean;
};

export type VariantRef = Pick<
  Rendition,
  | "index"
  | "bandwidth"
  | "averageBandwidth"
  | "width"
  | "height"
  | "fps"
  | "codecs"
>;

export function isSafeVariantMediaFile(file: string): boolean {
  if (!SAFE_FILE_RE.test(file)) return false;
  if (file.includes("..")) return false;
  const dot = file.lastIndexOf(".");
  if (dot <= 0) return false;
  return ALLOWED_MEDIA_EXTENSIONS.has(file.slice(dot).toLowerCase());
}

function parseMapUri(attributes: string): string | null {
  const match = /(?:^|,)\s*URI="([^"]+)"/.exec(` ${attributes}`) ??
    /(?:^|,)\s*URI=([^,]+)/.exec(` ${attributes}`);
  if (!match?.[1]) return null;
  const uri = match[1].trim();
  return isSafeVariantMediaFile(uri) ? uri : null;
}

function parseIntField(value: string, minimum = 0): number | null {
  if (!/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : null;
}

export function parseVariantPlaylist(text: string): VariantPlaylist | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines[0] !== "#EXTM3U") return null;

  let mediaSequence = 0;
  let targetDurationSeconds: number | null = null;
  let mapUri: string | null = null;
  let hasEndList = false;
  let pendingDuration: number | null = null;
  const segments: VariantSegment[] = [];

  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.startsWith("#")) {
      if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        const value = parseIntField(line.slice("#EXT-X-MEDIA-SEQUENCE:".length));
        if (value === null) return null;
        mediaSequence = value;
      } else if (line.startsWith("#EXT-X-TARGETDURATION:")) {
        const raw = line.slice("#EXT-X-TARGETDURATION:".length);
        const value = parseIntField(raw, 1);
        if (value === null) return null;
        targetDurationSeconds = value;
      } else if (line.startsWith("#EXT-X-MAP:")) {
        const uri = parseMapUri(line.slice("#EXT-X-MAP:".length));
        if (!uri) return null;
        mapUri = uri;
      } else if (line === "#EXT-X-ENDLIST") {
        hasEndList = true;
      } else if (line.startsWith("#EXTINF:")) {
        if (pendingDuration !== null) return null;
        const raw = line.slice("#EXTINF:".length);
        const comma = raw.indexOf(",");
        if (comma <= 0) return null;
        const durationText = raw.slice(0, comma).trim();
        if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(durationText)) return null;
        const value = Number(durationText);
        if (!Number.isFinite(value) || value <= 0) return null;
        pendingDuration = value;
      }
      continue;
    }

    if (!isSafeVariantMediaFile(line)) return null;
    if (pendingDuration === null) return null;
    segments.push({ uri: line, durationSeconds: pendingDuration });
    pendingDuration = null;
  }

  if (pendingDuration !== null) return null;

  return {
    mediaSequence,
    targetDurationSeconds,
    mapUri,
    segments,
    hasEndList,
  };
}

export function isVariantPlaylistPlayable(
  playlist: VariantPlaylist,
  exists: (uri: string) => boolean,
): boolean {
  if (!playlist.mapUri || playlist.segments.length === 0) return false;
  if (!exists(playlist.mapUri)) return false;
  return playlist.segments.every((segment) => exists(segment.uri));
}

export function buildMasterPlaylist({
  run,
  renditions,
  readyVariants,
}: {
  run: number;
  renditions: readonly VariantRef[];
  readyVariants: Iterable<number>;
}): string {
  if (!Number.isInteger(run) || run < 1 || run > 999_999) {
    throw new Error("invalid worker run");
  }
  const ready = new Set(readyVariants);
  const available = renditions
    .filter((rendition) => ready.has(rendition.index))
    .sort((a, b) => a.index - b.index);
  if (available.length === 0) {
    throw new Error("no ready renditions");
  }

  const lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS"];
  for (const rendition of available) {
    lines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${rendition.bandwidth},` +
        `AVERAGE-BANDWIDTH=${rendition.averageBandwidth},` +
        `RESOLUTION=${rendition.width}x${rendition.height},` +
        `FRAME-RATE=${rendition.fps.toFixed(3)},` +
        `CODECS="${rendition.codecs}"`,
    );
    lines.push(`${run}/${rendition.index}/index.m3u8`);
  }
  return `${lines.join("\n")}\n`;
}

export function extractReferencedRuns(masterText: string): Set<number> {
  const runs = new Set<number>();
  for (const rawLine of masterText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /(?:^|\/)([1-9]\d{0,5})\/([0-9]{1,3})\/index\.m3u8$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    if (!VARIANT_RE.test(match[2])) continue;
    const run = Number(match[1]);
    if (Number.isSafeInteger(run) && RUN_RE.test(match[1])) runs.add(run);
  }
  return runs;
}
