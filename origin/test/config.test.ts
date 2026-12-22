import { describe, expect, test } from "bun:test";
import { loadOriginConfig } from "../src/config";

const base = { REDIS_URL: "redis://localhost:6379" };

describe("loadOriginConfig", () => {
  test("applies local defaults", () => {
    const config = loadOriginConfig(base);
    expect(config.port).toBe(8080);
    expect(config.host).toBe("0.0.0.0");
    expect(config.hlsRoot).toBe("/hls");
    expect(config.corsOrigins).toEqual(["http://localhost:3000"]);
  });

  test("validates required values", () => {
    expect(() => loadOriginConfig({})).toThrow("REDIS_URL");
    expect(() => loadOriginConfig({ REDIS_URL: "http://example.com" })).toThrow("redis://");
    expect(() => loadOriginConfig({ ...base, PORT: "70000" })).toThrow("PORT");
    expect(() => loadOriginConfig({ ...base, CORS_ORIGINS: "ftp://bad" })).toThrow(
      "CORS_ORIGINS",
    );
  });

  test("normalizes origins and paths", () => {
    const config = loadOriginConfig({
      ...base,
      CORS_ORIGINS: "https://a.example/, https://b.example",
      HLS_ROOT: "/var/hls",
    });
    expect(config.corsOrigins).toEqual(["https://a.example", "https://b.example"]);
    expect(config.hlsRoot).toBe("/var/hls");
  });
});
