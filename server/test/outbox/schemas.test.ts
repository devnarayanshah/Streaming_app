import { describe, expect, test } from "bun:test";
import {
  buildTranscodeStartPayload,
  outboxPayloadSchemas,
  outboxTopicSchema,
  TRANSCODE_START_TOPIC,
  transcodeStartPayloadSchema,
} from "../../src/outbox/schemas";

const session = {
  id: "11111111-1111-4111-8111-111111111111",
  streamId: "22222222-2222-4222-8222-222222222222",
  channelId: "33333333-3333-4333-8333-333333333333",
  attempt: 1,
  ingestNode: "media-1",
};

describe("outbox schemas", () => {
  test("builds a transcode.start payload without stream keys or media paths", () => {
    const payload = buildTranscodeStartPayload(session);
    expect(payload).toEqual({
      version: 1,
      sessionId: session.id,
      streamId: session.streamId,
      channelId: session.channelId,
      attempt: 1,
      ingestNode: "media-1",
    });
    expect(Object.keys(payload).sort()).toEqual([
      "attempt",
      "channelId",
      "ingestNode",
      "sessionId",
      "streamId",
      "version",
    ]);
    expect(JSON.stringify(payload)).not.toContain("sk_live_");
  });

  test("accepts the topic and rejects unknown topics", () => {
    expect(outboxTopicSchema.parse(TRANSCODE_START_TOPIC)).toBe("transcode.start");
    expect(() => outboxTopicSchema.parse("transcode.stop")).toThrow();
  });

  test("strict payload validation rejects extra fields and invalid values", () => {
    const valid = buildTranscodeStartPayload(session);
    expect(outboxPayloadSchemas[TRANSCODE_START_TOPIC].parse(valid)).toEqual(valid);

    expect(() =>
      transcodeStartPayloadSchema.parse({ ...valid, streamKey: "sk_live_secret" }),
    ).toThrow();
    expect(() => transcodeStartPayloadSchema.parse({ ...valid, version: 2 })).toThrow();
    expect(() => transcodeStartPayloadSchema.parse({ ...valid, sessionId: "nope" })).toThrow();
    expect(() => transcodeStartPayloadSchema.parse({ ...valid, attempt: 0 })).toThrow();
    expect(() =>
      transcodeStartPayloadSchema.parse({ ...valid, ingestNode: "x".repeat(129) }),
    ).toThrow();
  });
});
