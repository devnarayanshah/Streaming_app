import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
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

  test("adds baseline security headers to all responses", async () => {
    const responses = [
      await handler(new Request("http://origin.test/health")),
      await hlsRequest(`/hls/${sessionId}/index.m3u8`),
      await hlsRequest("/does-not-exist"),
      await hlsRequest(`/hls/${sessionId}/index.m3u8`, { method: "POST" }),
      await hlsRequest(`/hls/${sessionId}/index.m3u8`, {
        method: "OPTIONS",
        headers: { origin: "https://app.example" },
      }),
    ];
    for (const response of responses) {
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    }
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
    expect(response.headers.get("access-control-allow-methods")).toBe(
      "GET, HEAD, POST, OPTIONS",
    );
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


describe("playback auth origin flow", () => {
  const authSecret = "p".repeat(32);
  const authSessionId = "33333333-3333-4333-8333-333333333333";
  const authNowMs = 1_700_000_000_000;
  const authToken =
    "v1.eyJzaWQiOiIzMzMzMzMzMy0zMzMzLTQzMzMtODMzMy0zMzMzMzMzMzMzMzMiLCJleHAiOjE3MDAwMDAxMjB9.kMcgyVgz0hkcHkz5c1Sh0wBR2r25vrLsKu87YDdRpNg";

  function mint(options: { sid?: string; exp?: number; secret?: string } = {}) {
    const payload = Buffer.from(
      JSON.stringify({
        sid: options.sid ?? authSessionId,
        exp: options.exp ?? 1_700_000_120,
      }),
      "utf8",
    ).toString("base64url");
    const input = `v1.${payload}`;
    const sig = createHmac("sha256", options.secret ?? authSecret)
      .update(input)
      .digest("base64url");
    return `${input}.${sig}`;
  }

  function authHandler(options: { cookieSameSite?: "lax" | "none"; cookieSecure?: boolean } = {}) {
    let lookups = 0;
    const handler = createHandler({
      hlsRoot: root,
      corsOrigins: ["https://app.example"],
      async getMediaPath(requestedSessionId) {
        lookups += 1;
        return requestedSessionId === authSessionId ? mediaPath : null;
      },
      playbackAuth: {
        secret: authSecret,
        now: () => authNowMs,
        cookieSameSite: options.cookieSameSite,
        cookieSecure: options.cookieSecure,
      },
    });
    return { handler, lookups: () => lookups };
  }

  function exchange(handler: ReturnType<typeof createHandler>, body: unknown, headers: Record<string, string> = {}) {
    return handler(
      new Request(`http://origin.test/hls/${authSessionId}/token`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  }

  test("rejects playlist and segment requests without a valid session cookie", async () => {
    const { handler, lookups } = authHandler();
    for (const path of [
      `/hls/${authSessionId}/index.m3u8`,
      `/hls/${authSessionId}/abc_video_seg0.mp4`,
    ]) {
      const response = await handler(new Request(`http://origin.test${path}`));
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe("Forbidden");
    }
    expect(lookups()).toBe(0);

    const wrongCookie = await handler(
      new Request(`http://origin.test/hls/${authSessionId}/index.m3u8`, {
        headers: { cookie: `hls_playback=${mint({ sid: "44444444-4444-4444-8444-444444444444" })}` },
      }),
    );
    expect(wrongCookie.status).toBe(403);
    expect(lookups()).toBe(0);
  });

  test("exchanges a valid token for an HttpOnly session-scoped cookie", async () => {
    const { handler } = authHandler();
    const response = await exchange(
      handler,
      { token: authToken },
      { origin: "https://app.example" },
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("access-control-allow-origin")).toBe("https://app.example");
    expect(response.headers.get("access-control-allow-credentials")).toBe("true");
    expect(response.headers.get("vary")).toBe("Origin");
    expect(response.headers.get("set-cookie")).toBe(
      `hls_playback=${authToken}; Path=/hls/${authSessionId}; Max-Age=120; HttpOnly; SameSite=Lax`,
    );
    expect(await response.text()).toBe("");

    const secure = authHandler({ cookieSameSite: "none", cookieSecure: true });
    const secureResponse = await exchange(secure.handler, { token: mint() });
    expect(secureResponse.headers.get("set-cookie")).toContain("SameSite=None; Secure");

    const playlist = await handler(
      new Request(`http://origin.test/hls/${authSessionId}/index.m3u8`, {
        headers: { origin: "https://app.example", cookie: `hls_playback=${authToken}` },
      }),
    );
    expect(playlist.status).toBe(200);
    expect(playlist.headers.get("cache-control")).toBe(
      "no-cache, no-store, must-revalidate",
    );
    expect(await playlist.text()).toBe(playlistBody);

    const segment = await handler(
      new Request(`http://origin.test/hls/${authSessionId}/abc_video_seg0.mp4`, {
        headers: { origin: "https://app.example", cookie: `hls_playback=${authToken}` },
      }),
    );
    expect(segment.status).toBe(200);
    expect(segment.headers.get("cache-control")).toBe("private, max-age=300");

    const workerHandler = createHandler({
      hlsRoot: root,
      corsOrigins: ["https://app.example"],
      async getMediaPath() {
        return null;
      },
      async getOutputPath(requestedSessionId) {
        return requestedSessionId === workerSessionId
          ? `worker/${workerSessionId}/2`
          : null;
      },
      playbackAuth: { secret: authSecret, now: () => authNowMs },
    });
    const workerSegment = await workerHandler(
      new Request(
        `http://origin.test/hls/${workerSessionId}/2/0/seg_000000.m4s`,
        {
          headers: {
            cookie: `hls_playback=${mint({ sid: workerSessionId })}`,
          },
        },
      ),
    );
    expect(workerSegment.status).toBe(200);
    expect(workerSegment.headers.get("cache-control")).toBe(
      "private, max-age=31536000, immutable",
    );
  });

  test("does not leak token details in rejection responses", async () => {
    const { handler } = authHandler();
    for (const token of [
      mint({ exp: 1_699_999_999 }),
      mint({ secret: "q".repeat(32) }),
      mint({ sid: "44444444-4444-4444-8444-444444444444" }),
      "not-a-token",
    ]) {
      const response = await exchange(handler, { token });
      expect(response.status).toBe(403);
      expect(response.headers.get("set-cookie")).toBeNull();
      const text = await response.text();
      expect(text).toBe("Forbidden");
      expect(text).not.toContain(token);
    }
  });

  test("rejects malformed, oversized, and disallowed-origin exchanges", async () => {
    const { handler } = authHandler();
    for (const body of ["", "not-json", "[]", JSON.stringify({}), JSON.stringify({ token: 1 }), JSON.stringify({ token: authToken, extra: true })]) {
      const response = await exchange(handler, body);
      expect(response.status).toBe(400);
    }

    const tooLarge = await exchange(handler, { token: "a".repeat(5000) });
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.headers.get("set-cookie")).toBeNull();

    const disallowedOrigin = await exchange(
      handler,
      { token: authToken },
      { origin: "https://evil.example" },
    );
    expect(disallowedOrigin.status).toBe(403);
    expect(disallowedOrigin.headers.get("set-cookie")).toBeNull();
    expect(disallowedOrigin.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("supports preflight and rejects non-POST token exchanges", async () => {
    const { handler } = authHandler();
    const preflight = await handler(
      new Request(`http://origin.test/hls/${authSessionId}/token`, {
        method: "OPTIONS",
        headers: {
          origin: "https://app.example",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toContain("POST");

    const getToken = await handler(
      new Request(`http://origin.test/hls/${authSessionId}/token`),
    );
    expect(getToken.status).toBe(405);
    expect(getToken.headers.get("allow")).toBe("POST, OPTIONS");

    const noAuthHandler = createHandler({
      hlsRoot: root,
      corsOrigins: ["https://app.example"],
      async getMediaPath() {
        return mediaPath;
      },
    });
    const disabled = await exchange(noAuthHandler, { token: authToken });
    expect(disabled.status).toBe(404);
    expect(disabled.headers.get("set-cookie")).toBeNull();

    const invalidPath = await noAuthHandler(
      new Request("http://origin.test/hls/not-a-uuid/token"),
    );
    expect(invalidPath.status).toBe(404);
  });
});
