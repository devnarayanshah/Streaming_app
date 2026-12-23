import { z } from "zod";
import type { streamSessions } from "../db/schema";
import { uuidSchema } from "../http/validation";

export const TRANSCODE_START_TOPIC = "transcode.start" as const;

export const outboxTopicSchema = z.enum([TRANSCODE_START_TOPIC]);
export type OutboxTopic = z.infer<typeof outboxTopicSchema>;

// Never put the raw stream key in a job payload: the outbox is durable
// Postgres state. Workers resolve the internal ingest path from the
// session-scoped Redis binding instead.
export const transcodeStartPayloadSchema = z
  .object({
    version: z.literal(1),
    sessionId: uuidSchema,
    streamId: uuidSchema,
    channelId: uuidSchema,
    attempt: z.number().int().min(1),
    ingestNode: z.string().min(1).max(128).nullable(),
  })
  .strict();

export type TranscodeStartPayload = z.infer<typeof transcodeStartPayloadSchema>;

export const outboxPayloadSchemas = {
  [TRANSCODE_START_TOPIC]: transcodeStartPayloadSchema,
} satisfies Record<OutboxTopic, z.ZodType>;

export function buildTranscodeStartPayload(
  session: Pick<
    typeof streamSessions.$inferSelect,
    "id" | "streamId" | "channelId" | "attempt" | "ingestNode"
  >,
): TranscodeStartPayload {
  return transcodeStartPayloadSchema.parse({
    version: 1,
    sessionId: session.id,
    streamId: session.streamId,
    channelId: session.channelId,
    attempt: session.attempt,
    ingestNode: session.ingestNode,
  });
}
