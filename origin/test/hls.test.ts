import { describe, expect, test } from "bun:test";
import {
  cacheControlFor,
  contentTypeFor,
  isSafeFileName,
  parseHlsRequest,
  parseRangeHeader,
  resolveHlsFilePath,
  resolveWorkerHlsFilePath,
  validateMediaPath,
  validateWorkerOutputPath,
} from "../src/hls";

const sessionId = "33333333-3333-4333-8333-333333333333";
const mediaPath = `live/sk_live_${"a".repeat(32)}`;

describe("parseHlsRequest", () => {
  test("parses a session-scoped playlist request", () => {
    expect(parseHlsRequest(`/hls/${sessionId}/index.m3u8`)).toEqual({
      sessionId,
      file: "index.m3u8",
    });
    expect(parseHlsRequest(`/hls/${sessionId}/video1_stream.m3u8`)).toEqual({
      sessionId,
      file: "video1_stream.m3u8",
    });
  });

  test("parses worker master and nested attempt playlist paths", () => {
    expect(parseHlsRequest(`/hls/${sessionId}/master.m3u8`)).toEqual({
      sessionId,
      file: "master.m3u8",
    });
    expect(parseHlsRequest(`/hls/${sessionId}/2/0/index.m3u8`)).toEqual({
      sessionId,
      file: "2/0/index.m3u8",
    });
    expect(parseHlsRequest(`/hls/${sessionId}/2/0/seg_000001.m4s`)).toEqual({
      sessionId,
      file: "2/0/seg_000001.m4s",
    });
  });

  test("rejects wrong namespaces, invalid UUIDs, and unsafe file names", () => {
    expect(parseHlsRequest(`/other/${sessionId}/index.m3u8`)).toBeNull();
    expect(parseHlsRequest(`/hls/not-a-uuid/index.m3u8`)).toBeNull();
    expect(parseHlsRequest(`/hls/${sessionId}/../index.m3u8`)).toBeNull();
    expect(parseHlsRequest(`/hls/${sessionId}/index.m3u8/extra`)).toBeNull();
    expect(parseHlsRequest(`/hls/${sessionId}/0/0/index.m3u8`)).toBeNull();
    expect(parseHlsRequest(`/hls/${sessionId}/1/0/../../index.m3u8`)).toBeNull();
    expect(parseHlsRequest(`/hls/${sessionId}/1/0/notes.txt`)).toBeNull();
    expect(parseHlsRequest(`/hls/${sessionId}/.env`)).toBeNull();
    expect(parseHlsRequest(`/hls/${sessionId}/notes.txt`)).toBeNull();
    expect(parseHlsRequest(`/hls/${sessionId}/..%2findex.m3u8`)).toBeNull();
  });
});

