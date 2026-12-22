import { describe, expect, test } from "bun:test";
import { loadConfig } from "../../src/config/env";

const base = { DATABASE_URL: "postgresql://user:pass@localhost:5432/app" };

describe("loadConfig", () => {
  test("applies local defaults", () => {
    const config = loadConfig(base);
    expect(config.env).toBe("development");
    expect(config.port).toBe(8000);
    expect(config.host).toBe("0.0.0.0");
    expect(config.publicIngest.rtmp).toBe("rtmp://localhost:1935");
    expect(config.publicIngest.srt).toBe("srt://localhost:8890");
    expect(config.publicHlsBaseUrl).toBe("http://localhost:8080/hls");
    expect(config.corsOrigins).toEqual(["http://localhost:3000"]);
  });

  test("requires a postgres URL", () => {
    expect(() => loadConfig({})).toThrow("DATABASE_URL");
    expect(() => loadConfig({ DATABASE_URL: "http://example.com" })).toThrow("postgres://");
  });

  test("validates port, URLs, and origins", () => {
    expect(() => loadConfig({ ...base, PORT: "70000" })).toThrow("PORT");
    expect(() => loadConfig({ ...base, PUBLIC_HLS_BASE_URL: "rtmp://wrong" })).toThrow(
      "PUBLIC_HLS_BASE_URL",
    );
    expect(() => loadConfig({ ...base, PUBLIC_INGEST_SRT_URL: "http://wrong" })).toThrow(
      "PUBLIC_INGEST_SRT_URL",
    );
    expect(() => loadConfig({ ...base, CORS_ORIGINS: "ftp://bad" })).toThrow("CORS_ORIGINS");
  });

  test("normalizes URLs and CSV origins", () => {
    const config = loadConfig({
      ...base,
      CORS_ORIGINS: "https://a.example/, https://b.example",
      PUBLIC_INGEST_RTMP_URL: "rtmp://ingest.example:1935/",
      PUBLIC_HLS_BASE_URL: "https://cdn.example/hls/",
    });
    expect(config.corsOrigins).toEqual(["https://a.example", "https://b.example"]);
    expect(config.publicIngest.rtmp).toBe("rtmp://ingest.example:1935");
    expect(config.publicHlsBaseUrl).toBe("https://cdn.example/hls");
  });
});
