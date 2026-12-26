export const SESSION_PROGRESS_KEY_PREFIX = "ingest:progress:";
export const SESSION_PROGRESS_TTL_MS = 24 * 60 * 60 * 1000;

export function sessionProgressKey(sessionId: string): string {
  return `${SESSION_PROGRESS_KEY_PREFIX}${sessionId}`;
}

export type MediaProgressInput = {
  sessionId: string;
  inboundBytes: number;
  now: Date;
};

export type MediaProgressObservation = {
  inboundBytes: number;
  lastAdvancedAt: Date;
  advanced: boolean;
};

// Tracks MediaMTX's per-path inbound byte counter by session. The reconciler
// compares lastAdvancedAt with its idle timeout so a publisher that stays
// connected without sending data is eventually ended. The key is in Redis so
// reconciler failover/restart keeps the original progress timestamp.
export interface MediaProgressStore {
  observe(input: MediaProgressInput): Promise<MediaProgressObservation>;
  clearSessionProgress(sessionId: string): Promise<void>;
}
