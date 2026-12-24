import type Redis from "ioredis";
import type { JobPublisher, StreamJob } from "./dispatcher";

export const JOB_STREAM_KEY = "stream:jobs";

export class RedisJobPublisher implements JobPublisher {
  constructor(private readonly redis: Redis) {}

  async publish(job: StreamJob): Promise<void> {
    await this.redis.xadd(
      JOB_STREAM_KEY,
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
