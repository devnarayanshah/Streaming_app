import { z } from "zod";
import { AbortError, abortableDelay } from "./abort";
import type { Logger } from "./logger";

export type WorkerLease = {
  sessionId: string;
  attempt: number;
  workerId: string;
  fence: number;
  ttlMs: number;
};

export type LeaseToken = {
  sessionId: string;
  attempt: number;
  workerId: string;
  fence: number;
};

export type ApiTransient = { kind: "transient"; reason: string };

export type AcquireLeaseResult =
  | { kind: "ok"; lease: WorkerLease }
  | { kind: "rejected"; status: number; code: string | null }
  | ApiTransient;

export type HeartbeatResult =
  | { kind: "ok" }
  | { kind: "session_ended"; code: string }
  | { kind: "lease_lost" }
  | { kind: "fatal"; status: number; code: string | null }
  | ApiTransient;

export type ReleaseResult =
  | { kind: "ok" }
  | { kind: "lease_lost" }
  | { kind: "rejected"; status: number; code: string | null }
  | ApiTransient;

export type WorkerDegradeReason =
  | "preflight_rejected"
  | "probe_failed"
  | "transcoder_failed";

export type DegradeReportResult =
  | { kind: "ok" }
  | { kind: "lease_lost" }
  | { kind: "rejected"; status: number; code: string | null }
  | ApiTransient;

export type HeartbeatOutcome =
  | "ok"
  | "transient"
  | "session_ended"
  | "lease_lost"
  | "fatal";

export type LeaseTerminalState = "session_ended" | "lease_lost" | "fatal";

const leaseSchema = z.object({
  sessionId: z.uuid(),
  attempt: z.number().int().min(1),
  workerId: z.string().min(1),
  fence: z.number().int().min(1),
  ttlMs: z.number().int().min(1),
});

const acquireResponseSchema = z.object({
  ok: z.literal(true),
  lease: leaseSchema,
});

