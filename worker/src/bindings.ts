import type Redis from "ioredis";

export const SESSION_MEDIA_KEY_PREFIX = "hls:session:";
export const SESSION_OUTPUT_KEY_PREFIX = "hls:output:";
export const WORKER_LEASE_KEY_PREFIX = "worker:lease:";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MEDIA_PATH_RE = /^live\/[A-Za-z0-9_-]{16,128}$/;
const RUN_RE = /^[1-9][0-9]{0,5}$/;

export function sessionMediaKey(sessionId: string): string {
  return `${SESSION_MEDIA_KEY_PREFIX}${sessionId}`;
}

export function sessionOutputKey(sessionId: string): string {
  return `${SESSION_OUTPUT_KEY_PREFIX}${sessionId}`;
}

export function workerLeaseKey(sessionId: string): string {
  return `${WORKER_LEASE_KEY_PREFIX}${sessionId}`;
}

export function validateMediaPath(value: string | null): string | null {
  if (!value) return null;
  return MEDIA_PATH_RE.test(value) ? value : null;
}

export function buildIngestUrl(rtspBaseUrl: string, mediaPath: string): string {
  if (!validateMediaPath(mediaPath)) {
    throw new Error("invalid media path");
  }
  return `${rtspBaseUrl.replace(/\/+$/, "")}/${mediaPath}`;
}

export function buildOutputPath(sessionId: string, run: number): string {
  if (!UUID_RE.test(sessionId)) {
    throw new Error("invalid session id");
  }
  if (!Number.isInteger(run) || run < 1 || run > 999_999) {
    throw new Error("invalid worker run");
  }
  return `worker/${sessionId}/${run}`;
}

export function parseOutputPath(
  sessionId: string,
  value: string | null,
): { sessionId: string; run: number } | null {
  if (!value || !UUID_RE.test(sessionId)) return null;
  const prefix = `worker/${sessionId}/`;
  if (!value.startsWith(prefix)) return null;
  const runPart = value.slice(prefix.length);
  if (!RUN_RE.test(runPart)) return null;
  const run = Number(runPart);
  if (!Number.isSafeInteger(run) || run < 1) return null;
  return { sessionId, run };
}

// Only the current lease owner/attempt/fence may publish an output binding.
// This prevents a stale worker (whose Redis lease expired and was fenced) from
// clobbering a newer worker's output.
export const SET_OUTPUT_BINDING_SCRIPT = `
local leaseKey = KEYS[1]
local outputKey = KEYS[2]
local owner = ARGV[1]
local attempt = ARGV[2]
local fence = ARGV[3]
local value = ARGV[4]
local ttlSeconds = tonumber(ARGV[5])

if redis.call("HGET", leaseKey, "owner") ~= owner then return 0 end
if redis.call("HGET", leaseKey, "attempt") ~= attempt then return 0 end
if redis.call("HGET", leaseKey, "fence") ~= fence then return 0 end
redis.call("SET", outputKey, value, "EX", ttlSeconds)
return 1
`;

export const DELETE_OUTPUT_BINDING_IF_OWNED_SCRIPT = `
local current = redis.call("GET", KEYS[1])
if not current then return 1 end
if current == ARGV[1] then
  redis.call("DEL", KEYS[1])
  return 1
end
return 0
`;

export type OutputBindingInput = {
  sessionId: string;
  run: number;
  attempt: number;
  workerId: string;
  fence: number;
  ttlSeconds: number;
};

export async function publishOutputBinding(
  redis: Redis,
  input: OutputBindingInput,
): Promise<boolean> {
  const outputPath = buildOutputPath(input.sessionId, input.run);
  const raw = await redis.eval(
    SET_OUTPUT_BINDING_SCRIPT,
    2,
    workerLeaseKey(input.sessionId),
    sessionOutputKey(input.sessionId),
    input.workerId,
    String(input.attempt),
    String(input.fence),
    outputPath,
    String(input.ttlSeconds),
  );
  return Number(raw) === 1;
}

export async function deleteOutputBindingIfOwned(
  redis: Redis,
  sessionId: string,
  outputPath: string,
): Promise<boolean> {
  const raw = await redis.eval(
    DELETE_OUTPUT_BINDING_IF_OWNED_SCRIPT,
    1,
    sessionOutputKey(sessionId),
    outputPath,
  );
  return Number(raw) === 1;
}
