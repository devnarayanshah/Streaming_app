import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type Redis from "ioredis";
import {
  SESSION_MEDIA_KEY_PREFIX,
  SESSION_OUTPUT_KEY_PREFIX,
  WORKER_LEASE_KEY_PREFIX,
} from "./bindings";
import type { WorkerConfig } from "./config";
import type { Logger } from "./logger";
import {
  getFreeDiskBytes,
  isErrno,
  isUuid,
  listDirectory,
  listRunDirs,
  listVariantDirNames,
  newestMtimeMs,
  parseSegmentIndex,
  removeRecursive,
} from "./media/files";
import { extractReferencedRuns, parseVariantPlaylist } from "./media/playlist";

export type SweeperConfig = Pick<
  WorkerConfig,
  | "hlsRoot"
  | "hlsRetentionSegments"
  | "attemptRetentionMs"
  | "sessionRetentionMs"
  | "tempFileMaxAgeMs"
  | "minFreeDiskBytes"
  | "sweeperIntervalMs"
>;

export type SweeperRedis = Pick<Redis, "scan">;

export type SweepSummary = {
  aggressive: boolean;
  freeBytesBefore: number;
  freeBytesAfter: number;
  activeSessions: number;
  deletedSegments: number;
  deletedTempFiles: number;
  deletedRuns: number;
  deletedSessions: number;
};

export type OutputSweeperOptions = {
  redis: SweeperRedis;
  config: SweeperConfig;
  log?: Logger;
  now?: () => number;
  freeDiskBytes?: (path: string) => Promise<number>;
};

const SCAN_COUNT = 200;

async function scanKeys(redis: SweeperRedis, pattern: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor = "0";
  do {
    const [nextCursor, batch] = await redis.scan(
      cursor,
      "MATCH",
      pattern,
      "COUNT",
      SCAN_COUNT,
    );
    for (const key of batch) keys.push(String(key));
    cursor = String(nextCursor);
  } while (cursor !== "0");
  return keys;
}

export class OutputSweeper {
  private timer: ReturnType<typeof setInterval> | null = null;
  private currentTick: Promise<unknown> | null = null;
  private readonly now: () => number;
  private readonly freeDiskBytes: (path: string) => Promise<number>;

  constructor(private readonly options: OutputSweeperOptions) {
    this.now = options.now ?? Date.now;
    this.freeDiskBytes = options.freeDiskBytes ?? getFreeDiskBytes;
  }

  private log(message: string, meta: Record<string, unknown>): void {
    this.options.log?.info(message, meta);
  }

  async listActiveSessions(): Promise<Set<string>> {
    const active = new Set<string>();
    const prefixes = [
      SESSION_MEDIA_KEY_PREFIX,
      SESSION_OUTPUT_KEY_PREFIX,
      WORKER_LEASE_KEY_PREFIX,
    ];
    for (const prefix of prefixes) {
      const keys = await scanKeys(this.options.redis, `${prefix}*`);
      for (const key of keys) {
        const sessionId = key.slice(prefix.length);
        if (isUuid(sessionId)) active.add(sessionId);
      }
    }
    return active;
  }

  async sweepOnce(options: { aggressive?: boolean } = {}): Promise<SweepSummary> {
    const config = this.options.config;
    const hlsRoot = config.hlsRoot;
    await mkdir(hlsRoot, { recursive: true });

    const before = await this.freeDiskBytes(hlsRoot);
    const aggressive =
      options.aggressive ?? before < config.minFreeDiskBytes;
    const summary: SweepSummary = {
      aggressive,
      freeBytesBefore: before,
      freeBytesAfter: before,
      activeSessions: 0,
      deletedSegments: 0,
      deletedTempFiles: 0,
      deletedRuns: 0,
      deletedSessions: 0,
    };

    // If Redis is unavailable, abort before touching any live data: without
    // the active binding/lease set we cannot tell active sessions from
    // orphaned ones.
    const activeSessions = await this.listActiveSessions();
    summary.activeSessions = activeSessions.size;
    const now = this.now();

    let entries;
    try {
      entries = await listDirectory(hlsRoot);
    } catch (error) {
      if (isErrno(error, "ENOENT")) return summary;
      throw error;
    }

    for (const entry of entries) {
      if (!entry.isDirectory || !isUuid(entry.name)) continue;
      const sessionPath = entry.path;
      const isActive = activeSessions.has(entry.name);

      if (isActive) {
        await this.sweepActiveSession(
          sessionPath,
          aggressive,
          summary,
          now,
        );
        continue;
      }

      const newest = await newestMtimeMs(sessionPath);
      const expired =
        aggressive || now - newest >= config.sessionRetentionMs;
      if (expired) {
        await removeRecursive(sessionPath);
        summary.deletedSessions += 1;
      } else {
        summary.deletedTempFiles += await this.sweepTempFiles(
          sessionPath,
          config.tempFileMaxAgeMs,
          now,
          0,
        );
      }
    }

    summary.freeBytesAfter = await this.freeDiskBytes(hlsRoot).catch(() => before);
    return summary;
  }

