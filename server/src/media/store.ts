export const SESSION_MEDIA_KEY_PREFIX = "hls:session:";
export const SESSION_MEDIA_TTL_SECONDS = 7 * 24 * 60 * 60;

export function sessionMediaKey(sessionId: string): string {
  return `${SESSION_MEDIA_KEY_PREFIX}${sessionId}`;
}

// Maps a public stream session to the internal MediaMTX path that holds the
// session's HLS files. The internal path contains the stream key, so it stays
// in Redis (ephemeral) and never reaches the public API or viewer.
export interface MediaStore {
  setSessionMediaPath(sessionId: string, mediaPath: string, ttlSeconds: number): Promise<void>;
  getSessionMediaPath(sessionId: string): Promise<string | null>;
  // Extends the TTL only when the binding still exists. Never recreates it,
  // so a refresh racing with session cleanup cannot resurrect a deleted key.
  refreshSessionMediaPath(sessionId: string, ttlSeconds: number): Promise<boolean>;
  deleteSessionMediaPath(sessionId: string): Promise<void>;
}
