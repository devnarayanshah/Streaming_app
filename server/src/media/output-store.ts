export const SESSION_OUTPUT_KEY_PREFIX = "hls:output:";
export const SESSION_OUTPUT_TTL_SECONDS = 7 * 24 * 60 * 60;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RUN_RE = /^[1-9][0-9]{0,5}$/;

export function sessionOutputKey(sessionId: string): string {
  return `${SESSION_OUTPUT_KEY_PREFIX}${sessionId}`;
}

export function buildSessionOutputPath(sessionId: string, run: number): string {
  if (!UUID_RE.test(sessionId)) {
    throw new Error("invalid session id");
  }
  if (!Number.isInteger(run) || run < 1 || run > 999_999) {
    throw new Error("invalid worker run");
  }
  return `worker/${sessionId}/${run}`;
}

export type ParsedSessionOutputPath = {
  sessionId: string;
  run: number;
};

export function parseSessionOutputPath(
  sessionId: string,
  value: string | null,
): ParsedSessionOutputPath | null {
  if (!value) return null;
  if (!UUID_RE.test(sessionId)) return null;
  const prefix = `worker/${sessionId}/`;
  if (!value.startsWith(prefix)) return null;
  const runPart = value.slice(prefix.length);
  if (!RUN_RE.test(runPart)) return null;
  const run = Number(runPart);
  if (!Number.isSafeInteger(run) || run < 1) return null;
  return { sessionId, run };
}

// Maps a public stream session to the active worker output run
// (`worker/<sessionId>/<run>`). The origin uses this binding to select
// worker-generated master/variant playlists instead of Phase 1 passthrough
// HLS. It lives only in Redis so ended sessions can be revoked immediately.
export interface MediaOutputStore {
  setSessionOutputPath(sessionId: string, outputPath: string, ttlSeconds: number): Promise<void>;
  getSessionOutputPath(sessionId: string): Promise<string | null>;
  deleteSessionOutputPath(sessionId: string): Promise<void>;
}
