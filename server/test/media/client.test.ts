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
      { name: "live/a", ready: true },
      { name: "live/b", ready: true },
      { name: "live/c", ready: true },
      { name: "live/d", ready: false },
    ]);
  });

  test("rejects malformed responses", () => {
    expect(() => parseMediaPathsResponse({ items: [{ name: 42 }] })).toThrow();
    expect(() => parseMediaPathsResponse({ nope: [] })).toThrow();
  });
});

describe("createMediaApi", () => {
  test("requests the paginated path list", async () => {
    let requestedUrl = "";
    let requestedSignal: AbortSignal | null | undefined;
    const api = createMediaApi("http://media:9997", (async (input: string | URL | Request, init?: RequestInit) => {
      requestedUrl = String(input);
      requestedSignal = init?.signal;
      return new Response(JSON.stringify({ items: [{ name: "live/a", ready: true }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch);

    const paths = await api.listPaths();
    expect(requestedUrl).toBe("http://media:9997/v3/paths/list?itemsPerPage=1000");
    expect(requestedSignal).toBeInstanceOf(AbortSignal);
    expect(paths).toEqual([{ name: "live/a", ready: true }]);
  });

  test("throws when MediaMTX returns an error", async () => {
    const api = createMediaApi("http://media:9997", (async () => {
      return new Response("nope", { status: 500 });
    }) as unknown as typeof fetch);
    await expect(api.listPaths()).rejects.toThrow("MediaMTX API returned 500");
  });
});
