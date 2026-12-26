import { isIP } from "node:net";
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

function parseIpv4(value: string): number[] | null {
  if (isIP(value) !== 4) return null;
  const parts = value.split(".").map(Number);
  if (parts.length !== 4) return null;
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null;
  }
  return parts;
}

function isPrivateIpv4(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === undefined || b === undefined) return false;
  if (a === 0) return true;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function parseIpv6(value: string): number[] | null {
  if (isIP(value) !== 6) return null;
  const zoneIndex = value.indexOf("%");
  let text = zoneIndex >= 0 ? value.slice(0, zoneIndex) : value;

  const lastColon = text.lastIndexOf(":");
  const lastPart = text.slice(lastColon + 1);
  if (lastPart.includes(".")) {
    const embedded = parseIpv4(lastPart);
    if (!embedded) return null;
    const high = ((embedded[0]! << 8) | embedded[1]!).toString(16);
    const low = ((embedded[2]! << 8) | embedded[3]!).toString(16);
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const doubleColon = text.indexOf("::");
  let groups: string[];
  if (doubleColon >= 0) {
    const left = text.slice(0, doubleColon);
    const right = text.slice(doubleColon + 2);
    const leftParts = left ? left.split(":") : [];
    const rightParts = right ? right.split(":") : [];
    const missing = 8 - leftParts.length - rightParts.length;
    if (missing < 0) return null;
    groups = [...leftParts, ...Array<string>(missing).fill("0"), ...rightParts];
  } else {
    groups = text.split(":");
  }

  if (groups.length !== 8) return null;
  const numbers: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    numbers.push(Number.parseInt(group, 16));
  }
  return numbers;
}

function isPrivateIpv6(groups: number[]): boolean {
  if (groups.length !== 8) return false;
  const allZeroPrefix = (count: number) =>
    groups.slice(0, count).every((group) => group === 0);

  // Unspecified (`::`) and loopback (`::1`).
  if (allZeroPrefix(7) && (groups[7] === 0 || groups[7] === 1)) return true;

  // IPv4-mapped (`::ffff:0:0/96`) and IPv4-compatible (`::/96`) addresses
  // inherit the IPv4 range rules.
  if (allZeroPrefix(5) && (groups[5] === 0xffff || groups[5] === 0)) {
    const a = groups[6]! >> 8;
    const b = groups[6]! & 0xff;
    const c = groups[7]! >> 8;
    const d = groups[7]! & 0xff;
    return isPrivateIpv4([a, b, c, d]);
  }

  const first = groups[0]!;
  // Unique local (`fc00::/7`) and link-local (`fe80::/10`).
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  return false;
}

export function isPrivateIp(ip: string | null | undefined): boolean {
  if (!ip) return false;
  const value = ip.trim();
  const kind = isIP(value);
  if (kind === 4) {
    const octets = parseIpv4(value);
    return octets ? isPrivateIpv4(octets) : false;
  }
  if (kind === 6) {
    const groups = parseIpv6(value);
    return groups ? isPrivateIpv6(groups) : false;
  }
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

export type ActivePublishKey = {
  keyId: string;
  channelId: string;
};

export type BindMediaPathResult = "bound" | "inactive";

export type PublishDeps = {
  findActiveKeyByHash: (keyHash: string) => Promise<ActivePublishKey | null>;
  startSession: (input: { channelId: string; keyId: string }) => Promise<
    | { ok: true; sessionId: string; resumed?: boolean }
    | { ok: false; reason: "duplicate" | "channel_missing" | "key_revoked" }
  >;
  bindMediaPath: (sessionId: string, mediaPath: string) => Promise<BindMediaPathResult>;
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

  const activeKey = await deps.findActiveKeyByHash(hashStreamKey(streamKey));
  if (!activeKey) {
    return { ok: false, status: 401, code: "invalid_stream_key", message: "Invalid stream key" };
  }

  const started = await deps.startSession(activeKey);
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

  let bindResult: BindMediaPathResult;
  try {
    bindResult = await deps.bindMediaPath(started.sessionId, auth.path);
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

  if (bindResult === "inactive") {
    // The session was ended while its binding was being stored (for example,
    // a concurrent key rotation). The caller cleaned up the binding; reject
    // the publisher instead of allowing it to start.
    return { ok: false, status: 401, code: "invalid_stream_key", message: "Invalid stream key" };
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
