import { hashStreamKey } from "../channels/keys";
import type { MediaMtxAuth } from "./schemas";

export const MEDIA_PATH_PATTERN = /^live\/[A-Za-z0-9_-]{16,128}$/;

export function isValidMediaPath(path: string): boolean {
  return MEDIA_PATH_PATTERN.test(path);
}

export function parsePublishStreamKey(path: string): string | null {
  if (!isValidMediaPath(path)) return null;
  return path.slice("live/".length);
}

export function isPrivateIp(ip: string | null | undefined): boolean {
  if (!ip) return false;
  let value = ip.trim().toLowerCase();
  if (value.startsWith("::ffff:")) value = value.slice(7);
  if (value === "::1") return true;
  if (value.startsWith("fc") || value.startsWith("fd")) return true;

  const parts = value.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => Number(part));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return false;
  }

  const [a, b] = octets;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export type AuthDecision =
  | { ok: true }
  | {
      ok: false;
      status: 401 | 403 | 409 | 503;
      code: string;
      message: string;
    };

export type PublishDeps = {
  findChannelIdByKeyHash: (keyHash: string) => Promise<string | null>;
  startSession: (
    channelId: string,
  ) => Promise<
    | { ok: true; sessionId: string; resumed?: boolean }
    | { ok: false; reason: "duplicate" | "channel_missing" }
  >;
  bindMediaPath: (sessionId: string, mediaPath: string) => Promise<void>;
  abortSession: (sessionId: string, error: string) => Promise<void>;
};

export async function authorizePublish(
  auth: MediaMtxAuth,
  deps: PublishDeps,
): Promise<AuthDecision> {
  const streamKey = parsePublishStreamKey(auth.path);
  if (!streamKey) {
    return { ok: false, status: 401, code: "invalid_stream_key", message: "Invalid stream key" };
  }

  const channelId = await deps.findChannelIdByKeyHash(hashStreamKey(streamKey));
  if (!channelId) {
    return { ok: false, status: 401, code: "invalid_stream_key", message: "Invalid stream key" };
  }

  const started = await deps.startSession(channelId);
  if (!started.ok) {
    if (started.reason === "duplicate") {
      return {
        ok: false,
        status: 409,
        code: "publish_conflict",
        message: "Channel already has an active session",
      };
    }
    return { ok: false, status: 401, code: "invalid_stream_key", message: "Invalid stream key" };
  }

  try {
    await deps.bindMediaPath(started.sessionId, auth.path);
  } catch {
    // A brand-new session has no usable binding and must not stay active. A
    // resumed ending session is left to expire/finalize naturally if Redis is
    // unavailable rather than being marked errored mid-reconnect.
    if (!started.resumed) {
      await deps.abortSession(started.sessionId, "media_store_unavailable").catch(() => {});
    }
    return {
      ok: false,
      status: 503,
      code: "media_store_unavailable",
      message: "Playback binding unavailable",
    };
  }

  return { ok: true };
}

export function authorizePrivateAction(auth: MediaMtxAuth): AuthDecision {
  if (isPrivateIp(auth.ip)) {
    return { ok: true };
  }
  return { ok: false, status: 403, code: "forbidden", message: "Forbidden" };
}

export async function authorizeMediaMtx(
  auth: MediaMtxAuth,
  deps: PublishDeps,
): Promise<AuthDecision> {
  switch (auth.action) {
    case "publish":
      return authorizePublish(auth, deps);
    case "read":
    case "api":
    case "metrics":
      return authorizePrivateAction(auth);
    case "playback":
    case "pprof":
    case "ui":
      return { ok: false, status: 403, code: "forbidden", message: "Forbidden" };
  }
}
