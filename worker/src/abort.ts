export class AbortError extends Error {
  constructor(message = "aborted") {
    super(message);
    this.name = "AbortError";
  }
}

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new AbortError());
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export type JobStopReason = "shutdown" | "session_ended" | "lease_lost" | "fatal";

// One shared abort latch for a job. Lease loss/session end/shutdown all stop
// the encoder, but the original reason is preserved so cleanup knows whether
// to release the lease and whether the stream entry may be ACKed.
export class JobControl {
  private controller = new AbortController();
  private stopReason: JobStopReason | null = null;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get reason(): JobStopReason | null {
    return this.stopReason;
  }

  abort(reason: JobStopReason): void {
    if (this.stopReason !== null) return;
    this.stopReason = reason;
    this.controller.abort();
  }
}
