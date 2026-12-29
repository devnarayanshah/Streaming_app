import { Elysia } from "elysia";
import { getBootstrapChannel } from "../channels/service";
import type { Db } from "../db/client";
import { errorBody } from "../http/errors";
import { parseBody, parseInput, uuidParamSchema } from "../http/validation";
import type { ViewerPresenceStore } from "./presence";
import { createStreamBodySchema, viewerHeartbeatBodySchema } from "./schemas";
import { findStreamWithSession, upsertStreamForChannel } from "./service";
import { toPublicStreamStatus, toStreamView } from "./view";

export function streamRoutes({
  db,
  viewerPresenceStore,
}: {
  db: Db;
  viewerPresenceStore?: ViewerPresenceStore;
}) {
  return new Elysia()
    .post("/api/streams", async ({ body, status }) => {
      const channel = await getBootstrapChannel(db);
      if (!channel) {
        return status(
          503,
          errorBody(
            "bootstrap_channel_missing",
            "Default channel is not seeded; run `bun run db:seed`",
          ),
        );
      }

      const parsed = parseBody(createStreamBodySchema, body);
      if (!parsed.ok) {
        return status(400, parsed.body);
      }

      const stream = await upsertStreamForChannel(db, channel.id, parsed.value.title);
      if (!stream) {
        return status(500, errorBody("internal_error", "Failed to create stream"));
      }

      return status(201, {
        streamId: stream.id,
        channelId: stream.channelId,
        title: stream.title,
        watchPath: `/watch/${stream.id}`,
        createdAt: stream.createdAt.toISOString(),
      });
    })
    .get("/api/streams/:id", async ({ params, status }) => {
      const parsed = parseInput(uuidParamSchema, params);
      if (!parsed.ok) {
        return status(400, parsed.body);
      }

      const found = await findStreamWithSession(db, parsed.value.id);
      if (!found) {
        return status(404, errorBody("stream_not_found", "Stream not found"));
      }

      let viewerCount: number | null = 0;
      if (toPublicStreamStatus(found.session?.status) !== "offline") {
        viewerCount = null;
        if (viewerPresenceStore) {
          try {
            viewerCount = await viewerPresenceStore.countActiveViewers(found.stream.id);
          } catch (error) {
            // Presence is best-effort; keep status available when Redis fails.
            console.error("viewer presence lookup failed", {
              streamId: found.stream.id,
              name: error instanceof Error ? error.name : "unknown",
            });
          }
        }
      }

      return toStreamView(found.stream, found.session, viewerCount);
    })
    .post("/api/streams/:id/viewers/heartbeat", async ({ params, body, status }) => {
      const parsed = parseInput(uuidParamSchema, params);
      if (!parsed.ok) {
        return status(400, parsed.body);
      }

      const parsedBody = parseBody(viewerHeartbeatBodySchema, body);
      if (!parsedBody.ok) {
        return status(400, parsedBody.body);
      }

      const found = await findStreamWithSession(db, parsed.value.id);
      if (!found) {
        return status(404, errorBody("stream_not_found", "Stream not found"));
      }
      if (toPublicStreamStatus(found.session?.status) === "offline") {
        return status(409, errorBody("stream_not_live", "Stream is not live"));
      }
      if (!viewerPresenceStore) {
        return status(503, errorBody("presence_unavailable", "Viewer presence is unavailable"));
      }

      try {
        const viewerCount = await viewerPresenceStore.heartbeat(
          found.stream.id,
          parsedBody.value.viewerId,
        );
        return { ok: true, viewerCount };
      } catch (error) {
        console.error("viewer presence update failed", {
          streamId: found.stream.id,
          name: error instanceof Error ? error.name : "unknown",
        });
        return status(503, errorBody("presence_unavailable", "Viewer presence is unavailable"));
      }
    });
}
