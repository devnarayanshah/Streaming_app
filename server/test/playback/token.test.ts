import { describe, expect, test } from "bun:test";
import { createPlaybackToken, isPlaybackTokenLengthValid } from "../../src/playback/token";

const secret = "p".repeat(32);
const sessionId = "33333333-3333-4333-8333-333333333333";

describe("playback tokens", () => {
  test("produces a stable versioned HMAC token and ISO expiry", () => {
    const issued = createPlaybackToken({
      sessionId,
      secret,
      ttlMs: 120_000,
      now: new Date(1_700_000_000_000),
    });
    expect(issued).toEqual({
      token:
        "v1.eyJzaWQiOiIzMzMzMzMzMy0zMzMzLTQzMzMtODMzMy0zMzMzMzMzMzMzMzMiLCJleHAiOjE3MDAwMDAxMjB9.kMcgyVgz0hkcHkz5c1Sh0wBR2r25vrLsKu87YDdRpNg",
      expiresAt: "2023-11-14T22:15:20.000Z",
    });
    expect(isPlaybackTokenLengthValid(issued.token)).toBe(true);
  });

  test("changes the signature with the secret and payload", () => {
    const now = new Date(1_700_000_000_000);
    const first = createPlaybackToken({ sessionId, secret, ttlMs: 60_000, now });
    const otherSecret = createPlaybackToken({
      sessionId,
      secret: "q".repeat(32),
      ttlMs: 60_000,
      now,
    });
    const otherSession = createPlaybackToken({
      sessionId: "44444444-4444-4444-8444-444444444444",
      secret,
      ttlMs: 60_000,
      now,
    });
    expect(otherSecret.token).not.toBe(first.token);
    expect(otherSession.token).not.toBe(first.token);
    expect(otherSecret.expiresAt).toBe(first.expiresAt);
  });

  test("rounds expiry down to the second boundary", () => {
    const issued = createPlaybackToken({
      sessionId,
      secret,
      ttlMs: 10_000,
      now: new Date(1_700_000_000_900),
    });
    expect(issued.expiresAt).toBe("2023-11-14T22:13:30.000Z");
  });
});
