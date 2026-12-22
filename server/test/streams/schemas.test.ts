import { describe, expect, test } from "bun:test";
import { createStreamBodySchema } from "../../src/streams/schemas";

describe("createStreamBodySchema", () => {
  test("allows an omitted title", () => {
    expect(createStreamBodySchema.safeParse({}).success).toBe(true);
  });

  test("trims a title", () => {
    const result = createStreamBodySchema.safeParse({ title: "  my stream  " });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.title).toBe("my stream");
  });

  test("rejects unknown fields", () => {
    expect(createStreamBodySchema.safeParse({ title: "ok", channelId: "x" }).success).toBe(false);
  });

  test("rejects a non-string or oversized title", () => {
    expect(createStreamBodySchema.safeParse({ title: 42 }).success).toBe(false);
    expect(createStreamBodySchema.safeParse({ title: "x".repeat(141) }).success).toBe(false);
  });
});
