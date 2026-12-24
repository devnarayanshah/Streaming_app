import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RUN_DIR_RE = /^[1-9][0-9]{0,5}$/;
const VARIANT_DIR_RE = /^[0-9]{1,3}$/;
const SEGMENT_FILE_RE = /^seg_(\d+)\.m4s$/;

export const MAX_WORKER_RUN = 999_999;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function sessionDir(hlsRoot: string, sessionId: string): string {
  if (!isUuid(sessionId)) throw new Error("invalid session id");
  return resolve(hlsRoot, sessionId);
}

export function runDir(hlsRoot: string, sessionId: string, run: number): string {
  if (!Number.isInteger(run) || run < 1 || run > MAX_WORKER_RUN) {
    throw new Error("invalid worker run");
  }
  return join(sessionDir(hlsRoot, sessionId), String(run));
}

export function variantDir(
  hlsRoot: string,
  sessionId: string,
  run: number,
  variantIndex: number,
): string {
  if (!Number.isInteger(variantIndex) || variantIndex < 0 || variantIndex > 999) {
    throw new Error("invalid variant index");
  }
  return join(runDir(hlsRoot, sessionId, run), String(variantIndex));
}

export function masterPlaylistPath(hlsRoot: string, sessionId: string): string {
  return join(sessionDir(hlsRoot, sessionId), "master.m3u8");
}

export async function ensureSessionRunDirs({
  hlsRoot,
  sessionId,
  run,
  variantCount,
}: {
  hlsRoot: string;
  sessionId: string;
  run: number;
  variantCount: number;
}): Promise<{ sessionDir: string; runDir: string; variantDirs: string[] }> {
  if (!Number.isInteger(variantCount) || variantCount < 1 || variantCount > 1000) {
    throw new Error("invalid variant count");
  }
  const sDir = sessionDir(hlsRoot, sessionId);
  const rDir = runDir(hlsRoot, sessionId, run);
  const variantDirs: string[] = [];
  await mkdir(rDir, { recursive: true });
  for (let index = 0; index < variantCount; index += 1) {
    const vDir = variantDir(hlsRoot, sessionId, run, index);
    await mkdir(vDir, { recursive: true });
    variantDirs.push(vDir);
  }
  return { sessionDir: sDir, runDir: rDir, variantDirs };
}

export type RunDirectory = {
  run: number;
  path: string;
  mtimeMs: number;
};

export async function listRunDirs(dir: string): Promise<RunDirectory[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  }

  const runs: RunDirectory[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !RUN_DIR_RE.test(entry.name)) continue;
    const run = Number(entry.name);
    if (!Number.isSafeInteger(run) || run < 1 || run > MAX_WORKER_RUN) continue;
    const path = join(dir, entry.name);
    try {
      const info = await stat(path);
      runs.push({ run, path, mtimeMs: info.mtimeMs });
    } catch (error) {
      if (isErrno(error, "ENOENT")) continue;
      throw error;
    }
  }
  runs.sort((a, b) => a.run - b.run);
  return runs;
}

export async function listVariantDirNames(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory() && VARIANT_DIR_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => Number(a) - Number(b));
}

export function parseSegmentIndex(fileName: string): number | null {
  const match = SEGMENT_FILE_RE.exec(fileName);
  if (!match?.[1]) return null;
  const index = Number(match[1]);
  return Number.isSafeInteger(index) && index >= 0 ? index : null;
}

export async function listDirectory(
  dir: string,
): Promise<Array<{ name: string; path: string; isFile: boolean; isDirectory: boolean; mtimeMs: number }>> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  }

  const result = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    try {
      const info = await stat(path);
      result.push({
        name: entry.name,
        path,
        isFile: entry.isFile(),
        isDirectory: entry.isDirectory(),
        mtimeMs: info.mtimeMs,
      });
    } catch (error) {
      if (isErrno(error, "ENOENT")) continue;
      throw error;
    }
  }
  return result;
}

export async function atomicWriteFile(
  filePath: string,
  data: string | Uint8Array,
): Promise<void> {
  const dir = dirname(filePath);
  const tempPath = join(dir, `.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, data, { flag: "wx" });
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function readTextIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
}

export async function removeRecursive(target: string): Promise<void> {
  await rm(target, { recursive: true, force: true });
}

export async function getFreeDiskBytes(path: string): Promise<number> {
  const info = await statfs(path);
  const bsize = Number(info.bsize);
  const availableBlocks = Number(info.bavail ?? info.bfree);
  const bytes = bsize * availableBlocks;
  return Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
}

export async function newestMtimeMs(root: string): Promise<number> {
  let newest = 0;
  let rootStat;
  try {
    rootStat = await stat(root);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return 0;
    throw error;
  }
  newest = rootStat.mtimeMs;

  const entries = await readdir(root, { withFileTypes: true }).catch((error) => {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  });
  for (const entry of entries) {
    const child = join(root, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, await newestMtimeMs(child));
    } else {
      try {
        const info = await stat(child);
        newest = Math.max(newest, info.mtimeMs);
      } catch (error) {
        if (!isErrno(error, "ENOENT")) throw error;
      }
    }
  }
  return newest;
}

export function isPathInside(root: string, target: string): boolean {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(target);
  return (
    resolvedTarget === resolvedRoot ||
    resolvedTarget.startsWith(`${resolvedRoot}${sep}`)
  );
}

export function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}
