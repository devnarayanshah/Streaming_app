import { describe, expect, test } from "bun:test";
import { buildPlaybackUrl, resolvePlayback, type PlaybackInfo } from "../../src/playback/playback";

const base = "https://cdn.example/hls";
const sessionId = "33333333-3333-4333-8333-333333333333";

describe("playback", () => {
  test("builds a session-scoped master playlist URL", () => {
    expect(buildPlaybackUrl(base, sessionId)).toBe(
      `${base}/${sessionId}/index.m3u8`,
    );
  });

  test("is offline until the session is live", () => {
    expect(resolvePlayback(base, null)).toEqual({ status: "offline" });
    expect(resolvePlayback(base, { id: sessionId, status: "ingesting" })).toEqual({
      status: "offline",
    });
    expect(resolvePlayback(base, { id: sessionId, status: "transcoding" })).toEqual({
      status: "offline",
    });
    expect(resolvePlayback(base, { id: sessionId, status: "ending" })).toEqual({
      status: "offline",
    });
  });

  test("returns a live URL for live and degraded sessions", () => {
    const expected: PlaybackInfo = {
      status: "live",
      url: `${base}/${sessionId}/index.m3u8`,
      expiresAt: null,
    };
    expect(resolvePlayback(base, { id: sessionId, status: "live" })).toEqual(expected);
    expect(resolvePlayback(base, { id: sessionId, status: "degraded" })).toEqual(expected);
  });

  test("uses the worker master playlist once worker output is published", () => {
    expect(buildPlaybackUrl(base, sessionId, "worker")).toBe(
      `${base}/${sessionId}/master.m3u8`,
    );
    expect(
      resolvePlayback(base, { id: sessionId, status: "live" }, { workerOutput: true }),
    ).toEqual({
      status: "live",
      url: `${base}/${sessionId}/master.m3u8`,
      expiresAt: null,
    });
    expect(
      resolvePlayback(base, { id: sessionId, status: "ending" }, { workerOutput: true }),
    ).toEqual({ status: "offline" });
  });
});

describe("signed playback", () => {
  const secret = "p".repeat(32);
  const now = new Date(1_700_000_000_000);

  test("mints a short-lived session token for live playback only", () => {
    const live = resolvePlayback(
      base,
      { id: sessionId, status: "live" },
      { signing: { secret, ttlMs: 120_000, now } },
    );
    expect(live).toEqual({
      status: "live",
      url: `${base}/${sessionId}/index.m3u8`,
      expiresAt: "2023-11-14T22:15:20.000Z",
      token:
        "v1.eyJzaWQiOiIzMzMzMzMzMy0zMzMzLTQzMzMtODMzMy0zMzMzMzMzMzMzMzMiLCJleHAiOjE3MDAwMDAxMjB9.kMcgyVgz0hkcHkz5c1Sh0wBR2r25vrLsKu87YDdRpNg",
    });

    const degraded = resolvePlayback(
      base,
      { id: sessionId, status: "degraded" },
      { signing: { secret, ttlMs: 120_000, now }, workerOutput: true },
    );
    expect(degraded.status).toBe("live");
    if (degraded.status === "live") {
      expect(degraded.url).toBe(`${base}/${sessionId}/master.m3u8`);
      expect(degraded.expiresAt).toBe("2023-11-14T22:15:20.000Z");
      expect(degraded.token).toStartWith("v1.");
    }

    expect(
      resolvePlayback(
        base,
        { id: sessionId, status: "ending" },
        { signing: { secret, ttlMs: 120_000, now } },
      ),
    ).toEqual({ status: "offline" });
    expect(
      resolvePlayback(base, null, { signing: { secret, ttlMs: 120_000, now } }),
    ).toEqual({ status: "offline" });
  });
});