describe("file and media path validation", () => {
  test("allows only known HLS file names and extensions", () => {
    expect(isSafeFileName("index.m3u8")).toBe(true);
    expect(isSafeFileName("audio2_stream.m3u8")).toBe(true);
    expect(isSafeFileName("abc_video1_seg0.mp4")).toBe(true);
    expect(isSafeFileName("seg_0001.m4s")).toBe(true);
    expect(isSafeFileName("segment.ts")).toBe(true);
    expect(isSafeFileName("a..b.mp4")).toBe(false);
    expect(isSafeFileName(".hidden.mp4")).toBe(false);
    expect(isSafeFileName("file.exe")).toBe(false);
    expect(isSafeFileName("dir/file.mp4")).toBe(false);
    expect(isSafeFileName("")).toBe(false);
  });

  test("validates internal MediaMTX paths", () => {
    expect(validateMediaPath(mediaPath)).toBe(mediaPath);
    expect(validateMediaPath("live/short")).toBeNull();
    expect(validateMediaPath("live/../" + "a".repeat(20))).toBeNull();
    expect(validateMediaPath("other/" + "a".repeat(20))).toBeNull();
    expect(validateMediaPath("live/" + "a".repeat(20) + "/extra")).toBeNull();
    expect(validateMediaPath(null)).toBeNull();
  });

  test("validates worker output bindings", () => {
    expect(validateWorkerOutputPath(sessionId, `worker/${sessionId}/1`)).toEqual({
      sessionId,
      run: 1,
    });
    expect(validateWorkerOutputPath(sessionId, `worker/${sessionId}/0`)).toBeNull();
    expect(validateWorkerOutputPath(sessionId, `worker/${sessionId}/../1`)).toBeNull();
    expect(
      validateWorkerOutputPath(
        sessionId,
        "worker/44444444-4444-4444-8444-444444444444/1",
      ),
    ).toBeNull();
    expect(validateWorkerOutputPath(sessionId, mediaPath)).toBeNull();
  });

  test("resolves files under the HLS root only", () => {
    const resolved = resolveHlsFilePath("/hls", mediaPath, "index.m3u8");
    expect(resolved).toBe(`/hls/${mediaPath}/index.m3u8`);
    expect(resolveHlsFilePath("/hls", "../etc", "passwd")).toBeNull();
    expect(resolveHlsFilePath("/hls", mediaPath, "../index.m3u8")).toBeNull();

    expect(resolveWorkerHlsFilePath("/hls", sessionId, "master.m3u8")).toBe(
      `/hls/${sessionId}/master.m3u8`,
    );
    expect(resolveWorkerHlsFilePath("/hls", sessionId, "1/0/index.m3u8")).toBe(
      `/hls/${sessionId}/1/0/index.m3u8`,
    );
    expect(resolveWorkerHlsFilePath("/hls", sessionId, "../live/x.m3u8")).toBeNull();
    expect(resolveWorkerHlsFilePath("/hls", "../etc", "index.m3u8")).toBeNull();
  });
});

describe("response helpers", () => {
  test("maps content types and cache headers", () => {
    expect(contentTypeFor("index.m3u8")).toBe("application/vnd.apple.mpegurl");
    expect(contentTypeFor("seg.mp4")).toBe("video/mp4");
    expect(contentTypeFor("seg.m4s")).toBe("video/iso.segment");
    expect(contentTypeFor("seg.ts")).toBe("video/mp2t");
    expect(cacheControlFor("index.m3u8")).toBe("no-cache, no-store, must-revalidate");
    expect(cacheControlFor("seg.mp4")).toBe("public, max-age=300");
    expect(cacheControlFor("1/0/index.m3u8", { workerOutput: true })).toBe(
      "no-cache, no-store, must-revalidate",
    );
    expect(cacheControlFor("seg.mp4", { workerOutput: true })).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(cacheControlFor("index.m3u8", { authenticated: true })).toBe(
      "no-cache, no-store, must-revalidate",
    );
    expect(cacheControlFor("seg.mp4", { authenticated: true })).toBe(
      "private, max-age=300",
    );
    expect(
      cacheControlFor("seg.mp4", { workerOutput: true, authenticated: true }),
    ).toBe("private, max-age=31536000, immutable");
  });
});

describe("parseRangeHeader", () => {
  test("handles absent, open-ended, suffix, and clamped ranges", () => {
    expect(parseRangeHeader(null, 100)).toBeNull();
    expect(parseRangeHeader("bytes=0-9", 100)).toEqual({ start: 0, end: 9 });
    expect(parseRangeHeader("bytes=10-", 100)).toEqual({ start: 10, end: 99 });
    expect(parseRangeHeader("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRangeHeader("bytes=0-200", 100)).toEqual({ start: 0, end: 99 });
    expect(parseRangeHeader("bytes=-200", 100)).toEqual({ start: 0, end: 99 });
  });

  test("rejects malformed or unsatisfiable ranges", () => {
    expect(parseRangeHeader("bytes=100-", 100)).toBe("invalid");
    expect(parseRangeHeader("bytes=5-3", 100)).toBe("invalid");
    expect(parseRangeHeader("bytes=0-1,3-4", 100)).toBe("invalid");
    expect(parseRangeHeader("items=0-1", 100)).toBe("invalid");
    expect(parseRangeHeader("bytes=-0", 100)).toBe("invalid");
    expect(parseRangeHeader("bytes=0-1", 0)).toBe("invalid");
    expect(parseRangeHeader("bytes=a-b", 100)).toBe("invalid");
  });
});
