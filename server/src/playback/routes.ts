import { Elysia } from "elysia";
import type { Config } from "../config/env";
import type { Db } from "../db/client";
import { errorBody } from "../http/errors";
import { parseInput, uuidParamSchema } from "../http/validation";
import { findStreamWithSession } from "../streams/service";
import { resolvePlayback } from "./playback";

export function playbackRoutes({ db, config }: { db: Db; config: Config }) {
  return new Elysia().get("/api/streams/:id/playback", async ({ params, status }) => {
    const parsed = parseInput(uuidParamSchema, params);
    if (!parsed.ok) {
      return status(400, parsed.body);
    }

    const found = await findStreamWithSession(db, parsed.value.id);
    if (!found) {
      return status(404, errorBody("stream_not_found", "Stream not found"));
    }

    return resolvePlayback(config.publicHlsBaseUrl, found.session);
  });
}
