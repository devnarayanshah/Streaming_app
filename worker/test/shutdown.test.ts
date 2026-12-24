import { describe, expect, test } from "bun:test";
import {
  closeRedis,
  createShutdown,
  installShutdownSignals,
  type ShutdownLog,
  type SignalSource,
} from "../src/shutdown";

function recordingLog() {
  const entries: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const log: ShutdownLog = (message, meta) => {
    entries.push({ message, meta });
  };
  return { entries, log };
}

function createSignals() {
  const listeners = new Map<"SIGINT" | "SIGTERM", Array<() => void>>([
    ["SIGINT", []],
    ["SIGTERM", []],
  ]);
  const source: SignalSource = {
    on(event, listener) {
      listeners.get(event)?.push(listener);
    },
    off(event, listener) {
      const current = listeners.get(event) ?? [];
      listeners.set(
        event,
        current.filter((candidate) => candidate !== listener),
      );
    },
  };
  return {
    source,
    emit(event: "SIGINT" | "SIGTERM") {
      for (const listener of [...(listeners.get(event) ?? [])]) listener();
    },
    listenerCount(event: "SIGINT" | "SIGTERM") {
      return listeners.get(event)?.length ?? 0;
    },
  };
}

describe("createShutdown", () => {
  test("runs steps in order once and shares the in-flight promise", async () => {
    const { entries, log } = recordingLog();
    const order: string[] = [];
    const exitCodes: number[] = [];
    const forced: number[] = [];

    const shutdown = createShutdown({
      timeoutMs: 1000,
      log,
      steps: [
        {
          name: "one",
          run: async () => {
            order.push("one-start");
            await Bun.sleep(5);
            order.push("one-end");
          },
        },
        { name: "two", run: () => void order.push("two") },
      ],
      setExitCode: (code) => exitCodes.push(code),
      forceExit: (code) => forced.push(code),
    });

    const first = shutdown("SIGTERM");
    const second = shutdown("SIGINT");
    expect(first).toBe(second);
    const result = await first;

    expect(result).toEqual({ ok: true, timedOut: false, failedSteps: [] });
    expect(order).toEqual(["one-start", "one-end", "two"]);
    expect(exitCodes).toEqual([]);
    expect(forced).toEqual([]);
    expect(entries[entries.length - 1]?.message).toBe("shutdown complete");
  });

  test("continues after failures, logs only error names, and sets exit code", async () => {
    const { entries, log } = recordingLog();
    const order: string[] = [];
    const exitCodes: number[] = [];
    const forced: number[] = [];

    const shutdown = createShutdown({
      timeoutMs: 1000,
      log,
      steps: [
        {
          name: "sync-failure",
          run: () => {
            order.push("sync-failure");
            throw new Error("secret-token-value");
          },
        },
        {
          name: "async-failure",
          run: async () => {
            order.push("async-failure");
            throw new TypeError("another-secret");
          },
        },
        { name: "final", run: () => void order.push("final") },
      ],
      setExitCode: (code) => exitCodes.push(code),
      forceExit: (code) => forced.push(code),
    });

    const result = await shutdown("SIGTERM");

    expect(result).toEqual({
      ok: false,
      timedOut: false,
      failedSteps: ["sync-failure", "async-failure"],
    });
    expect(order).toEqual(["sync-failure", "async-failure", "final"]);
    expect(exitCodes).toEqual([1]);
    expect(forced).toEqual([]);
    expect(JSON.stringify(entries)).not.toContain("secret");
    expect(entries.filter((entry) => entry.message === "shutdown step failed")).toEqual([
      {
        message: "shutdown step failed",
        meta: { step: "sync-failure", errorName: "Error" },
      },
      {
        message: "shutdown step failed",
        meta: { step: "async-failure", errorName: "TypeError" },
      },
    ]);
  });

  test("enforces the deadline, runs timeout cleanup, and forces exit", async () => {
    const { entries, log } = recordingLog();
    const forced: number[] = [];
    let timeoutHookCalls = 0;

    const shutdown = createShutdown({
      timeoutMs: 10,
      log,
      onTimeout: () => {
        timeoutHookCalls += 1;
      },
      steps: [
        { name: "hung", run: () => new Promise<void>(() => {}) },
        { name: "never", run: () => { throw new Error("must not run"); } },
      ],
      setExitCode: () => {
        throw new Error("must not set regular exit code on timeout");
      },
      forceExit: (code) => forced.push(code),
    });

    const result = await shutdown("SIGTERM");

    expect(result).toEqual({ ok: false, timedOut: true, failedSteps: [] });
    expect(timeoutHookCalls).toBe(1);
    expect(forced).toEqual([1]);
    expect(entries[entries.length - 1]?.message).toBe(
      "shutdown timed out; forcing exit",
    );
  });
});

describe("installShutdownSignals", () => {
  test("starts shutdown once and force exits on a second signal", async () => {
    const { log } = recordingLog();
    const signals = createSignals();
    const reasons: string[] = [];
    const forced: number[] = [];

    const uninstall = installShutdownSignals({
      signals: signals.source,
      log,
      forceExit: (code) => forced.push(code),
      shutdown: async (reason) => {
        reasons.push(reason);
        return new Promise(() => {});
      },
    });

    signals.emit("SIGTERM");
    signals.emit("SIGINT");
    expect(reasons).toEqual(["SIGTERM"]);
    expect(forced).toEqual([1]);

    uninstall();
    expect(signals.listenerCount("SIGINT")).toBe(0);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
  });

  test("force exits if shutdown rejects unexpectedly", async () => {
    const { log } = recordingLog();
    const signals = createSignals();
    const forced: number[] = [];

    installShutdownSignals({
      signals: signals.source,
      log,
      forceExit: (code) => forced.push(code),
      shutdown: async () => {
        throw new Error("unexpected");
      },
    });

    signals.emit("SIGTERM");
    await Bun.sleep(1);
    expect(forced).toEqual([1]);
  });
});

describe("closeRedis", () => {
  test("quits and skips disconnect when the client reaches end", async () => {
    let disconnects = 0;
    const client = {
      status: "ready",
      async quit() {
        client.status = "end";
        return "OK";
      },
      disconnect() {
        disconnects += 1;
      },
    };

    await closeRedis(client as never, 50);
    expect(disconnects).toBe(0);
  });

  test("falls back to disconnect when quit fails", async () => {
    let disconnects = 0;
    const client = {
      status: "ready",
      async quit(): Promise<"OK"> {
        throw new Error("connection closed");
      },
      disconnect() {
        disconnects += 1;
      },
    };

    await closeRedis(client as never, 50);
    expect(disconnects).toBe(1);
  });
});
