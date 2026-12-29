import { cors } from "@elysiajs/cors";
import { Elysia } from "elysia";
import type { Config } from "./config/env";
import type { Db } from "./db/client";
import { checkContentLength } from "./http/body";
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

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
} as const;

function earlyErrorResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify(errorBody(code, message)), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...SECURITY_HEADERS,
    },
  });
}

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
        // Handle preflight as a route so mapResponse adds security headers;
        // the plugin's onRequest shortcut bypasses response mapping.
        preflight: false,
      }),
    )
    .onRequest(({ request }) => {
      if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") {
        return;
      }
      const contentLength = checkContentLength(
        request.headers.get("content-length"),
        MAX_JSON_BODY_BYTES,
      );
      if (!contentLength.ok) {
        return contentLength.code === "payload_too_large"
          ? earlyErrorResponse(413, "payload_too_large", "Request body too large")
          : earlyErrorResponse(400, "invalid_request", "Invalid request");
      }
    })
    // mapResponse covers handler errors, 404s, validation failures, and CORS
    // preflights; onAfterHandle misses those responses.
    .mapResponse(({ response, set }) => {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        set.headers[name] = value;
      }
      return response as Response;
    })
    .options("/*", ({ set, status }) => {
      set.headers["access-control-max-age"] = "600";
      return status(204);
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
