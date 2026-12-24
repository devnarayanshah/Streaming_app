import { Elysia } from "elysia";
import { getBootstrapChannel } from "../channels/service";
import type { Db } from "../db/client";
import { errorBody } from "../http/errors";
import { parseBody, parseInput, uuidParamSchema } from "../http/validation";
import { createStreamBodySchema } from "./schemas";
import { findStreamWithSession, upsertStreamForChannel } from "./service";
import { toStreamView } from "./view";

export function streamRoutes({ db }: { db: Db }) {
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

      return toStreamView(found.stream, found.session);
    });
}
