import { describe, expect, test } from "bun:test";
import { abortableDelay } from "../src/abort";
import {
  LeaseKeeper,
  WorkerApiClient,
  acquireLeaseWithRetry,
  type HeartbeatResult,
  type LeaseToken,
} from "../src/lease";
import { deferred } from "./helpers";

const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const workerId = "worker-test";
const lease = {
  sessionId,
  attempt: 2,
  workerId,
  fence: 7,
  ttlMs: 15_000,
};
const token: LeaseToken = { sessionId, attempt: 2, workerId, fence: 7 };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeFetch(handler: (url: string, init: RequestInit) => Promise<Response> | Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function client(fetchImpl: typeof fetch) {
  return new WorkerApiClient({
    baseUrl: "http://api.internal:8000",
    secret: "worker-secret-0123456789abcdef",
    fetchImpl,
    timeoutMs: 1000,
  });
}

describe("WorkerApiClient", () => {
  test("acquires a lease with secret header and validated payload", async () => {
    const { calls, fetchImpl } = fakeFetch(() =>
      jsonResponse({ ok: true, lease }),
    );
    const result = await client(fetchImpl).acquire({
      sessionId,
      attempt: 2,
      workerId,
    });

    expect(result).toEqual({ kind: "ok", lease });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://api.internal:8000/internal/workers/lease");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.headers).toMatchObject({
      "x-worker-secret": "worker-secret-0123456789abcdef",
      "content-type": "application/json",
    });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      sessionId,
      attempt: 2,
      workerId,
    });
  });

  test("treats malformed success responses and 5xx as transient", async () => {
    const malformed = await client(fakeFetch(() => jsonResponse({ ok: true })).fetchImpl).acquire({
      sessionId,
      attempt: 2,
      workerId,
    });
    expect(malformed).toEqual({ kind: "transient", reason: "invalid_response" });

    const serverError = await client(
      fakeFetch(() => jsonResponse({ error: { code: "internal" } }, 503)).fetchImpl,
    ).acquire({ sessionId, attempt: 2, workerId });
    expect(serverError).toEqual({ kind: "transient", reason: "http_503" });

    const network = await client(
      fakeFetch(() => {
        throw new Error("offline");
      }).fetchImpl,
    ).acquire({ sessionId, attempt: 2, workerId });
    expect(network).toEqual({ kind: "transient", reason: "Error" });
  });

  test("returns rejected acquire with error code", async () => {
    const result = await client(
      fakeFetch(() =>
        jsonResponse({ error: { code: "lease_conflict" } }, 409),
      ).fetchImpl,
    ).acquire({ sessionId, attempt: 2, workerId });
    expect(result).toEqual({
      kind: "rejected",
      status: 409,
      code: "lease_conflict",
    });
  });

  test("classifies heartbeat outcomes", async () => {
    const ok = await client(fakeFetch(() => jsonResponse({ ok: true })).fetchImpl).heartbeat(
      token,
    );
    expect(ok).toEqual({ kind: "ok" });

    const lost = await client(
      fakeFetch(() => jsonResponse({ error: { code: "lease_lost" } }, 409)).fetchImpl,
    ).heartbeat(token);
    expect(lost).toEqual({ kind: "lease_lost" });

    for (const code of ["session_not_active", "session_not_found", "attempt_mismatch"]) {
      const ended = await client(
        fakeFetch(() => jsonResponse({ error: { code } }, 404)).fetchImpl,
      ).heartbeat(token);
      expect(ended).toEqual({ kind: "session_ended", code });
    }

    const fatal = await client(
      fakeFetch(() => jsonResponse({ error: { code: "forbidden" } }, 403)).fetchImpl,
    ).heartbeat(token);
    expect(fatal).toEqual({ kind: "fatal", status: 403, code: "forbidden" });

    const transient = await client(
      fakeFetch(() => jsonResponse({}, 500)).fetchImpl,
    ).heartbeat(token);
    expect(transient).toEqual({ kind: "transient", reason: "http_500" });
  });

  test("classifies release outcomes", async () => {
    const ok = await client(fakeFetch(() => jsonResponse({ ok: true })).fetchImpl).release(token);
    expect(ok).toEqual({ kind: "ok" });

    const lost = await client(
      fakeFetch(() => jsonResponse({ error: { code: "lease_lost" } }, 409)).fetchImpl,
    ).release(token);
    expect(lost).toEqual({ kind: "lease_lost" });

    const rejected = await client(
      fakeFetch(() => jsonResponse({ error: { code: "lease_conflict" } }, 409)).fetchImpl,
    ).release(token);
    expect(rejected).toEqual({
      kind: "rejected",
      status: 409,
      code: "lease_conflict",
    });

    const transient = await client(
      fakeFetch(async () => {
        throw new TypeError("down");
      }).fetchImpl,
    ).release(token);
    expect(transient).toEqual({ kind: "transient", reason: "TypeError" });
  });

  test("reports degraded status with the lease token and classifies outcomes", async () => {
    const { calls, fetchImpl } = fakeFetch(() => jsonResponse({ ok: true }));
    const ok = await client(fetchImpl).reportDegraded(token, "transcoder_failed");
    expect(ok).toEqual({ kind: "ok" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://api.internal:8000/internal/workers/status");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.headers).toMatchObject({
      "x-worker-secret": "worker-secret-0123456789abcdef",
      "content-type": "application/json",
    });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      ...token,
      status: "degraded",
      reason: "transcoder_failed",
    });

    const lost = await client(
      fakeFetch(() => jsonResponse({ error: { code: "lease_lost" } }, 409)).fetchImpl,
    ).reportDegraded(token, "preflight_rejected");
    expect(lost).toEqual({ kind: "lease_lost" });

    const rejected = await client(
      fakeFetch(() => jsonResponse({ error: { code: "session_not_active" } }, 409)).fetchImpl,
    ).reportDegraded(token, "probe_failed");
    expect(rejected).toEqual({
      kind: "rejected",
      status: 409,
      code: "session_not_active",
    });

    const transient = await client(
      fakeFetch(() => jsonResponse({ error: { code: "status_unavailable" } }, 503)).fetchImpl,
    ).reportDegraded(token, "transcoder_failed");
    expect(transient).toEqual({ kind: "transient", reason: "http_503" });

    const network = await client(
      fakeFetch(async () => {
        throw new TypeError("down");
      }).fetchImpl,
    ).reportDegraded(token, "transcoder_failed");
    expect(network).toEqual({ kind: "transient", reason: "TypeError" });
  });
});

