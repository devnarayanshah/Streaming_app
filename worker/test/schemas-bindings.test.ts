import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import {
  DELETE_OUTPUT_BINDING_IF_OWNED_SCRIPT,
  SET_OUTPUT_BINDING_SCRIPT,
  buildIngestUrl,
  buildOutputPath,
  deleteOutputBindingIfOwned,
  parseOutputPath,
  publishOutputBinding,
  sessionMediaKey,
  sessionOutputKey,
  validateMediaPath,
  workerLeaseKey,
} from "../src/bindings";
import { fieldsToRecord, parseJobEntry } from "../src/schemas";
import { redactSecrets, tailText } from "../src/redact";

describe("schemas", () => {
  const payload = {
    version: 1 as const,
    sessionId: randomUUID(),
    streamId: randomUUID(),
    channelId: randomUUID(),
    attempt: 2,
    ingestNode: "media-dev",
  };

  test("parses a transcode.start stream entry with extra fields ignored", () => {
    const job = parseJobEntry([
      "jobId",
      "42",
      "topic",
      "transcode.start",
      "payload",
      JSON.stringify(payload),
      "enqueuedAt",
      "2026-01-01T00:00:00.000Z",
    ]);

    expect(job).toEqual({
      jobId: "42",
      topic: "transcode.start",
      payload,
    });
  });

  test("accepts Buffer fields from RESP binary decoding", () => {
    const job = parseJobEntry([
      Buffer.from("jobId"),
      Buffer.from("7"),
      Buffer.from("topic"),
      Buffer.from("transcode.start"),
      Buffer.from("payload"),
      Buffer.from(JSON.stringify(payload)),
    ]);
    expect(job?.jobId).toBe("7");
    expect(job?.payload.ingestNode).toBe("media-dev");
  });

  test("rejects malformed or non-strict payloads", () => {
    expect(parseJobEntry(null)).toBeNull();
    expect(parseJobEntry(["jobId", "1"])).toBeNull();
    expect(
      parseJobEntry([
        "jobId",
        "1",
        "topic",
        "transcode.start",
        "payload",
        "{bad json",
      ]),
    ).toBeNull();
    expect(
      parseJobEntry([
        "jobId",
        "1",
        "topic",
        "transcode.stop",
        "payload",
        JSON.stringify(payload),
      ]),
    ).toBeNull();
    expect(
      parseJobEntry([
        "jobId",
        "1",
        "topic",
        "transcode.start",
        "payload",
        JSON.stringify({ ...payload, streamKey: "secret" }),
      ]),
    ).toBeNull();
    expect(
      parseJobEntry([
        "jobId",
        "1",
        "topic",
        "transcode.start",
        "payload",
        JSON.stringify({ ...payload, attempt: 0 }),
      ]),
    ).toBeNull();
  });

  test("fieldsToRecord handles odd arrays and non-string values", () => {
    expect(fieldsToRecord(["a"])).toBeNull();
    expect(fieldsToRecord([1, 2])).toBeNull();
    expect(fieldsToRecord(["", "x"])).toBeNull();
    expect(fieldsToRecord(["a", "b"])).toEqual({ a: "b" });
  });
});

