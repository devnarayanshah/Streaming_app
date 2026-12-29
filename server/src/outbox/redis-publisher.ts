import type Redis from "ioredis";
import type { JobPublisher, StreamJob } from "./dispatcher";

export const JOB_STREAM_KEY = "stream:jobs";
// Approximate retention bound so a long-lived deployment does not grow the
// command stream without limit. Consumer groups plus lease fencing still give
// at-least-once delivery while entries remain in the stream.
export const JOB_STREAM_MAX_LEN = 100_000;

export class RedisJobPublisher implements JobPublisher {
  constructor(private readonly redis: Redis) {}

  async publish(job: StreamJob): Promise<void> {
    await this.redis.xadd(
      JOB_STREAM_KEY,
      "MAXLEN",
      "~",
      String(JOB_STREAM_MAX_LEN),
      "*",
      "jobId",
      job.jobId,
      "topic",
      job.topic,
      "payload",
      JSON.stringify(job.payload),
      "enqueuedAt",
      job.enqueuedAt,
    );
  }
}