  private async sweepActiveSession(
    sessionPath: string,
    aggressive: boolean,
    summary: SweepSummary,
    now: number,
  ): Promise<void> {
    summary.deletedTempFiles += await this.sweepTempFiles(
      sessionPath,
      this.options.config.tempFileMaxAgeMs,
      now,
      0,
    );

    const runs = await listRunDirs(sessionPath);
    if (runs.length === 0) return;
    const maxRun = runs[runs.length - 1]!.run;

    const masterRuns = await this.readMasterRuns(sessionPath);
    const retentionSegments = aggressive
      ? 0
      : this.options.config.hlsRetentionSegments;

    for (const run of runs) {
      const keepAlways = run.run === maxRun || masterRuns.has(run.run);
      if (!keepAlways) {
        const lastActiveAt = await newestMtimeMs(run.path);
        const expired =
          aggressive ||
          now - lastActiveAt >= this.options.config.attemptRetentionMs;
        if (expired) {
          await removeRecursive(run.path);
          summary.deletedRuns += 1;
          continue;
        }
      }
      await this.sweepRun(run.path, retentionSegments, summary);
    }
  }

  private async readMasterRuns(sessionPath: string): Promise<Set<number>> {
    const masterPath = join(sessionPath, "master.m3u8");
    try {
      const text = await readFile(masterPath, "utf8");
      return extractReferencedRuns(text);
    } catch (error) {
      if (isErrno(error, "ENOENT")) return new Set();
      this.options.log?.warn("failed to read master playlist during sweep", {
        errorName: error instanceof Error ? error.name : "unknown",
      });
      return new Set();
    }
  }

  private async sweepRun(
    runPath: string,
    retentionSegments: number,
    summary: SweepSummary,
  ): Promise<void> {
    const variantNames = await listVariantDirNames(runPath);
    for (const variantName of variantNames) {
      const vDir = join(runPath, variantName);
      const playlistPath = join(vDir, "index.m3u8");
      let playlistText: string;
      try {
        playlistText = await readFile(playlistPath, "utf8");
      } catch (error) {
        if (isErrno(error, "ENOENT")) continue;
        throw error;
      }
      const playlist = parseVariantPlaylist(playlistText);
      if (!playlist) continue;
      const threshold = playlist.mediaSequence - retentionSegments;

      const files = await listDirectory(vDir);
      for (const file of files) {
        if (!file.isFile) continue;
        const segmentIndex = parseSegmentIndex(file.name);
        if (segmentIndex === null) continue;
        if (segmentIndex >= threshold) continue;
        try {
          await rm(file.path, { force: true });
          summary.deletedSegments += 1;
        } catch (error) {
          if (!isErrno(error, "ENOENT")) throw error;
        }
      }
    }
  }

  private async sweepTempFiles(
    dir: string,
    maxAgeMs: number,
    now: number,
    depth: number,
  ): Promise<number> {
    if (depth > 4) return 0;
    let files;
    try {
      files = await listDirectory(dir);
    } catch (error) {
      if (isErrno(error, "ENOENT")) return 0;
      throw error;
    }
    let deleted = 0;
    for (const entry of files) {
      if (entry.isDirectory) {
        deleted += await this.sweepTempFiles(
          entry.path,
          maxAgeMs,
          now,
          depth + 1,
        );
        continue;
      }
      if (!entry.isFile || !entry.name.endsWith(".tmp")) continue;
      if (now - entry.mtimeMs < maxAgeMs) continue;
      try {
        await rm(entry.path, { force: true });
        deleted += 1;
      } catch (error) {
        if (!isErrno(error, "ENOENT")) throw error;
      }
    }
    return deleted;
  }

  async ensureDiskSpace(): Promise<{ ok: boolean; freeBytes: number }> {
    const config = this.options.config;
    await mkdir(config.hlsRoot, { recursive: true });
    let freeBytes = await this.freeDiskBytes(config.hlsRoot);
    if (freeBytes >= config.minFreeDiskBytes) {
      return { ok: true, freeBytes };
    }

    try {
      const summary = await this.sweepOnce({ aggressive: true });
      this.log("aggressive sweep triggered by low disk", {
        freeBytesBefore: summary.freeBytesBefore,
        freeBytesAfter: summary.freeBytesAfter,
        deletedSegments: summary.deletedSegments,
        deletedRuns: summary.deletedRuns,
        deletedSessions: summary.deletedSessions,
      });
    } catch (error) {
      this.options.log?.warn("aggressive sweep failed", {
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }

    freeBytes = await this.freeDiskBytes(config.hlsRoot);
    return { ok: freeBytes >= config.minFreeDiskBytes, freeBytes };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.options.config.sweeperIntervalMs);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (this.currentTick) return;
    const run = (async () => {
      const summary = await this.sweepOnce();
      const changed =
        summary.deletedSegments > 0 ||
        summary.deletedTempFiles > 0 ||
        summary.deletedRuns > 0 ||
        summary.deletedSessions > 0;
      if (changed || summary.aggressive) {
        this.log("sweeper completed", {
          aggressive: summary.aggressive,
          freeBytes: summary.freeBytesAfter,
          deletedSegments: summary.deletedSegments,
          deletedTempFiles: summary.deletedTempFiles,
          deletedRuns: summary.deletedRuns,
          deletedSessions: summary.deletedSessions,
        });
      }
      if (summary.aggressive) {
        this.options.log?.warn("low disk watermark active during sweep", {
          freeBytes: summary.freeBytesAfter,
          minFreeDiskBytes: this.options.config.minFreeDiskBytes,
        });
      }
    })();
    this.currentTick = run;
    try {
      await run;
    } catch (error) {
      // A failed sweep must never crash the worker or delete live sessions.
      this.options.log?.warn("sweeper tick failed", {
        errorName: error instanceof Error ? error.name : "unknown",
      });
    } finally {
      if (this.currentTick === run) this.currentTick = null;
    }
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.currentTick) {
      await this.currentTick.catch(() => {});
    }
  }
}
