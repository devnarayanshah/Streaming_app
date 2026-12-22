import { describe, expect, test } from "bun:test";
import { buildIngestUrls } from "../../src/channels/ingest";

const publicIngest = {
  rtmp: "rtmp://ingest.example:1935",
  srt: "srt://ingest.example:8890",
};

describe("buildIngestUrls", () => {
  test("builds RTMP and SRT URLs with the stream key path", () => {
    const urls = buildIngestUrls(publicIngest, "sk_live_abc123");
    expect(urls.rtmp).toBe("rtmp://ingest.example:1935/live/sk_live_abc123");
    expect(urls.srt).toBe("srt://ingest.example:8890?streamid=publish:live/sk_live_abc123");
  });

  test("URL-encodes unsafe characters", () => {
    const urls = buildIngestUrls(publicIngest, "key+/=");
    expect(urls.rtmp).toBe("rtmp://ingest.example:1935/live/key%2B%2F%3D");
    expect(urls.srt).toBe("srt://ingest.example:8890?streamid=publish:live/key%2B%2F%3D");
  });
});