describe("acquireLeaseWithRetry", () => {
  test("retries transient failures until acquire succeeds", async () => {
    let calls = 0;
    const result = await acquireLeaseWithRetry({
      client: {
        acquire: async () => {
          calls += 1;
          if (calls < 3) return { kind: "transient", reason: "http_503" };
          return { kind: "ok", lease };
        },
      },
      sessionId,
      attempt: 1,
      workerId,
      signal: new AbortController().signal,
      retryMinMs: 1,
      retryMaxMs: 2,
    });
    expect(result).toEqual({ kind: "ok", lease });
    expect(calls).toBe(3);
  });

  test("returns rejected without retrying", async () => {
    let calls = 0;
    const result = await acquireLeaseWithRetry({
      client: {
        acquire: async () => {
          calls += 1;
          return { kind: "rejected", status: 404, code: "session_not_found" };
        },
      },
      sessionId,
      attempt: 1,
      workerId,
      signal: new AbortController().signal,
      retryMinMs: 1,
    });
    expect(result).toEqual({
      kind: "rejected",
      status: 404,
      code: "session_not_found",
    });
    expect(calls).toBe(1);
  });

  test("maps thrown acquire errors to transient and stops on abort", async () => {
    const controller = new AbortController();
    const started = deferred<void>();
    let calls = 0;
    const resultPromise = acquireLeaseWithRetry({
      client: {
        acquire: async () => {
          calls += 1;
          if (calls === 1) {
            started.resolve();
            throw new Error("boom");
          }
          return { kind: "transient", reason: "http_503" };
        },
      },
      sessionId,
      attempt: 1,
      workerId,
      signal: controller.signal,
      retryMinMs: 500,
      retryMaxMs: 500,
    });
    await started.promise;
    controller.abort();
    expect(await resultPromise).toEqual({ kind: "stopped" });
  });
});

