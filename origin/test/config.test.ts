import { describe, expect, test } from "bun:test";
import { loadOriginConfig } from "../src/config";

const base = {
  REDIS_URL: "redis://localhost:6379",
  PLAYBACK_TOKEN_SECRET: "p".repeat(32),
};

describe("loadOriginConfig", () => {
  test("applies local defaults", () => {
    const config = loadOriginConfig(base);
    expect(config.port).toBe(8080);
    expect(config.host).toBe("0.0.0.0");
    expect(config.hlsRoot).toBe("/hls");
    expect(config.corsOrigins).toEqual(["http://localhost:3000"]);
    expect(config.playbackTokenSecret).toBe("p".repeat(32));
    expect(config.playbackCookieSameSite).toBe("lax");
    expect(config.playbackCookieSecure).toBe(false);
  });

  test("validates required values", () => {
    expect(() => loadOriginConfig({})).toThrow("REDIS_URL");
    expect(() => loadOriginConfig({ REDIS_URL: "http://example.com" })).toThrow("redis://");
    expect(() => loadOriginConfig({ ...base, PORT: "70000" })).toThrow("PORT");
    expect(() => loadOriginConfig({ ...base, CORS_ORIGINS: "ftp://bad" })).toThrow(
      "CORS_ORIGINS",
    );
    for (const origin of [
      "https://app.example/path",
      "https://app.example?query=1",
      "https://app.example#fragment",
      "https://user:pass@app.example",
    ]) {
      expect(() => loadOriginConfig({ ...base, CORS_ORIGINS: origin })).toThrow(
        "CORS_ORIGINS",
      );
    }
    expect(() => loadOriginConfig({ ...base, PLAYBACK_TOKEN_SECRET: undefined })).toThrow(
      "PLAYBACK_TOKEN_SECRET",
    );
    expect(() => loadOriginConfig({ ...base, PLAYBACK_TOKEN_SECRET: "short" })).toThrow(
      "PLAYBACK_TOKEN_SECRET",
    );
    expect(() =>
      loadOriginConfig({ ...base, PLAYBACK_COOKIE_SAMESITE: "none" }),
    ).toThrow("PLAYBACK_COOKIE_SECURE");
    expect(() => loadOriginConfig({ ...base, PLAYBACK_COOKIE_SAMESITE: "bogus" })).toThrow(
      "PLAYBACK_COOKIE_SAMESITE",
    );
    expect(() => loadOriginConfig({ ...base, PLAYBACK_COOKIE_SECURE: "maybe" })).toThrow(
      "PLAYBACK_COOKIE_SECURE",
    );
  });

  test("normalizes origins and paths", () => {
    const config = loadOriginConfig({
      ...base,
      CORS_ORIGINS: "https://A.Example/, https://b.example/",
      HLS_ROOT: "/var/hls",
      PLAYBACK_COOKIE_SAMESITE: "none",
      PLAYBACK_COOKIE_SECURE: "true",
    });
    expect(config.corsOrigins).toEqual(["https://a.example", "https://b.example"]);
    expect(config.hlsRoot).toBe("/var/hls");
    expect(config.playbackCookieSameSite).toBe("none");
    expect(config.playbackCookieSecure).toBe(true);
  });
});