describe("bindings", () => {
  const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  test("builds Redis and media keys", () => {
    expect(sessionMediaKey(sessionId)).toBe(`hls:session:${sessionId}`);
    expect(sessionOutputKey(sessionId)).toBe(`hls:output:${sessionId}`);
    expect(workerLeaseKey(sessionId)).toBe(`worker:lease:${sessionId}`);
  });

  test("validates media paths and builds RTSP URLs", () => {
    expect(validateMediaPath("live/abcdefghijklmnop")).toBe(
      "live/abcdefghijklmnop",
    );
    expect(validateMediaPath("live/short")).toBeNull();
    expect(validateMediaPath("live/../secret/abcdefghijklmnop")).toBeNull();
    expect(validateMediaPath(null)).toBeNull();

    expect(buildIngestUrl("rtsp://mediamtx:8554/", "live/abcdefghijklmnop")).toBe(
      "rtsp://mediamtx:8554/live/abcdefghijklmnop",
    );
    expect(() =>
      buildIngestUrl("rtsp://mediamtx:8554", "live/short"),
    ).toThrow(/invalid media path/);
  });

  test("builds and parses worker output paths scoped to the session", () => {
    expect(buildOutputPath(sessionId, 3)).toBe(`worker/${sessionId}/3`);
    expect(parseOutputPath(sessionId, `worker/${sessionId}/3`)).toEqual({
      sessionId,
      run: 3,
    });
    expect(parseOutputPath(sessionId, `worker/${randomUUID()}/3`)).toBeNull();
    expect(parseOutputPath(sessionId, `worker/${sessionId}/0`)).toBeNull();
    expect(parseOutputPath(sessionId, `worker/${sessionId}/03`)).toBeNull();
    expect(parseOutputPath(sessionId, null)).toBeNull();
    expect(() => buildOutputPath("not-a-uuid", 1)).toThrow();
    expect(() => buildOutputPath(sessionId, 0)).toThrow();
  });

  test("publishes output binding with a lease-owner CAS script", async () => {
    const calls: unknown[][] = [];
    const redis = {
      eval: async (...args: unknown[]) => {
        calls.push(args);
        return 1;
      },
    } as unknown as Redis;

    const published = await publishOutputBinding(redis, {
      sessionId,
      run: 4,
      attempt: 2,
      workerId: "worker-a",
      fence: 9,
      ttlSeconds: 3600,
    });
    expect(published).toBe(true);
    expect(calls).toEqual([
      [
        SET_OUTPUT_BINDING_SCRIPT,
        2,
        `worker:lease:${sessionId}`,
        `hls:output:${sessionId}`,
        "worker-a",
        "2",
        "9",
        `worker/${sessionId}/4`,
        "3600",
      ],
    ]);
    expect(SET_OUTPUT_BINDING_SCRIPT).toContain('HGET", leaseKey, "owner"');
    expect(SET_OUTPUT_BINDING_SCRIPT).toContain('"EX"');
  });

  test("returns false when the output-binding CAS rejects a stale owner", async () => {
    const redis = {
      eval: async () => 0,
    } as unknown as Redis;

    const published = await publishOutputBinding(redis, {
      sessionId,
      run: 1,
      attempt: 1,
      workerId: "worker-a",
      fence: 1,
      ttlSeconds: 60,
    });
    expect(published).toBe(false);
  });

  test("compare-deletes an owned output binding", async () => {
    const calls: unknown[][] = [];
    const redis = {
      eval: async (...args: unknown[]) => {
        calls.push(args);
        return 1;
      },
    } as unknown as Redis;

    expect(
      await deleteOutputBindingIfOwned(
        redis,
        sessionId,
        `worker/${sessionId}/5`,
      ),
    ).toBe(true);
    expect(calls).toEqual([
      [
        DELETE_OUTPUT_BINDING_IF_OWNED_SCRIPT,
        1,
        `hls:output:${sessionId}`,
        `worker/${sessionId}/5`,
      ],
    ]);
  });
});

describe("redaction", () => {
  test("redacts explicit secrets, media paths, URLs, and query parameters", () => {
    const url = "rtsp://mediamtx:8554/live/streamkey_0123456789abcdef";
    const input = [
      `Failed to open ${url}`,
      "path /hls/session-id/1/0/seg_000001.m4s",
      "live/another_stream_key_0123456789",
      "rtsp://user:pass@host:8554/live/other_secret_key_1234",
      "https://example.com/x?token=abc123&streamkey=supersecret",
    ].join("\n");

    const output = redactSecrets(input, [url]);

    expect(output).not.toContain("streamkey_0123456789abcdef");
    expect(output).not.toContain("another_stream_key_0123456789");
    expect(output).not.toContain("other_secret_key_1234");
    expect(output).not.toContain("abc123");
    expect(output).not.toContain("supersecret");
    expect(output).toContain("Failed to open [redacted]");
    expect(output).toContain("rtsp://host:8554/[redacted]");
    expect(output).toContain("token=[redacted]");
  });

  test("tailText keeps the end bounded to maxChars", () => {
    expect(tailText("abcdef", 4)).toBe("cdef");
    expect(tailText("abc", 10)).toBe("abc");
  });
});
