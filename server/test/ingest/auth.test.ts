import { describe, expect, test } from "bun:test";
import { hashStreamKey } from "../../src/channels/keys";
import {
  authorizeMediaMtx,
  authorizePublish,
  isPrivateIp,
  isValidMediaPath,
  parsePublishStreamKey,
  type PublishDeps,
} from "../../src/ingest/auth";
import type { MediaMtxAuth } from "../../src/ingest/schemas";

const streamKey = `sk_live_${"a".repeat(32)}`;
const mediaPath = `live/${streamKey}`;

function auth(overrides: Partial<MediaMtxAuth> = {}): MediaMtxAuth {
  return {
    action: "publish",
    path: mediaPath,
    protocol: "rtmp",
    id: "conn-1",
    ip: "172.18.0.5",
    query: "",
    ...overrides,
  };
}

function deps(overrides: Partial<PublishDeps> = {}): PublishDeps {
  return {
    async findActiveKeyByHash(hash) {
      return hash === hashStreamKey(streamKey)
        ? { keyId: "key-1", channelId: "channel-1" }
        : null;
    },
    async startSession() {
      return { ok: true, sessionId: "session-1" };
    },
    async bindMediaPath() {
      return "bound";
    },
    async abortSession() {},
    ...overrides,
  };
}

describe("media path helpers", () => {
  test("accepts live stream key paths and extracts the key", () => {
    expect(isValidMediaPath(mediaPath)).toBe(true);
    expect(parsePublishStreamKey(mediaPath)).toBe(streamKey);
  });

  test("rejects paths that do not match the live namespace", () => {
    expect(isValidMediaPath("live/short")).toBe(false);
    expect(isValidMediaPath("other/sk_live_aaaaaaaaaaaaaaaa")).toBe(false);
    expect(isValidMediaPath("live/sk_live_aaaaaaaaaaaaaaaa/extra")).toBe(false);
    expect(isValidMediaPath("live/../sk_live_aaaaaaaaaaaaaaaa")).toBe(false);
    expect(parsePublishStreamKey("live/")).toBeNull();
  });
});

describe("isPrivateIp", () => {
  test("allows loopback and private ranges", () => {
    expect(isPrivateIp("127.0.0.1")).toBe(true);
    expect(isPrivateIp("::1")).toBe(true);
    expect(isPrivateIp("::")).toBe(true);
    expect(isPrivateIp("::ffff:10.1.2.3")).toBe(true);
    expect(isPrivateIp("::ffff:ac12:5")).toBe(true);
    expect(isPrivateIp("169.254.10.20")).toBe(true);
    expect(isPrivateIp("10.0.0.5")).toBe(true);
    expect(isPrivateIp("172.16.0.1")).toBe(true);
    expect(isPrivateIp("172.31.255.254")).toBe(true);
    expect(isPrivateIp("192.168.1.10")).toBe(true);
    expect(isPrivateIp("fd12:3456::1")).toBe(true);
    expect(isPrivateIp("fc00::1")).toBe(true);
    expect(isPrivateIp("fe80::1")).toBe(true);
    expect(isPrivateIp("febf:ffff::1")).toBe(true);
  });

  test("rejects public, malformed, and missing addresses", () => {
    expect(isPrivateIp("8.8.8.8")).toBe(false);
    expect(isPrivateIp("172.32.0.1")).toBe(false);
    expect(isPrivateIp("192.169.1.1")).toBe(false);
    expect(isPrivateIp("not-an-ip")).toBe(false);
    expect(isPrivateIp("300.1.1.1")).toBe(false);
    expect(isPrivateIp("fc")).toBe(false);
    expect(isPrivateIp("fd-stream")).toBe(false);
    expect(isPrivateIp("fe80")).toBe(false);
    expect(isPrivateIp("::ffff:8.8.8.8")).toBe(false);
    expect(isPrivateIp("2001:4860:4860::8888")).toBe(false);
    expect(isPrivateIp("fec0::1")).toBe(false);
    expect(isPrivateIp(null)).toBe(false);
    expect(isPrivateIp(undefined)).toBe(false);
  });
});

