import { Elysia } from "elysia";
import type { Config } from "../config/env";
import type { Db } from "../db/client";
import { readTextBody } from "../http/body";
import { errorBody } from "../http/errors";
import { isAllowedPrivatePeer, requestRemoteAddress } from "../http/peer";
import { secretsEqual } from "../http/secret";
import { parseInput } from "../http/validation";
import type { MediaStore } from "../media/store";
import { authorizeMediaMtx, isValidMediaPath } from "./auth";
import { DrizzleIngestEventStore } from "./event-store";
import {
  createIngestEventService,
  verifySignedIngestEvent,
  type IngestEventService,
} from "./events";
import { ingestEventSchema, mediaMtxAuthSchema } from "./schemas";
import { createAuthDeps } from "./service";

const MAX_EVENT_BODY_BYTES = 16 * 1024;
const SIGNATURE_ERROR_MESSAGES = {
  invalid_signature: "Invalid event signature",
  invalid_timestamp: "Invalid event timestamp",
  stale_timestamp: "Stale event timestamp",
} as const;

export function ingestRoutes({
  db,
  config,
  mediaStore,
  eventService,
  now = () => new Date(),
}: {
  db: Db;
  config: Config;
  mediaStore: MediaStore;
  eventService?: IngestEventService;
  now?: () => Date;
}) {
  const deps = createAuthDeps({ db, mediaStore, config });
  const events =
    eventService ??
    createIngestEventService({
      store: new DrizzleIngestEventStore(db),
      mediaStore,
      config,
      now,
    });

  return new Elysia()
    .post("/internal/mediamtx/auth", async ({ request, server, body, status }) => {
      if (!isAllowedPrivatePeer(requestRemoteAddress(server, request))) {
        return status(403, errorBody("forbidden", "Forbidden"));
      }

      const secret = new URL(request.url).searchParams.get("secret");
      if (!secretsEqual(secret, config.mediaHookSecret)) {
        return status(403, errorBody("forbidden", "Forbidden"));
      }

      const parsed = parseInput(mediaMtxAuthSchema, body);
      if (!parsed.ok) {
        return status(400, parsed.body);
      }

      try {
        const decision = await authorizeMediaMtx(parsed.value, deps);
        if (!decision.ok) {
          return status(decision.status, errorBody(decision.code, decision.message));
        }
        return { ok: true };
      } catch (error) {
        console.error("media auth failed", {
          name: error instanceof Error ? error.name : "unknown",
        });
        return status(503, errorBody("auth_unavailable", "Authorization unavailable"));
      }
    })
    .post(
      "/internal/hooks/ingest",
      async ({ request, server, status }) => {
        if (!isAllowedPrivatePeer(requestRemoteAddress(server, request))) {
          return status(403, errorBody("forbidden", "Forbidden"));
        }

        const bodyResult = await readTextBody(request, MAX_EVENT_BODY_BYTES);
        if (!bodyResult.ok) {
          return bodyResult.code === "payload_too_large"
            ? status(413, errorBody("payload_too_large", "Request body too large"))
            : status(400, errorBody("invalid_request", "Invalid request"));
        }
        const rawBody = bodyResult.text;

        const check = verifySignedIngestEvent({
          secret: config.mediaEventSecret,
          timestamp: request.headers.get("x-event-timestamp"),
          signature: request.headers.get("x-event-signature"),
          rawBody,
          nowMs: now().getTime(),
          maxSkewMs: config.mediaEventReplayWindowMs,
        });
        if (!check.ok) {
          return status(401, errorBody(check.code, SIGNATURE_ERROR_MESSAGES[check.code]));
        }

        let json: unknown;
        try {
          json = JSON.parse(rawBody);
        } catch {
          return status(400, errorBody("invalid_request", "Invalid request"));
        }

        const parsed = parseInput(ingestEventSchema, json);
        if (!parsed.ok) {
          return status(400, parsed.body);
        }
        if (!isValidMediaPath(parsed.value.path)) {
          return status(400, errorBody("invalid_request", "Invalid request"));
        }

        try {
          await events.process(parsed.value);
          return status(202, { ok: true });
        } catch (error) {
          // Never log the body/path: it contains the stream key.
          console.error("ingest event failed", {
            name: error instanceof Error ? error.name : "unknown",
          });
          return status(503, errorBody("event_unavailable", "Event processing unavailable"));
        }
      },
      { parse: "none" },
    );
}
