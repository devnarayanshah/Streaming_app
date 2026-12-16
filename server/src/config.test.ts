import { describe, expect, test } from "bun:test";
import { loadConfig } from "./config";

const base = { DATABASE_URL: "postgresql://user:pass@localhost:5432/app" };

describe("loadConfig", () => {
  test("applies local defaults", () => {
    const config = loadConfig(base);
    expect(config.port).toBe(8000);
    expect(config.publicIngest.rtmp).toBe("rtmp://localhost:1935");
    expect(config.corsOrigins).toEqual(["http://localhost:3000"]);
  });

  test("requires a postgres URL", () => {
    expect(() => loadConfig({})).toThrow("DATABASE_URL is required");
    expect(() => loadConfig({ DATABASE_URL: "http://example.com" })).toThrow("postgres://");
  });

  test("validates port and list values", () => {
    expect(() => loadConfig({ ...base, PORT: "nope" })).toThrow("PORT");
    const config = loadConfig({
      ...base,
      CORS_ORIGINS: "https://a.example/, https://b.example",
      PUBLIC_INGEST_RTMP_URL: "rtmp://ingest.example:1935/",
    });
    expect(config.corsOrigins).toEqual(["https://a.example", "https://b.example"]);
    expect(config.publicIngest.rtmp).toBe("rtmp://ingest.example:1935");
  });
});
