import { cors } from "@elysiajs/cors";
import { Elysia } from "elysia";
import type { Config } from "./config/env";
import type { Db } from "./db/client";
import { errorBody } from "./http/errors";
import { ingestRoutes } from "./ingest/routes";
import type { MediaOutputStore } from "./media/output-store";
import type { MediaStore } from "./media/store";
import { playbackRoutes } from "./playback/routes";
import type { ViewerPresenceStore } from "./streams/presence";
import { streamRoutes } from "./streams/routes";
import { systemRoutes } from "./system/routes";
import type { WorkerLeaseStore } from "./workers/lease";
import { workerRoutes } from "./workers/routes";
import {
  createWorkerLeaseDeps,
  createWorkerLeaseService,
} from "./workers/service";

const MAX_JSON_BODY_BYTES = 16 * 1024;
// Passed to Bun.serve so chunked request bodies are rejected before Elysia
// reads/parses them; the onRequest check below remains as fast-path defense.
export const MAX_REQUEST_BODY_BYTES = MAX_JSON_BODY_BYTES;

export function buildApp({
  db,
  config,
  mediaStore,
  mediaOutputStore,
  workerLeaseStore,
  viewerPresenceStore,
}: {
  db: Db;
  config: Config;
  mediaStore: MediaStore;
  mediaOutputStore?: MediaOutputStore;
  workerLeaseStore: WorkerLeaseStore;
  viewerPresenceStore?: ViewerPresenceStore;
}) {
  const workerService = createWorkerLeaseService(
    createWorkerLeaseDeps({ db, config, leaseStore: workerLeaseStore }),
  );

  return new Elysia()
    .use(
      cors({
        origin: config.corsOrigins,
        methods: ["GET", "POST", "OPTIONS"],
        allowedHeaders: ["Content-Type", "Authorization"],
        exposeHeaders: [],
        credentials: true,
        maxAge: 600,
      }),
    )
    .onRequest(({ request }) => {
      if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") {
        return;
      }
      const contentLength = request.headers.get("content-length");
      if (contentLength && Number(contentLength) > MAX_JSON_BODY_BYTES) {
        return new Response(
          JSON.stringify(errorBody("payload_too_large", "Request body too large")),
          {
            status: 413,
            headers: { "content-type": "application/json; charset=utf-8" },
          },
        );
      }
    })
    .onAfterHandle(({ set }) => {
      set.headers["x-content-type-options"] = "nosniff";
      set.headers["x-frame-options"] = "DENY";
      set.headers["referrer-policy"] = "no-referrer";
    })
    .onError(({ code, error, status }) => {
      if (code === "VALIDATION" || code === "PARSE") {
        return status(400, errorBody("invalid_request", "Invalid request"));
      }
      if (code === "NOT_FOUND") {
        return status(404, errorBody("not_found", "Route not found"));
      }
      // Do not log raw error messages: database/query errors can include
      // parameter values such as titles or stream keys.
      console.error("unhandled request error", {
        code,
        name: error instanceof Error ? error.name : "unknown",
      });
      return status(500, errorBody("internal_error", "Internal server error"));
    })
    .use(systemRoutes({ db }))
    .use(streamRoutes({ db, viewerPresenceStore }))
    .use(playbackRoutes({ db, config, mediaOutputStore }))
    .use(ingestRoutes({ db, config, mediaStore }))
    .use(workerRoutes({ config, service: workerService }));
}
