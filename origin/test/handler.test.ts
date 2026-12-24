import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHandler } from "../src/handler";
import { createCachedOutputPathLookup } from "../src/mapping";

const sessionId = "33333333-3333-4333-8333-333333333333";
const workerSessionId = "55555555-5555-4555-8555-555555555555";
const transitionSessionId = "66666666-6666-4666-8666-666666666666";
const outputFailureSessionId = "77777777-7777-4777-8777-777777777777";
const bothFailureSessionId = "88888888-8888-4888-8888-888888888888";
const mediaPath = `live/sk_live_${"a".repeat(32)}`;
const playlistBody = "#EXTM3U\n#EXT-X-VERSION:10\n";
const segmentBody = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

let root = "";
let handler: ReturnType<typeof createHandler>;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "streaming-origin-test-"));
  mkdirSync(join(root, mediaPath), { recursive: true });
  writeFileSync(join(root, mediaPath, "index.m3u8"), playlistBody);
  writeFileSync(join(root, mediaPath, "abc_video_seg0.mp4"), segmentBody);

  mkdirSync(join(root, workerSessionId, "2", "0"), { recursive: true });
  writeFileSync(join(root, workerSessionId, "master.m3u8"), playlistBody);
  writeFileSync(join(root, workerSessionId, "2", "0", "index.m3u8"), playlistBody);
  writeFileSync(join(root, workerSessionId, "2", "0", "seg_000000.m4s"), segmentBody);
  writeFileSync(join(root, workerSessionId, "2", "0", "init_0.mp4"), segmentBody);

  mkdirSync(join(root, workerSessionId, "1", "0"), { recursive: true });
  writeFileSync(join(root, workerSessionId, "1", "0", "seg_000000.m4s"), segmentBody);

  mkdirSync(join(root, transitionSessionId, "2", "0"), { recursive: true });
  mkdirSync(join(root, transitionSessionId, "3", "0"), { recursive: true });
  writeFileSync(
    join(root, transitionSessionId, "master.m3u8"),
    "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n3/0/index.m3u8\n",
  );
  writeFileSync(join(root, transitionSessionId, "2", "0", "index.m3u8"), playlistBody);
  writeFileSync(join(root, transitionSessionId, "3", "0", "index.m3u8"), playlistBody);

  handler = createHandler({
    hlsRoot: root,
    corsOrigins: ["https://app.example"],
    async getMediaPath(requestedSessionId) {
      if (
        requestedSessionId === sessionId ||
        requestedSessionId === outputFailureSessionId
      ) {
        return mediaPath;
      }
      if (
        requestedSessionId === "44444444-4444-4444-8444-444444444444" ||
        requestedSessionId === bothFailureSessionId
      ) {
        throw new Error("redis down");
      }
      return null;
    },
    async getOutputPath(requestedSessionId) {
      if (requestedSessionId === workerSessionId) {
        return `worker/${workerSessionId}/2`;
      }
      if (requestedSessionId === transitionSessionId) {
        return `worker/${transitionSessionId}/2`;
      }
      if (
        requestedSessionId === outputFailureSessionId ||
        requestedSessionId === bothFailureSessionId
      ) {
        throw new Error("redis output down");
      }
      return null;
    },
  });
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function hlsRequest(path: string, init: RequestInit = {}) {
  return handler(new Request(`http://origin.test${path}`, init));
}