describe("authorizePublish", () => {
  test("accepts a valid key and binds the internal media path", async () => {
    let bound = null as { sessionId: string; path: string } | null;
    let startedWith = null as { channelId: string; keyId: string } | null;
    const decision = await authorizePublish(
      auth(),
      deps({
        async startSession(input) {
          startedWith = input;
          return { ok: true, sessionId: "session-1" };
        },
        async bindMediaPath(sessionId, path) {
          bound = { sessionId, path };
          return "bound";
        },
      }),
    );
    expect(decision).toEqual({ ok: true });
    expect(startedWith).toEqual({ channelId: "channel-1", keyId: "key-1" });
    expect(bound).toEqual({ sessionId: "session-1", path: mediaPath });
  });

  test("rejects malformed paths without touching the database", async () => {
    let called = false;
    const decision = await authorizePublish(
      auth({ path: "live/short" }),
      deps({
        async findActiveKeyByHash() {
          called = true;
          return { keyId: "key-1", channelId: "channel-1" };
        },
      }),
    );
    expect(decision.ok).toBe(false);
    expect(called).toBe(false);
  });

  test("rejects unknown or revoked keys", async () => {
    const decision = await authorizePublish(
      auth({ path: `live/${"sk_live_" + "b".repeat(32)}` }),
      deps(),
    );
    expect(decision.ok).toBe(false);
    if (decision.ok) return;
    expect(decision.status).toBe(401);
    expect(decision.code).toBe("invalid_stream_key");
  });

  test("rejects a key revoked between lookup and session creation", async () => {
    let bound = false;
    const decision = await authorizePublish(
      auth(),
      deps({
        async startSession() {
          return { ok: false, reason: "key_revoked" };
        },
        async bindMediaPath() {
          bound = true;
          return "bound";
        },
      }),
    );
    expect(decision.ok).toBe(false);
    if (decision.ok) return;
    expect(decision.status).toBe(401);
    expect(decision.code).toBe("invalid_stream_key");
    expect(bound).toBe(false);
  });

  test("rejects a publish whose session became inactive while binding", async () => {
    let aborted = false;
    const decision = await authorizePublish(
      auth(),
      deps({
        async bindMediaPath() {
          return "inactive";
        },
        async abortSession() {
          aborted = true;
        },
      }),
    );
    expect(decision.ok).toBe(false);
    if (decision.ok) return;
    expect(decision.status).toBe(401);
    expect(decision.code).toBe("invalid_stream_key");
    expect(aborted).toBe(false);
  });

  test("rejects duplicate active sessions", async () => {
    const decision = await authorizePublish(
      auth(),
      deps({
        async startSession() {
          return { ok: false, reason: "duplicate" };
        },
      }),
    );
    expect(decision.ok).toBe(false);
    if (decision.ok) return;
    expect(decision.status).toBe(409);
    expect(decision.code).toBe("publish_conflict");
  });

  test("does not abort a resumed ending session if its binding refresh fails", async () => {
    let aborted = false;
    const decision = await authorizePublish(
      auth(),
      deps({
        async startSession() {
          return { ok: true, sessionId: "session-1", resumed: true };
        },
        async bindMediaPath() {
          throw new Error("redis down");
        },
        async abortSession() {
          aborted = true;
        },
      }),
    );
    expect(decision.ok).toBe(false);
    if (decision.ok) return;
    expect(decision.status).toBe(503);
    expect(aborted).toBe(false);
  });

  test("aborts the session if the media binding cannot be stored", async () => {
    let aborted = null as { sessionId: string; error: string } | null;
    const decision = await authorizePublish(
      auth(),
      deps({
        async bindMediaPath() {
          throw new Error("redis down");
        },
        async abortSession(sessionId, error) {
          aborted = { sessionId, error };
        },
      }),
    );
    expect(decision.ok).toBe(false);
    if (decision.ok) return;
    expect(decision.status).toBe(503);
    expect(aborted).toEqual({ sessionId: "session-1", error: "media_store_unavailable" });
  });
});

describe("authorizeMediaMtx", () => {
  test("allows read, api, and metrics only from private addresses", async () => {
    for (const action of ["read", "api", "metrics"] as const) {
      expect(await authorizeMediaMtx(auth({ action, ip: "172.18.0.5" }), deps())).toEqual({
        ok: true,
      });
      expect(await authorizeMediaMtx(auth({ action, ip: "203.0.113.5" }), deps())).toMatchObject({
        ok: false,
        status: 403,
      });
    }
  });

  test("denies playback, pprof, and ui even from private addresses", async () => {
    for (const action of ["playback", "pprof", "ui"] as const) {
      expect(await authorizeMediaMtx(auth({ action, ip: "172.18.0.5" }), deps())).toMatchObject({
        ok: false,
        status: 403,
      });
    }
  });
});
