import { describe, expect, test } from "bun:test";
import { createMediaApi, parseMediaPathsResponse } from "../../src/media/client";

describe("parseMediaPathsResponse", () => {
  test("prefers available and falls back to legacy readiness fields", () => {
    const paths = parseMediaPathsResponse({
      items: [
        { name: "live/a", available: true, ready: false, online: false },
        { name: "live/b", ready: true },
        { name: "live/c", online: true },
        { name: "live/d" },
      ],
    });
    expect(paths).toEqual([
      { name: "live/a", ready: true, inboundBytes: null },
      { name: "live/b", ready: true, inboundBytes: null },
      { name: "live/c", ready: true, inboundBytes: null },
      { name: "live/d", ready: false, inboundBytes: null },
    ]);
  });

  test("reads inbound byte counters with the deprecated fallback", () => {
    const paths = parseMediaPathsResponse({
      items: [
        { name: "live/a", available: true, inboundBytes: 1234, bytesReceived: 1 },
        { name: "live/b", available: true, bytesReceived: 99 },
        { name: "live/c", available: true, inboundBytes: 0 },
      ],
    });
    expect(paths).toEqual([
      { name: "live/a", ready: true, inboundBytes: 1234 },
      { name: "live/b", ready: true, inboundBytes: 99 },
      { name: "live/c", ready: true, inboundBytes: 0 },
    ]);
  });

  test("rejects malformed responses", () => {
    expect(() => parseMediaPathsResponse({ items: [{ name: 42 }] })).toThrow();
    expect(() => parseMediaPathsResponse({ nope: [] })).toThrow();
    expect(() =>
      parseMediaPathsResponse({ items: [{ name: "live/a", inboundBytes: -1 }] }),
    ).toThrow();
    expect(() =>
      parseMediaPathsResponse({ items: [{ name: "live/a", inboundBytes: 1.5 }] }),
    ).toThrow();
  });
});

