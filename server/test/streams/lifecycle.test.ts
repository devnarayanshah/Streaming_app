import { describe, expect, test } from "bun:test";
import {
  isReconnectAllowed,
  planSessionLiveTransition,
} from "../../src/streams/service";

describe("isReconnectAllowed", () => {
  const endingAt = new Date("2026-01-01T00:00:10.000Z");

  test("allows a reconnect inside the grace window", () => {
    expect(isReconnectAllowed(endingAt, new Date("2026-01-01T00:00:10.000Z"), 15_000)).toBe(true);
    expect(isReconnectAllowed(endingAt, new Date("2026-01-01T00:00:25.000Z"), 15_000)).toBe(true);
  });

  test("rejects a reconnect after grace expires or without an ending timestamp", () => {
    expect(isReconnectAllowed(endingAt, new Date("2026-01-01T00:00:25.001Z"), 15_000)).toBe(false);
    expect(isReconnectAllowed(null, endingAt, 15_000)).toBe(false);
  });
});

describe("planSessionLiveTransition", () => {
  test("enqueues a transcode job only on the first ingesting -> live transition", () => {
    expect(planSessionLiveTransition("ingesting")).toBe("enqueue");
    expect(planSessionLiveTransition("ending")).toBe("resume");
    expect(planSessionLiveTransition("live")).toBe("ignore");
    expect(planSessionLiveTransition("offline")).toBe("ignore");
    expect(planSessionLiveTransition("errored")).toBe("ignore");
  });
});
