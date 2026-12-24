import { describe, expect, test } from "bun:test";
import { secretsEqual } from "../../src/http/secret";

describe("secretsEqual", () => {
  test("matches identical secrets", () => {
    expect(secretsEqual("a".repeat(32), "a".repeat(32))).toBe(true);
  });

  test("rejects missing, different, and differently sized secrets", () => {
    expect(secretsEqual(null, "a".repeat(32))).toBe(false);
    expect(secretsEqual("", "a".repeat(32))).toBe(false);
    expect(secretsEqual("b".repeat(32), "a".repeat(32))).toBe(false);
    expect(secretsEqual("a", "a".repeat(32))).toBe(false);
  });
});