describe("createMediaApi", () => {
  test("requests the paginated path list", async () => {
    let requestedUrl = "";
    let requestedSignal: AbortSignal | null | undefined;
    const api = createMediaApi("http://media:9997", (async (input: string | URL | Request, init?: RequestInit) => {
      requestedUrl = String(input);
      requestedSignal = init?.signal;
      return new Response(
        JSON.stringify({ items: [{ name: "live/a", ready: true, inboundBytes: 42 }] }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }) as unknown as typeof fetch);

    const paths = await api.listPaths();
    expect(requestedUrl).toBe(
      "http://media:9997/v3/paths/list?page=0&itemsPerPage=1000",
    );
    expect(requestedSignal).toBeInstanceOf(AbortSignal);
    expect(paths).toEqual([{ name: "live/a", ready: true, inboundBytes: 42 }]);
  });

  test("paginates through all path pages reported by pageCount", async () => {
    const urls: string[] = [];
    const api = createMediaApi("http://media:9997", (async (
      input: string | URL | Request,
    ) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("page=0&")) {
        return jsonResponse({
          pageCount: 2,
          items: [{ name: "live/a", available: true, inboundBytes: 10 }],
        });
      }
      return jsonResponse({
        pageCount: 2,
        items: [{ name: "live/b", available: false, bytesReceived: 20 }],
      });
    }) as unknown as typeof fetch);

    const paths = await api.listPaths();
    expect(urls).toEqual([
      "http://media:9997/v3/paths/list?page=0&itemsPerPage=1000",
      "http://media:9997/v3/paths/list?page=1&itemsPerPage=1000",
    ]);
    expect(paths).toEqual([
      { name: "live/a", ready: true, inboundBytes: 10 },
      { name: "live/b", ready: false, inboundBytes: 20 },
    ]);
  });

  test("falls back to a short page when pageCount is omitted", async () => {
    const urls: string[] = [];
    const api = createMediaApi("http://media:9997", (async (
      input: string | URL | Request,
    ) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("page=0&")) {
        return jsonResponse({
          items: Array.from({ length: 1000 }, (_, index) => ({
            name: `live/p${index}`,
            available: true,
          })),
        });
      }
      return jsonResponse({
        items: [{ name: "live/last", available: true }],
      });
    }) as unknown as typeof fetch);

    const paths = await api.listPaths();
    expect(urls).toHaveLength(2);
    expect(paths).toHaveLength(1001);
    expect(paths[1000]).toEqual({
      name: "live/last",
      ready: true,
      inboundBytes: null,
    });
  });

  test("stops at the pagination limit instead of looping forever", async () => {
    let calls = 0;
    const api = createMediaApi("http://media:9997", (async () => {
      calls += 1;
      return jsonResponse({ pageCount: 1000, items: [] });
    }) as unknown as typeof fetch);

    await expect(api.listPaths()).rejects.toThrow(
      "MediaMTX API pagination limit exceeded",
    );
    expect(calls).toBe(100);
  });

  test("throws when MediaMTX returns an error", async () => {
    const api = createMediaApi("http://media:9997", (async () => {
      return new Response("nope", { status: 500 });
    }) as unknown as typeof fetch);
    await expect(api.listPaths()).rejects.toThrow("MediaMTX API returned 500");
  });

  test("rejects malformed path responses without echoing paths or keys", async () => {
    const streamKey = `sk_live_${"b".repeat(32)}`;
    const mediaPath = `live/${streamKey}`;
    const bodies = [
      JSON.stringify({ items: [{ name: mediaPath, inboundBytes: "bad" }] }),
      `not json ${mediaPath}`,
    ];

    for (const body of bodies) {
      const api = createMediaApi("http://media:9997", (async () => {
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch);

      let message = "";
      try {
        await api.listPaths();
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toBe("MediaMTX API returned invalid response");
      expect(message).not.toContain(streamKey);
      expect(message).not.toContain(mediaPath);
    }
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("createMediaApi.kickPublishers", () => {
  const streamKey = `sk_live_${"a".repeat(32)}`;
  const mediaPath = `live/${streamKey}`;

  test("lists paginated RTMP/SRT connections and kicks only active publishers on the exact path", async () => {
    const requests: Array<{ url: string; method: string }> = [];
    const api = createMediaApi("http://media:9997", (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      requests.push({ url, method: init?.method ?? "GET" });
      if (url.includes("/v3/rtmp/conns/list?page=0&")) {
        return jsonResponse({
          pageCount: 2,
          items: [
            { id: "rtmp-publish-1", path: mediaPath, state: "publish" },
            { id: "rtmp-read", path: mediaPath, state: "read" },
            { id: "rtmp-other-path", path: `${mediaPath}-other`, state: "publish" },
          ],
        });
      }
      if (url.includes("/v3/rtmp/conns/list?page=1&")) {
        return jsonResponse({
          pageCount: 2,
          items: [
            { id: "rtmp-publish-2", path: mediaPath, state: "publish" },
            { id: "rtmp-idle", path: mediaPath, state: "idle" },
          ],
        });
      }
      if (url.includes("/v3/srt/conns/list?page=0&")) {
        return jsonResponse({
          pageCount: 1,
          items: [{ id: "srt-publish-1", path: mediaPath, state: "publish" }],
        });
      }
      if (url.includes("/conns/kick/")) {
        return jsonResponse({ status: "ok" });
      }
      return jsonResponse({ items: [] });
    }) as unknown as typeof fetch);

    const result = await api.kickPublishers(mediaPath);
    expect(result).toEqual({ matched: 3, kicked: 3, failed: 0 });
    expect(requests.filter((request) => request.url.includes("/list"))).toEqual([
      {
        url: "http://media:9997/v3/rtmp/conns/list?page=0&itemsPerPage=1000",
        method: "GET",
      },
      {
        url: "http://media:9997/v3/rtmp/conns/list?page=1&itemsPerPage=1000",
        method: "GET",
      },
      {
        url: "http://media:9997/v3/srt/conns/list?page=0&itemsPerPage=1000",
        method: "GET",
      },
    ]);
    expect(requests.filter((request) => request.url.includes("/kick/"))).toEqual([
      { url: "http://media:9997/v3/rtmp/conns/kick/rtmp-publish-1", method: "POST" },
      { url: "http://media:9997/v3/rtmp/conns/kick/rtmp-publish-2", method: "POST" },
      { url: "http://media:9997/v3/srt/conns/kick/srt-publish-1", method: "POST" },
    ]);
  });

  test("treats a 404 kick as already gone and counts failed or network kicks", async () => {
    const api = createMediaApi("http://media:9997", (async (
      input: string | URL | Request,
    ) => {
      const url = String(input);
      if (url.includes("/v3/rtmp/conns/list")) {
        return jsonResponse({
          pageCount: 1,
          items: [
            { id: "gone", path: mediaPath, state: "publish" },
            { id: "fails", path: mediaPath, state: "publish" },
            { id: "ok", path: mediaPath, state: "publish" },
          ],
        });
      }
      if (url.includes("/v3/srt/conns/list")) {
        return jsonResponse({
          pageCount: 1,
          items: [{ id: "network", path: mediaPath, state: "publish" }],
        });
      }
      if (url.endsWith("/kick/gone")) return new Response("gone", { status: 404 });
      if (url.endsWith("/kick/fails")) return new Response("failed", { status: 500 });
      if (url.endsWith("/kick/ok")) return jsonResponse({ status: "ok" });
      if (url.endsWith("/kick/network")) throw new TypeError("network down");
      return jsonResponse({});
    }) as unknown as typeof fetch);

    await expect(api.kickPublishers(mediaPath)).resolves.toEqual({
      matched: 4,
      kicked: 1,
      failed: 2,
    });
  });

  test("throws generic list errors that do not echo the stream path or key", async () => {
    const api = createMediaApi("http://media:9997", (async () => {
      return new Response(
        JSON.stringify({ error: `failed for ${mediaPath}` }),
        { status: 500 },
      );
    }) as unknown as typeof fetch);

    let message = "";
    try {
      await api.kickPublishers(mediaPath);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe("MediaMTX API returned 500");
    expect(message).not.toContain(streamKey);
    expect(message).not.toContain(mediaPath);
  });

  test("rejects malformed connection lists without echoing response content", async () => {
    const api = createMediaApi("http://media:9997", (async () => {
      return jsonResponse({ items: [{ id: 42, path: mediaPath, state: "publish" }] });
    }) as unknown as typeof fetch);

    let message = "";
    try {
      await api.kickPublishers(mediaPath);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe("MediaMTX API returned invalid response");
    expect(message).not.toContain(streamKey);
    expect(message).not.toContain(mediaPath);
  });

  test("still kicks the other protocol when one connection list fails", async () => {
    const kicked: string[] = [];
    const api = createMediaApi("http://media:9997", (async (
      input: string | URL | Request,
    ) => {
      const url = String(input);
      if (url.includes("/v3/rtmp/conns/list")) {
        return new Response("unavailable", { status: 500 });
      }
      if (url.includes("/v3/srt/conns/list")) {
        return jsonResponse({
          pageCount: 1,
          items: [{ id: "srt-publish-1", path: mediaPath, state: "publish" }],
        });
      }
      if (url.includes("/v3/srt/conns/kick/")) {
        kicked.push(url);
        return jsonResponse({ status: "ok" });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch);

    await expect(api.kickPublishers(mediaPath)).rejects.toThrow(
      "MediaMTX API returned 500",
    );
    expect(kicked).toEqual([
      "http://media:9997/v3/srt/conns/kick/srt-publish-1",
    ]);
  });
});
