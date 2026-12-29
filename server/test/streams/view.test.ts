import { describe, expect, test } from "bun:test";
import type { streams, streamSessions } from "../../src/db/schema";
import { toPublicStreamStatus, toStreamView } from "../../src/streams/view";

const stream: typeof streams.$inferSelect = {
  id: "11111111-1111-4111-8111-111111111111",
  channelId: "22222222-2222-4222-8222-222222222222",
  title: "Test stream",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
};

const session: typeof streamSessions.$inferSelect = {
  id: "33333333-3333-4333-8333-333333333333",
  streamId: stream.id,
  channelId: stream.channelId,
  status: "live",
  ingestNode: "ingest-1",
  mediaNode: "media-1",
  attempt: 2,
  source: { codec: "h264", width: 1920, height: 1080, fps: 60 },
  renditions: [{ name: "720p", bitrate: 3_000_000 }],
  error: null,
  viewerPeak: null,
  startedAt: new Date("2026-01-01T00:01:00.000Z"),
  endingAt: null,
  lastEventAt: null,
  endedAt: null,
  bindingsDeletedAt: null,
};

describe("toPublicStreamStatus", () => {
  test("maps session state to the public stream state", () => {
    expect(toPublicStreamStatus("live")).toBe("live");
    expect(toPublicStreamStatus("degraded")).toBe("degraded");
    expect(toPublicStreamStatus("ingesting")).toBe("offline");
    expect(toPublicStreamStatus("transcoding")).toBe("offline");
    expect(toPublicStreamStatus("ending")).toBe("offline");
    expect(toPublicStreamStatus("offline")).toBe("offline");
    expect(toPublicStreamStatus("errored")).toBe("offline");
    expect(toPublicStreamStatus(null)).toBe("offline");
    expect(toPublicStreamStatus(undefined)).toBe("offline");
  });
});

describe("toStreamView", () => {
  test("includes session details and viewer count while live", () => {
    const view = toStreamView(stream, session, 42);
    expect(view.status).toBe("live");
    expect(view.viewerCount).toBe(42);
    expect(view.session).toEqual({
      id: session.id,
      status: "live",
      attempt: 2,
      startedAt: "2026-01-01T00:01:00.000Z",
      renditions: [{ name: "720p", bitrate: 3_000_000 }],
    });
  });

  test("returns a null session, offline status, and zero viewers when idle", () => {
    const view = toStreamView(stream, null);
    expect(view.status).toBe("offline");
    expect(view.viewerCount).toBe(0);
    expect(view.session).toBeNull();
  });

  test("preserves an unavailable viewer count as null", () => {
    const view = toStreamView(stream, session, null);
    expect(view.viewerCount).toBeNull();
  });
});
