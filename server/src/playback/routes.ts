import { Elysia } from "elysia";
import type { Config } from "../config/env";
import type { Db } from "../db/client";
import { errorBody } from "../http/errors";
import { parseInput, uuidParamSchema } from "../http/validation";
import {
  parseSessionOutputPath,
  type MediaOutputStore,
} from "../media/output-store";
import { findStreamWithSession } from "../streams/service";
import { isPlaybackReady, resolvePlayback } from "./playback";

export function playbackRoutes({
  db,
  config,
  mediaOutputStore,
}: {
  db: Db;
  config: Config;
  mediaOutputStore?: MediaOutputStore;
}) {
  return new Elysia().get("/api/streams/:id/playback", async ({ params, status }) => {
    const parsed = parseInput(uuidParamSchema, params);
    if (!parsed.ok) {
      return status(400, parsed.body);
    }

    const found = await findStreamWithSession(db, parsed.value.id);
    if (!found) {
      return status(404, errorBody("stream_not_found", "Stream not found"));
    }

    let workerOutput = false;
    if (
      mediaOutputStore &&
      found.session &&
      isPlaybackReady(found.session.status)
    ) {
      try {
        const outputPath = await mediaOutputStore.getSessionOutputPath(found.session.id);
        workerOutput = parseSessionOutputPath(found.session.id, outputPath) !== null;
      } catch (error) {
        // Keep playback available through the Phase 1 ingest HLS path if the
        // optional output binding lookup fails transiently.
        console.error("playback output binding lookup failed", {
          name: error instanceof Error ? error.name : "unknown",
        });
      }
    }

    return resolvePlayback(config.publicHlsBaseUrl, found.session, {
      workerOutput,
      signing: {
        secret: config.playbackTokenSecret,
        ttlMs: config.playbackTokenTtlMs,
      },
    });
  });
}