describe("origin handler", () => {
  test("serves health checks", async () => {
    const response = await handler(new Request("http://origin.test/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(response.headers.get("vary")).toBe("Origin");

    const post = await handler(
      new Request("http://origin.test/health", { method: "POST" }),
    );
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
  });

  test("serves the live playlist with CORS and no-store caching", async () => {
    const response = await hlsRequest(`/hls/${sessionId}/index.m3u8`, {
      headers: { origin: "https://app.example" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
    expect(response.headers.get("cache-control")).toBe("no-cache, no-store, must-revalidate");
    expect(response.headers.get("access-control-allow-origin")).toBe("https://app.example");
    expect(response.headers.get("access-control-allow-credentials")).toBe("true");
    expect(response.headers.get("vary")).toBe("Origin");
    expect(await response.text()).toBe(playlistBody);
  });

  test("omits CORS headers for disallowed origins but keeps Vary: Origin", async () => {
    const response = await hlsRequest(`/hls/${sessionId}/index.m3u8`, {
      headers: { origin: "https://evil.example" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(response.headers.get("vary")).toBe("Origin");

    const noOrigin = await hlsRequest(`/hls/${sessionId}/index.m3u8`);
    expect(noOrigin.headers.get("vary")).toBe("Origin");
  });

  test("answers preflight requests for allowed origins", async () => {
    const response = await hlsRequest(`/hls/${sessionId}/index.m3u8`, {
      method: "OPTIONS",
      headers: {
        origin: "https://app.example",
        "access-control-request-method": "GET",
        "access-control-request-headers": "range",
      },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://app.example");
    expect(response.headers.get("access-control-allow-methods")).toBe("GET, HEAD, OPTIONS");
    expect(response.headers.get("access-control-allow-headers")).toBe("Range, Content-Type");
  });

  test("supports HEAD requests without a body", async () => {
    const response = await hlsRequest(`/hls/${sessionId}/abc_video_seg0.mp4`, {
      method: "HEAD",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe(String(segmentBody.length));
    expect(response.body).toBeNull();
  });

  test("supports single byte ranges and rejects unsatisfiable ones", async () => {
    const partial = await hlsRequest(`/hls/${sessionId}/abc_video_seg0.mp4`, {
      headers: { range: "bytes=2-5" },
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe(`bytes 2-5/${segmentBody.length}`);
    expect(partial.headers.get("content-length")).toBe("4");
    expect(new Uint8Array(await partial.arrayBuffer())).toEqual(new Uint8Array([2, 3, 4, 5]));

    const invalid = await hlsRequest(`/hls/${sessionId}/abc_video_seg0.mp4`, {
      headers: { range: "bytes=999-" },
    });
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get("content-range")).toBe(`bytes */${segmentBody.length}`);
  });

  test("returns 404 for unknown sessions, unsafe paths, and missing files", async () => {
    for (const path of [
      "/hls/99999999-9999-4999-8999-999999999999/index.m3u8",
      `/hls/${sessionId}/../index.m3u8`,
      `/hls/${sessionId}/missing.mp4`,
      "/hls/not-a-uuid/index.m3u8",
    ]) {
      const response = await hlsRequest(path);
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  test("returns 503 when the session mapping store fails", async () => {
    const response = await hlsRequest(`/hls/44444444-4444-4444-8444-444444444444/index.m3u8`);
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("falls back to the Phase 1 binding when the output lookup fails", async () => {
    const fallback = await hlsRequest(`/hls/${outputFailureSessionId}/index.m3u8`);
    expect(fallback.status).toBe(200);
    expect(await fallback.text()).toBe(playlistBody);

    const bothFailed = await hlsRequest(`/hls/${bothFailureSessionId}/index.m3u8`);
    expect(bothFailed.status).toBe(503);
    expect(bothFailed.headers.get("cache-control")).toBe("no-store");
  });

  test("scopes worker nested files to the bound run or the active master run", async () => {
    const stale = await hlsRequest(`/hls/${workerSessionId}/1/0/seg_000000.m4s`);
    expect(stale.status).toBe(404);

    const transitioning = await hlsRequest(
      `/hls/${transitionSessionId}/3/0/index.m3u8`,
    );
    expect(transitioning.status).toBe(200);

    const bound = await hlsRequest(`/hls/${transitionSessionId}/2/0/index.m3u8`);
    expect(bound.status).toBe(200);

    const staleTransition = await hlsRequest(
      `/hls/${transitionSessionId}/4/0/index.m3u8`,
    );
    expect(staleTransition.status).toBe(404);
  });

  test("serves worker master and nested playlists with worker cache headers", async () => {
    const master = await hlsRequest(`/hls/${workerSessionId}/master.m3u8`);
    expect(master.status).toBe(200);
    expect(master.headers.get("cache-control")).toBe("no-cache, no-store, must-revalidate");
    expect(await master.text()).toBe(playlistBody);

    const variant = await hlsRequest(`/hls/${workerSessionId}/2/0/index.m3u8`);
    expect(variant.status).toBe(200);
    expect(variant.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
    expect(variant.headers.get("cache-control")).toBe(
      "no-cache, no-store, must-revalidate",
    );

    const segment = await hlsRequest(`/hls/${workerSessionId}/2/0/seg_000000.m4s`);
    expect(segment.status).toBe(200);
    expect(segment.headers.get("content-type")).toBe("video/iso.segment");
    expect(segment.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );

    const init = await hlsRequest(`/hls/${workerSessionId}/2/0/init_0.mp4`);
    expect(init.status).toBe(200);
    expect(init.headers.get("content-type")).toBe("video/mp4");
    expect(init.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
  });

  test("does not serve nested worker paths for Phase 1 ingest bindings", async () => {
    const response = await hlsRequest(`/hls/${sessionId}/1/0/index.m3u8`);
    expect(response.status).toBe(404);
  });

  test("caches valid output bindings for Redis outage fallback", async () => {
    let available: string | null = `worker/${workerSessionId}/2`;
    const lookup = createCachedOutputPathLookup({
      async lookup() {
        if (available === null) throw new Error("redis down");
        return available;
      },
    });
    expect(await lookup(workerSessionId)).toBe(`worker/${workerSessionId}/2`);
    available = null;
    expect(await lookup(workerSessionId)).toBe(`worker/${workerSessionId}/2`);
  });

  test("rejects unsupported methods", async () => {
    const response = await hlsRequest(`/hls/${sessionId}/index.m3u8`, { method: "POST" });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
  });
});