describe("LeaseKeeper", () => {
  function keeperWith(
    heartbeat: (token: LeaseToken) => Promise<HeartbeatResult>,
    release: (token: LeaseToken) => Promise<
      | { kind: "ok" }
      | { kind: "lease_lost" }
      | { kind: "rejected"; status: number; code: string | null }
      | { kind: "transient"; reason: string }
    > = async () => ({ kind: "ok" }),
    onTerminal?: (state: "session_ended" | "lease_lost" | "fatal") => void,
  ) {
    return new LeaseKeeper({
      client: {
        heartbeat,
        release,
      } as unknown as ConstructorParameters<typeof LeaseKeeper>[0]["client"],
      lease,
      intervalMs: 60_000,
      onTerminal,
      onTransient: () => {},
    });
  }

  test("maps heartbeat responses to terminal states and notifies once", async () => {
    const terminals: string[] = [];
    const leader = keeperWith(
      async () => ({ kind: "lease_lost" }),
      async () => ({ kind: "ok" }),
      (state) => terminals.push(state),
    );
    expect(await leader.checkNow()).toBe("lease_lost");
    expect(leader.active).toBe(false);
    expect(leader.terminalState).toBe("lease_lost");
    expect(await leader.checkNow()).toBe("lease_lost");
    expect(terminals).toEqual(["lease_lost"]);

    const ended = keeperWith(async () => ({
      kind: "session_ended",
      code: "session_not_active",
    }));
    expect(await ended.checkNow()).toBe("session_ended");
    expect(ended.terminalState).toBe("session_ended");

    const fatal = keeperWith(async () => ({
      kind: "fatal",
      status: 401,
      code: "unauthorized",
    }));
    expect(await fatal.checkNow()).toBe("fatal");
    expect(fatal.terminalState).toBe("fatal");
  });

  test("coalesces concurrent heartbeat checks", async () => {
    const gate = deferred<HeartbeatResult>();
    let calls = 0;
    const keeper = keeperWith(async () => {
      calls += 1;
      return gate.promise;
    });
    const first = keeper.checkNow();
    const second = keeper.checkNow();
    gate.resolve({ kind: "ok" });
    expect(await Promise.all([first, second])).toEqual(["ok", "ok"]);
    expect(calls).toBe(1);
  });

  test("ensureFreshForPublish requires a successful renewal while active", async () => {
    let result: HeartbeatResult = { kind: "ok" };
    const keeper = keeperWith(async () => result);
    expect(await keeper.ensureFreshForPublish()).toBe(true);

    result = { kind: "transient", reason: "http_503" };
    expect(await keeper.ensureFreshForPublish()).toBe(false);
    expect(keeper.active).toBe(true);

    result = { kind: "lease_lost" };
    expect(await keeper.ensureFreshForPublish()).toBe(false);
    expect(keeper.active).toBe(false);
  });

  test("release skips when lost and reports release failures", async () => {
    const lostKeeper = keeperWith(async () => ({ kind: "lease_lost" }));
    await lostKeeper.checkNow();
    expect(await lostKeeper.release()).toBe("skipped");

    const leaseLostKeeper = keeperWith(
      async () => ({ kind: "ok" }),
      async () => ({ kind: "lease_lost" }),
    );
    expect(await leaseLostKeeper.release()).toBe("lease_lost");

    const failedKeeper = keeperWith(
      async () => ({ kind: "ok" }),
      async () => {
        throw new Error("offline");
      },
    );
    expect(await failedKeeper.release()).toBe("failed");

    const okKeeper = keeperWith(async () => ({ kind: "ok" }));
    expect(await okKeeper.release()).toBe("released");
  });

  test("start polls until stopped and stop awaits an in-flight check", async () => {
    const gate = deferred<HeartbeatResult>();
    let calls = 0;
    const keeper = new LeaseKeeper({
      client: {
        heartbeat: async () => {
          calls += 1;
          return gate.promise;
        },
        release: async () => ({ kind: "ok" }),
      } as unknown as ConstructorParameters<typeof LeaseKeeper>[0]["client"],
      lease,
      intervalMs: 5,
      onTransient: () => {},
    });
    keeper.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
    gate.resolve({ kind: "ok" });
    await abortableDelay(1);
    await keeper.stop();
  });
});