const errorEnvelopeSchema = z.object({
  error: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

const SESSION_ENDED_CODES = new Set([
  "session_not_active",
  "session_not_found",
  "attempt_mismatch",
]);

function errorCodeFromBody(body: unknown): string | null {
  const parsed = errorEnvelopeSchema.safeParse(body);
  const code = parsed.success ? parsed.data.error?.code : undefined;
  return typeof code === "string" ? code : null;
}

export class WorkerApiClient {
  constructor(
    private readonly options: {
      baseUrl: string;
      secret: string;
      fetchImpl?: typeof fetch;
      timeoutMs?: number;
    },
  ) {}

  private async post(
    path: string,
    body: Record<string, unknown>,
  ): Promise<
    | { kind: "response"; response: Response; json: unknown }
    | ApiTransient
  > {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const timeoutMs = this.options.timeoutMs ?? 5000;
    let response: Response;
    try {
      response = await fetchImpl(`${this.options.baseUrl}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-worker-secret": this.options.secret,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return {
        kind: "transient",
        reason: error instanceof Error ? error.name : "network_error",
      };
    }

    let json: unknown = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    return { kind: "response", response, json };
  }

  async acquire(body: {
    sessionId: string;
    attempt: number;
    workerId: string;
  }): Promise<AcquireLeaseResult> {
    const result = await this.post("/internal/workers/lease", body);
    if (result.kind === "transient") return result;

    const { response, json } = result;
    if (response.ok) {
      const parsed = acquireResponseSchema.safeParse(json);
      if (!parsed.success) {
        return { kind: "transient", reason: "invalid_response" };
      }
      return { kind: "ok", lease: parsed.data.lease };
    }
    if (response.status >= 500) {
      return { kind: "transient", reason: `http_${response.status}` };
    }
    return {
      kind: "rejected",
      status: response.status,
      code: errorCodeFromBody(json),
    };
  }

  async heartbeat(token: LeaseToken): Promise<HeartbeatResult> {
    const result = await this.post("/internal/workers/heartbeat", token);
    if (result.kind === "transient") return result;

    const { response, json } = result;
    if (response.ok) {
      return { kind: "ok" };
    }
    if (response.status >= 500) {
      return { kind: "transient", reason: `http_${response.status}` };
    }

    const code = errorCodeFromBody(json);
    if (response.status === 409 && code === "lease_lost") {
      return { kind: "lease_lost" };
    }
    if (
      (response.status === 409 || response.status === 404) &&
      code !== null &&
      SESSION_ENDED_CODES.has(code)
    ) {
      return { kind: "session_ended", code };
    }
    return { kind: "fatal", status: response.status, code };
  }

  async release(token: LeaseToken): Promise<ReleaseResult> {
    const result = await this.post("/internal/workers/release", token);
    if (result.kind === "transient") return result;

    const { response, json } = result;
    if (response.ok) {
      return { kind: "ok" };
    }
    if (response.status >= 500) {
      return { kind: "transient", reason: `http_${response.status}` };
    }
    const code = errorCodeFromBody(json);
    if (response.status === 409 && code === "lease_lost") {
      return { kind: "lease_lost" };
    }
    return { kind: "rejected", status: response.status, code };
  }

  async reportDegraded(
    token: LeaseToken,
    reason: WorkerDegradeReason,
  ): Promise<DegradeReportResult> {
    const result = await this.post("/internal/workers/status", {
      ...token,
      status: "degraded",
      reason,
    });
    if (result.kind === "transient") return result;

    const { response, json } = result;
    if (response.ok) {
      return { kind: "ok" };
    }
    if (response.status >= 500) {
      return { kind: "transient", reason: `http_${response.status}` };
    }
    const code = errorCodeFromBody(json);
    if (response.status === 409 && code === "lease_lost") {
      return { kind: "lease_lost" };
    }
    return { kind: "rejected", status: response.status, code };
  }
}

export type AcquireLeaseFinalResult =
  | { kind: "ok"; lease: WorkerLease }
  | { kind: "rejected"; status: number; code: string | null }
  | { kind: "stopped" };

export async function acquireLeaseWithRetry({
  client,
  sessionId,
  attempt,
  workerId,
  signal,
  retryMinMs = 500,
  retryMaxMs = 5000,
  log,
}: {
  client: Pick<WorkerApiClient, "acquire">;
  sessionId: string;
  attempt: number;
  workerId: string;
  signal: AbortSignal;
  retryMinMs?: number;
  retryMaxMs?: number;
  log?: (message: string, meta: Record<string, unknown>) => void;
}): Promise<AcquireLeaseFinalResult> {
  let delay = retryMinMs;
  let lastReason = "unavailable";
  while (!signal.aborted) {
    let result: AcquireLeaseResult;
    try {
      result = await client.acquire({ sessionId, attempt, workerId });
    } catch (error) {
      result = {
        kind: "transient",
        reason: error instanceof Error ? error.name : "unexpected_error",
      };
    }
    if (result.kind === "ok" || result.kind === "rejected") {
      return result;
    }

    if (result.reason !== lastReason) {
      log?.("lease acquire unavailable; retrying", {
        sessionId,
        attempt,
        reason: result.reason,
      });
      lastReason = result.reason;
    }

    try {
      await abortableDelay(delay, signal);
    } catch (error) {
      if (error instanceof AbortError) return { kind: "stopped" };
      throw error;
    }
    delay = Math.min(retryMaxMs, delay * 2);
  }
  return { kind: "stopped" };
}

export class LeaseKeeper {
  private state: "active" | LeaseTerminalState = "active";
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<HeartbeatOutcome> | null = null;
  private lastTransientLogAt = 0;
  private suppressedTransientLogs = 0;

  constructor(
    private readonly options: {
      client: Pick<WorkerApiClient, "heartbeat" | "release">;
      lease: WorkerLease;
      intervalMs?: number;
      onTerminal?: (state: LeaseTerminalState) => void;
      onTransient?: (reason: string, suppressed: number) => void;
      log?: Logger;
    },
  ) {}

  get active(): boolean {
    return this.state === "active";
  }

  get terminalState(): LeaseTerminalState | null {
    return this.state === "active" ? null : this.state;
  }

  get lease(): WorkerLease {
    return this.options.lease;
  }

  start(): void {
    if (this.timer) return;
    const lease = this.options.lease;
    const intervalMs =
      this.options.intervalMs ??
      Math.min(Math.max(Math.floor(lease.ttlMs / 3), 500), 5000);
    this.timer = setInterval(() => {
      void this.checkNow();
    }, intervalMs);
    this.timer.unref?.();
  }

  private markTerminal(state: LeaseTerminalState): void {
    if (this.state !== "active") return;
    this.state = state;
    this.options.onTerminal?.(state);
  }

  checkNow(): Promise<HeartbeatOutcome> {
    if (this.state !== "active") {
      return Promise.resolve(this.state);
    }
    if (this.inFlight) return this.inFlight;

    const lease = this.options.lease;
    this.inFlight = (async (): Promise<HeartbeatOutcome> => {
      let result: HeartbeatResult;
      try {
        result = await this.options.client.heartbeat({
          sessionId: lease.sessionId,
          attempt: lease.attempt,
          workerId: lease.workerId,
          fence: lease.fence,
        });
      } catch (error) {
        result = {
          kind: "transient",
          reason: error instanceof Error ? error.name : "unexpected_error",
        };
      }

      if (result.kind === "ok") {
        return "ok";
      }
      if (result.kind === "transient") {
        this.reportTransient(result.reason);
        return "transient";
      }
      if (result.kind === "lease_lost") {
        this.markTerminal("lease_lost");
        return "lease_lost";
      }
      if (result.kind === "session_ended") {
        this.markTerminal("session_ended");
        return "session_ended";
      }
      this.markTerminal("fatal");
      return "fatal";
    })().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private reportTransient(reason: string): void {
    const now = Date.now();
    if (now - this.lastTransientLogAt >= 10_000) {
      const suppressed = this.suppressedTransientLogs;
      this.suppressedTransientLogs = 0;
      this.lastTransientLogAt = now;
      if (this.options.onTransient) {
        this.options.onTransient(reason, suppressed);
      } else {
        this.options.log?.warn("lease heartbeat failed; continuing", {
          reason,
          suppressed,
        });
      }
    } else {
      this.suppressedTransientLogs += 1;
    }
  }

  // Master publication requires a successful lease renewal immediately
  // before the atomic master swap/output binding write.
  async ensureFreshForPublish(): Promise<boolean> {
    if (this.state !== "active") return false;
    const outcome = await this.checkNow();
    return outcome === "ok" && this.state === "active";
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight.catch(() => {});
    }
  }

  async release(): Promise<
    "released" | "lease_lost" | "skipped" | "failed"
  > {
    if (this.state === "lease_lost" || this.state === "fatal") {
      return "skipped";
    }
    const lease = this.options.lease;
    try {
      const result = await this.options.client.release({
        sessionId: lease.sessionId,
        attempt: lease.attempt,
        workerId: lease.workerId,
        fence: lease.fence,
      });
      if (result.kind === "ok") return "released";
      if (result.kind === "lease_lost") {
        this.state = "lease_lost";
        return "lease_lost";
      }
      return "failed";
    } catch {
      return "failed";
    }
  }
}
