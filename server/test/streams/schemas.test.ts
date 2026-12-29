import { describe, expect, test } from "bun:test";
import {
  createStreamBodySchema,
  viewerHeartbeatBodySchema,
} from "../../src/streams/schemas";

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

describe("viewerHeartbeatBodySchema", () => {
  const viewerId = "22222222-2222-4222-8222-222222222222";

  test("accepts a UUID viewer ID and trims nothing else", () => {
    const parsed = viewerHeartbeatBodySchema.safeParse({ viewerId });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toEqual({ viewerId });
  });

  test("rejects missing, malformed, and unknown fields", () => {
    expect(viewerHeartbeatBodySchema.safeParse({}).success).toBe(false);
    expect(viewerHeartbeatBodySchema.safeParse({ viewerId: "not-a-uuid" }).success).toBe(false);
    expect(
      viewerHeartbeatBodySchema.safeParse({ viewerId, streamId: viewerId }).success,
    ).toBe(false);
  });
});
