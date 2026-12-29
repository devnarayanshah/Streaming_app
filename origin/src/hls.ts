import { resolve, sep } from "node:path";

export const SESSION_MEDIA_KEY_PREFIX = "hls:session:";
export const SESSION_OUTPUT_KEY_PREFIX = "hls:output:";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MEDIA_PATH_RE = /^live\/[A-Za-z0-9_-]{16,128}$/;
const RUN_RE = /^[1-9][0-9]{0,5}$/;
const VARIANT_RE = /^[0-9]{1,3}$/;
const ALLOWED_EXTENSIONS = new Set([".m3u8", ".mp4", ".m4s", ".ts"]);

export function sessionMediaKey(sessionId: string): string {
  return `${SESSION_MEDIA_KEY_PREFIX}${sessionId}`;
}

export function sessionOutputKey(sessionId: string): string {
  return `${SESSION_OUTPUT_KEY_PREFIX}${sessionId}`;
}

export type HlsRequest = {
  sessionId: string;
  file: string;
};

export function parseHlsRequest(pathname: string): HlsRequest | null {
  if (!pathname.startsWith("/hls/")) return null;
  const segments = pathname.slice("/hls/".length).split("/");
  if (segments.length < 2 || segments.length > 4) return null;

  const [sessionId, ...rest] = segments;
  if (!sessionId || rest.length === 0) return null;
  if (!UUID_RE.test(sessionId)) return null;

  if (rest.length === 1) {
    const [file] = rest;
    if (!file || !isSafeFileName(file)) return null;
    return { sessionId, file };
  }

  if (rest.length !== 3) return null;
  const [run, variant, file] = rest;
  if (!run || !variant || !file) return null;
  if (!RUN_RE.test(run) || !VARIANT_RE.test(variant)) return null;
  if (!isSafeFileName(file)) return null;
  return { sessionId, file: `${run}/${variant}/${file}` };
}

export function isSafeFileName(file: string): boolean {
  if (!FILE_RE.test(file)) return false;
  if (file.includes("..")) return false;
  const dot = file.lastIndexOf(".");
  if (dot <= 0) return false;
  return ALLOWED_EXTENSIONS.has(file.slice(dot).toLowerCase());
}

export function isSafeNestedFilePath(file: string): boolean {
  const segments = file.split("/");
  if (segments.length === 1) {
    const [single] = segments;
    return Boolean(single && isSafeFileName(single));
  }
  if (segments.length !== 3) return false;
  const [run, variant, leaf] = segments;
  if (!run || !variant || !leaf) return false;
  if (!RUN_RE.test(run) || !VARIANT_RE.test(variant)) return false;
  return isSafeFileName(leaf);
}

export function workerRunFromFilePath(file: string): number | null {
  const segments = file.split("/");
  if (segments.length !== 3) return null;
  const [run, variant, leaf] = segments;
  if (!run || !variant || !leaf) return null;
  if (!RUN_RE.test(run) || !VARIANT_RE.test(variant)) return null;
  if (!isSafeFileName(leaf)) return null;
  const value = Number(run);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

export function extractMasterRuns(masterText: string): Set<number> {
  const runs = new Set<number>();
  for (const rawLine of masterText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^([1-9][0-9]{0,5})\/([0-9]{1,3})\/index\.m3u8$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const run = Number(match[1]);
    if (Number.isSafeInteger(run) && run >= 1) runs.add(run);
  }
  return runs;
}

export function validateMediaPath(value: string | null): string | null {
  if (!value) return null;
  return MEDIA_PATH_RE.test(value) ? value : null;
}

export type WorkerOutputPath = {
  sessionId: string;
  run: number;
};

export function validateWorkerOutputPath(
  sessionId: string,
  value: string | null,
): WorkerOutputPath | null {
  if (!value || !UUID_RE.test(sessionId)) return null;
  const prefix = `worker/${sessionId}/`;
  if (!value.startsWith(prefix)) return null;
  const runPart = value.slice(prefix.length);
  if (!RUN_RE.test(runPart)) return null;
  const run = Number(runPart);
  if (!Number.isSafeInteger(run) || run < 1) return null;
  return { sessionId, run };
}

export function resolveHlsFilePath(
  hlsRoot: string,
  mediaPath: string,
  file: string,
): string | null {
  if (validateMediaPath(mediaPath) === null) return null;
  if (!isSafeFileName(file)) return null;

  const root = resolve(hlsRoot);
  const target = resolve(root, mediaPath, file);
  if (!target.startsWith(`${root}${sep}`)) return null;
  return target;
}

export function resolveWorkerHlsFilePath(
  hlsRoot: string,
  sessionId: string,
  file: string,
): string | null {
  if (!UUID_RE.test(sessionId)) return null;
  if (!isSafeNestedFilePath(file)) return null;

  const root = resolve(hlsRoot);
  const target = resolve(root, sessionId, file);
  if (!target.startsWith(`${root}${sep}`)) return null;
  return target;
}

export function contentTypeFor(file: string): string {
  const lower = file.toLowerCase();
  if (lower.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
  if (lower.endsWith(".m4s")) return "video/iso.segment";
  if (lower.endsWith(".ts")) return "video/mp2t";
  if (lower.endsWith(".mp4")) return "video/mp4";
  return "application/octet-stream";
}

export function cacheControlFor(
  file: string,
  options: { workerOutput?: boolean; authenticated?: boolean } = {},
): string {
  if (file.toLowerCase().endsWith(".m3u8")) {
    return "no-cache, no-store, must-revalidate";
  }
  // Cookie-authorized media must not be stored in shared caches that ignore
  // cookies in their key; browser-private caching still works.
  const visibility = options.authenticated ? "private" : "public";
  if (options.workerOutput) {
    return `${visibility}, max-age=31536000, immutable`;
  }
  return `${visibility}, max-age=300`;
}

export type ByteRange = {
  start: number;
  end: number;
};

export function parseRangeHeader(
  header: string | null,
  size: number,
): ByteRange | "invalid" | null {
  if (header === null) return null;
  const match = /^bytes=(.+)$/.exec(header.trim());
  if (!match?.[1]) return "invalid";

  const spec = match[1].trim();
  if (spec.includes(",")) return "invalid";

  const parts = spec.split("-");
  if (parts.length !== 2) return "invalid";
  const [startPart, endPart] = parts;
  if (startPart === undefined || endPart === undefined) return "invalid";

  if (size <= 0) return "invalid";

  if (startPart === "") {
    if (endPart === "" || !/^\d+$/.test(endPart)) return "invalid";
    const suffix = Number(endPart);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }

  if (!/^\d+$/.test(startPart)) return "invalid";
  const start = Number(startPart);
  if (!Number.isSafeInteger(start) || start >= size) return "invalid";

  if (endPart === "") {
    return { start, end: size - 1 };
  }

  if (!/^\d+$/.test(endPart)) return "invalid";
  const requestedEnd = Number(endPart);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) return "invalid";
  return { start, end: Math.min(requestedEnd, size - 1) };
}
