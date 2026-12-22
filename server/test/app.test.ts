import { describe, expect, test } from "bun:test";
import { buildApp } from "../src/app";
import { loadConfig } from "../src/config/env";
import type { Db } from "../src/db/client";

const config = loadConfig({
  DATABASE_URL: "postgresql://user:pass@localhost:5432/app",
  CORS_ORIGINS: "https://app.example",
});

function appWithDb(execute: (query: unknown) => Promise<unknown> = async () => []) {
  return buildApp({ db: { execute } as unknown as Db, config });
}

describe("app", () => {
  test("serves liveness without touching the database", async () => {
    const app = appWithDb(async () => {
      throw new Error("should not be called");
    });
    const response = await app.handle(new Request("http://localhost/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  test("readiness reflects database availability", async () => {
    const ready = appWithDb(async () => []);
    expect((await ready.handle(new Request("http://localhost/ready"))).status).toBe(200);

    const down = appWithDb(async () => {
      throw new Error("db down");
    });
    expect((await down.handle(new Request("http://localhost/ready"))).status).toBe(503);
  });

  test("returns a structured 404", async () => {
    const app = appWithDb();
    const response = await app.handle(new Request("http://localhost/nope"));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: { code: "not_found", message: "Route not found" },
    });
  });

  test("applies CORS only to configured origins", async () => {
    const app = appWithDb();
    const allowed = await app.handle(
      new Request("http://localhost/health", {
        headers: { origin: "https://app.example" },
      }),
    );
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://app.example");

    const denied = await app.handle(
      new Request("http://localhost/health", {
        headers: { origin: "https://evil.example" },
      }),
    );
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
  });
});
