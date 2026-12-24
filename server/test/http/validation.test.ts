import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { parseBody, parseInput, uuidParamSchema } from "../../src/http/validation";

describe("validation helpers", () => {
  test("accepts a valid UUID param", () => {
    const id = "e025ee66-6c2e-4c62-9d63-5b02df43eedc";
    const result = parseInput(uuidParamSchema, { id });
    expect(result).toEqual({ ok: true, value: { id } });
  });

  test("rejects invalid and extra params", () => {
    expect(parseInput(uuidParamSchema, { id: "nope" }).ok).toBe(false);
    expect(
      parseInput(uuidParamSchema, {
        id: "e025ee66-6c2e-4c62-9d63-5b02df43eedc",
        extra: "nope",
      }).ok,
    ).toBe(false);
  });

  test("returns a stable error shape with field details", () => {
    const result = parseInput(uuidParamSchema, { id: "nope" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.body.error.code).toBe("invalid_request");
    expect(result.body.error.details?.[0]?.path).toBe("id");
  });

  test("treats a missing body as an empty object", () => {
    const schema = z.object({ title: z.string().optional() }).strict();
    expect(parseBody(schema, undefined)).toEqual({ ok: true, value: {} });
  });
});
