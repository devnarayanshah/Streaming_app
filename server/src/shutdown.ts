import type Redis from "ioredis";

export type ShutdownStep = {
  name: string;
  run: () => Promise<void> | void;
};

export type ShutdownLog = (
  message: string,
  meta?: Record<string, unknown>,
) => void;

export type ShutdownResult = {
  ok: boolean;
  timedOut: boolean;
  failedSteps: string[];
};

export type CreateShutdownOptions = {
  steps: ShutdownStep[];
  timeoutMs: number;
  log: ShutdownLog;
  onStart?: () => void;
  onTimeout?: () => void;
  setExitCode: (code: number) => void;
  forceExit: (code: number) => void;
};

export type SignalSource = {
  on(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  off(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
};

export type InstallShutdownSignalsOptions = {
  shutdown: (reason: string) => Promise<ShutdownResult>;
  log: ShutdownLog;
  forceExit: (code: number) => void;
  signals?: SignalSource;
};

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

export function createShutdown(
  options: CreateShutdownOptions,
): (reason: string) => Promise<ShutdownResult> {
  let shutdownPromise: Promise<ShutdownResult> | null = null;

  return (reason) => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = runShutdown(options, reason);
    return shutdownPromise;
  };
}

async function runShutdown(
  options: CreateShutdownOptions,
  reason: string,
): Promise<ShutdownResult> {
  options.log("shutdown started", { reason, timeoutMs: options.timeoutMs });

  try {
    options.onStart?.();
  } catch (error) {
    options.log("shutdown start hook failed", { errorName: errorName(error) });
  }

  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timeoutTimer = setTimeout(() => resolve("timeout"), options.timeoutMs);
    timeoutTimer.unref?.();
  });

  const failedSteps: string[] = [];
  let timedOut = false;

  for (const step of options.steps) {
    let stepPromise: Promise<void>;
    try {
      stepPromise = Promise.resolve(step.run());
    } catch (error) {
      failedSteps.push(step.name);
      options.log("shutdown step failed", {
        step: step.name,
        errorName: errorName(error),
      });
      continue;
    }

    try {
      const outcome = await Promise.race([
        stepPromise.then(() => "done" as const),
        timeoutPromise,
      ]);
      if (outcome === "timeout") {
        timedOut = true;
        break;
      }
    } catch (error) {
      failedSteps.push(step.name);
      options.log("shutdown step failed", {
        step: step.name,
        errorName: errorName(error),
      });
    }
  }

  if (timeoutTimer) clearTimeout(timeoutTimer);

  if (timedOut) {
    options.log("shutdown timed out; forcing exit", {
      reason,
      timeoutMs: options.timeoutMs,
    });
    try {
      options.onTimeout?.();
    } catch (error) {
      options.log("shutdown timeout hook failed", {
        errorName: errorName(error),
      });
    }
    options.forceExit(1);
    return { ok: false, timedOut: true, failedSteps };
  }

  if (failedSteps.length > 0) {
    options.log("shutdown completed with errors", { reason, failedSteps });
    options.setExitCode(1);
    return { ok: false, timedOut: false, failedSteps };
  }

  options.log("shutdown complete", { reason });
  return { ok: true, timedOut: false, failedSteps };
}

export function installShutdownSignals(
  options: InstallShutdownSignalsOptions,
): () => void {
  const source = options.signals ?? process;
  let signalled = false;

  const handleSignal = (signal: string) => {
    if (signalled) {
      options.log("second shutdown signal received; forcing exit", { signal });
      options.forceExit(1);
      return;
    }
    signalled = true;
    void options.shutdown(signal).catch((error) => {
      options.log("shutdown failed unexpectedly; forcing exit", {
        signal,
        errorName: errorName(error),
      });
      options.forceExit(1);
    });
  };

  const onSigint = () => handleSignal("SIGINT");
  const onSigterm = () => handleSignal("SIGTERM");

  source.on("SIGINT", onSigint);
  source.on("SIGTERM", onSigterm);

  return () => {
    source.off("SIGINT", onSigint);
    source.off("SIGTERM", onSigterm);
  };
}

export async function closeRedis(
  client: Redis,
  timeoutMs = 1000,
): Promise<void> {
  if ((client.status as string) === "end") return;

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      client.quit().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if ((client.status as string) !== "end") {
      try {
        client.disconnect();
      } catch {
        // Connection already closed.
      }
    }
  }
}
