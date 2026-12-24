import { Elysia } from "elysia";
import type { Config } from "../config/env";
import type { Db } from "../db/client";
import { errorBody } from "../http/errors";
import { secretsEqual } from "../http/secret";
import { parseInput } from "../http/validation";
import type { MediaStore } from "../media/store";
import { authorizeMediaMtx } from "./auth";
import { mediaMtxAuthSchema } from "./schemas";
import { createAuthDeps } from "./service";

export function ingestRoutes({
  db,
  config,
  mediaStore,
}: {
  db: Db;
  config: Config;
  mediaStore: MediaStore;
}) {
  const deps = createAuthDeps({ db, mediaStore, config });

  return new Elysia().post("/internal/mediamtx/auth", async ({ request, body, status }) => {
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
  });
}
