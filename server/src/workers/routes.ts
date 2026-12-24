import { Elysia } from "elysia";
import type { Config } from "../config/env";
import { errorBody } from "../http/errors";
import { requestRemoteAddress } from "../http/peer";
import { parseInput } from "../http/validation";
import { authorizeWorkerRequest } from "./auth";
import {
  acquireLeaseBodySchema,
  leaseTokenBodySchema,
  workerStatusBodySchema,
} from "./schemas";
import type { WorkerLeaseService } from "./service";

export function workerRoutes({
  config,
  service,
}: {
  config: Pick<Config, "workerHookSecret">;
  service: WorkerLeaseService;
}) {
  function authorize(request: Request, server: unknown): boolean {
    return authorizeWorkerRequest({
      secret: request.headers.get("x-worker-secret"),
      remoteAddress: requestRemoteAddress(server, request),
      expectedSecret: config.workerHookSecret,
    });
  }

  return new Elysia()
    .post("/internal/workers/lease", async ({ request, body, status, server }) => {
      if (!authorize(request, server)) {
        return status(403, errorBody("forbidden", "Forbidden"));
      }

      const parsed = parseInput(acquireLeaseBodySchema, body);
      if (!parsed.ok) {
        return status(400, parsed.body);
      }

      try {
        const result = await service.acquire(parsed.value);
        if (!result.ok) {
          return status(result.status, errorBody(result.code, result.message));
        }
        return { ok: true, lease: result.lease };
      } catch (error) {
        console.error("worker lease acquire failed", {
          name: error instanceof Error ? error.name : "unknown",
        });
        return status(503, errorBody("lease_unavailable", "Worker lease unavailable"));
      }
    })
    .post("/internal/workers/heartbeat", async ({ request, body, status, server }) => {
      if (!authorize(request, server)) {
        return status(403, errorBody("forbidden", "Forbidden"));
      }

      const parsed = parseInput(leaseTokenBodySchema, body);
      if (!parsed.ok) {
        return status(400, parsed.body);
      }

      try {
        const result = await service.renew(parsed.value);
        if (!result.ok) {
          return status(result.status, errorBody(result.code, result.message));
        }
        return { ok: true, lease: result.lease };
      } catch (error) {
        console.error("worker lease heartbeat failed", {
          name: error instanceof Error ? error.name : "unknown",
        });
        return status(503, errorBody("lease_unavailable", "Worker lease unavailable"));
      }
    })
    .post("/internal/workers/release", async ({ request, body, status, server }) => {
      if (!authorize(request, server)) {
        return status(403, errorBody("forbidden", "Forbidden"));
      }

      const parsed = parseInput(leaseTokenBodySchema, body);
      if (!parsed.ok) {
        return status(400, parsed.body);
      }

      try {
        const result = await service.release(parsed.value);
        if (!result.ok) {
          return status(result.status, errorBody(result.code, result.message));
        }
        return { ok: true };
      } catch (error) {
        console.error("worker lease release failed", {
          name: error instanceof Error ? error.name : "unknown",
        });
        return status(503, errorBody("lease_unavailable", "Worker lease unavailable"));
      }
    })
    .post("/internal/workers/status", async ({ request, body, status, server }) => {
      if (!authorize(request, server)) {
        return status(403, errorBody("forbidden", "Forbidden"));
      }

      const parsed = parseInput(workerStatusBodySchema, body);
      if (!parsed.ok) {
        return status(400, parsed.body);
      }

      try {
        const result = await service.reportDegraded(parsed.value);
        if (!result.ok) {
          return status(result.status, errorBody(result.code, result.message));
        }
        return { ok: true };
      } catch (error) {
        console.error("worker status report failed", {
          name: error instanceof Error ? error.name : "unknown",
        });
        return status(503, errorBody("status_unavailable", "Worker status unavailable"));
      }
    });
}
