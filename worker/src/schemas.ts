import { z } from "zod";

const uuidSchema = z.uuid("Invalid UUID");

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

export const parsedJobSchema = z
  .object({
    jobId: z.string().min(1).max(128),
    topic: z.literal("transcode.start"),
    payload: transcodeStartPayloadSchema,
  })
  .strict();

export type ParsedJob = z.infer<typeof parsedJobSchema>;

export function fieldsToRecord(fields: unknown): Record<string, string> | null {
  if (!Array.isArray(fields)) return null;
  if (fields.length % 2 !== 0) return null;
  const record: Record<string, string> = {};
  for (let index = 0; index < fields.length; index += 2) {
    const key = fields[index];
    const value = fields[index + 1];
    if (typeof key !== "string" && !(key instanceof Uint8Array)) return null;
    if (typeof value !== "string" && !(value instanceof Uint8Array)) return null;
    const keyText = typeof key === "string" ? key : Buffer.from(key).toString("utf8");
    const valueText =
      typeof value === "string" ? value : Buffer.from(value).toString("utf8");
    if (keyText.length === 0) return null;
    record[keyText] = valueText;
  }
  return record;
}

export function parseJobEntry(
  fields: unknown,
): ParsedJob | null {
  const record = fieldsToRecord(fields);
  if (!record) return null;

  let payloadJson: unknown;
  try {
    payloadJson = JSON.parse(record.payload ?? "");
  } catch {
    return null;
  }

  const parsed = parsedJobSchema.safeParse({
    jobId: record.jobId,
    topic: record.topic,
    payload: payloadJson,
  });
  return parsed.success ? parsed.data : null;
}
