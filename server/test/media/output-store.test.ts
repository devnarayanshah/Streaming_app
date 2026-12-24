import { describe, expect, test } from "bun:test";
import {
  buildSessionOutputPath,
  parseSessionOutputPath,
  sessionOutputKey,
} from "../../src/media/output-store";

const sessionId = "11111111-1111-4111-8111-111111111111";

describe("worker output bindings", () => {
  test("keys output bindings by session", () => {
    expect(sessionOutputKey(sessionId)).toBe(`hls:output:${sessionId}`);
  });

  test("builds and parses session-scoped worker run paths", () => {
    const path = buildSessionOutputPath(sessionId, 2);
    expect(path).toBe(`worker/${sessionId}/2`);
    expect(parseSessionOutputPath(sessionId, path)).toEqual({ sessionId, run: 2 });
  });

  test("rejects malformed or cross-session output paths", () => {
    expect(parseSessionOutputPath(sessionId, null)).toBeNull();
    expect(parseSessionOutputPath(sessionId, `worker/${sessionId}/0`)).toBeNull();
    expect(parseSessionOutputPath(sessionId, `worker/${sessionId}/01`)).toBeNull();
    expect(parseSessionOutputPath(sessionId, `worker/${sessionId}/../2`)).toBeNull();
    expect(parseSessionOutputPath(sessionId, "live/sk_live_aaaaaaaaaaaaaaaa")).toBeNull();
    expect(
      parseSessionOutputPath(
        "22222222-2222-4222-8222-222222222222",
        `worker/${sessionId}/1`,
      ),
    ).toBeNull();
    expect(() => buildSessionOutputPath("not-a-uuid", 1)).toThrow();
    expect(() => buildSessionOutputPath(sessionId, 0)).toThrow();
  });
});
