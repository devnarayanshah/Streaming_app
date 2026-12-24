import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  atomicWriteFile,
  ensureSessionRunDirs,
  getFreeDiskBytes,
  isErrno,
  isPathInside,
  isUuid,
  listDirectory,
  listRunDirs,
  listVariantDirNames,
  masterPlaylistPath,
  newestMtimeMs,
  parseSegmentIndex,
  pathExists,
  readTextIfExists,
  removeRecursive,
  runDir,
  sessionDir,
  variantDir,
} from "../src/media/files";
import { cleanupTempDir, makeTempDir } from "./helpers";

const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe("worker output paths", () => {
  test("validate UUIDs, session/run/variant paths", () => {
    expect(isUuid(sessionId)).toBe(true);
    expect(isUuid("../escape")).toBe(false);
    expect(sessionDir("/hls", sessionId)).toBe(`/hls/${sessionId}`);
    expect(() => sessionDir("/hls", "../escape")).toThrow();
    expect(runDir("/hls", sessionId, 2)).toBe(`/hls/${sessionId}/2`);
    expect(() => runDir("/hls", sessionId, 0)).toThrow();
    expect(variantDir("/hls", sessionId, 2, 3)).toBe(`/hls/${sessionId}/2/3`);
    expect(() => variantDir("/hls", sessionId, 2, 1000)).toThrow();
    expect(masterPlaylistPath("/hls", sessionId)).toBe(
      `/hls/${sessionId}/master.m3u8`,
    );
  });

  test("creates session, run, and variant directories", async () => {
    const root = await makeTempDir();
    try {
      const created = await ensureSessionRunDirs({
        hlsRoot: root,
        sessionId,
        run: 2,
        variantCount: 3,
      });
      expect(created.sessionDir).toBe(join(root, sessionId));
      expect(created.runDir).toBe(join(root, sessionId, "2"));
      expect(created.variantDirs).toEqual([
        join(root, sessionId, "2", "0"),
        join(root, sessionId, "2", "1"),
        join(root, sessionId, "2", "2"),
      ]);
      for (const dir of created.variantDirs) {
        expect(await pathExists(dir)).toBe(true);
      }
      expect(await listVariantDirNames(created.runDir)).toEqual(["0", "1", "2"]);
    } finally {
      await cleanupTempDir(root);
    }
  });

  test("lists numbered run directories in numeric order", async () => {
    const root = await makeTempDir();
    try {
      await ensureSessionRunDirs({
        hlsRoot: root,
        sessionId,
        run: 10,
        variantCount: 1,
      });
      await ensureSessionRunDirs({
        hlsRoot: root,
        sessionId,
        run: 2,
        variantCount: 1,
      });
      await ensureSessionRunDirs({
        hlsRoot: root,
        sessionId,
        run: 1,
        variantCount: 1,
      });
      const otherDir = join(root, sessionId, "not-a-run");
      await ensureSessionRunDirs({
        hlsRoot: root,
        sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        run: 99,
        variantCount: 1,
      });
      await mkdir(otherDir, { recursive: true });
      await Bun.write(join(otherDir, "file.txt"), "x");

      const runs = await listRunDirs(join(root, sessionId));
      expect(runs.map((run) => run.run)).toEqual([1, 2, 10]);
      expect(await listRunDirs(join(root, "missing"))).toEqual([]);
    } finally {
      await cleanupTempDir(root);
    }
  });

  test("writes files atomically and reads optional text", async () => {
    const root = await makeTempDir();
    try {
      const target = join(root, "master.m3u8");
      await atomicWriteFile(target, "first\n");
      expect(await readTextIfExists(target)).toBe("first\n");
      await atomicWriteFile(target, "second\n");
      expect(await readTextIfExists(target)).toBe("second\n");
      expect(await readTextIfExists(join(root, "missing.m3u8"))).toBeNull();

      const entries = await listDirectory(root);
      expect(entries.map((entry) => entry.name)).toEqual(["master.m3u8"]);
    } finally {
      await cleanupTempDir(root);
    }
  });

  test("parses segment indexes and measures disk/newest mtime", async () => {
    expect(parseSegmentIndex("seg_000001.m4s")).toBe(1);
    expect(parseSegmentIndex("seg_12.m4s")).toBe(12);
    expect(parseSegmentIndex("seg_.m4s")).toBeNull();
    expect(parseSegmentIndex("init_0.mp4")).toBeNull();

    const root = await makeTempDir();
    try {
      expect(await getFreeDiskBytes(root)).toBeGreaterThan(0);
      expect(await newestMtimeMs(root)).toBeGreaterThan(0);
      expect(await newestMtimeMs(join(root, "missing"))).toBe(0);
      await Bun.write(join(root, "a.txt"), "a");
      expect(await pathExists(join(root, "a.txt"))).toBe(true);
      expect(await pathExists(join(root, "missing"))).toBe(false);
      expect(isPathInside(root, join(root, "a.txt"))).toBe(true);
      expect(isPathInside(root, join(root, "..", "a.txt"))).toBe(false);
      await removeRecursive(join(root, "a.txt"));
      expect(await pathExists(join(root, "a.txt"))).toBe(false);
      expect(isErrno(Object.assign(new Error("x"), { code: "ENOENT" }), "ENOENT")).toBe(
        true,
      );
    } finally {
      await cleanupTempDir(root);
    }
  });
});
