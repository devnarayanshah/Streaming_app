import { describe, expect, test } from "bun:test";
import { planSessionReconciliation } from "../../src/ingest/reconciler";

const startedAt = new Date("2026-01-01T00:00:00.000Z");
const fresh = new Date("2026-01-01T00:00:05.000Z");
const expired = new Date("2026-01-01T00:01:00.000Z");

describe("planSessionReconciliation", () => {
  test("waits for a fresh ingesting session to get a binding and become ready", () => {
    expect(
      planSessionReconciliation({
        status: "ingesting",
        startedAt,
        hasMediaBinding: false,
        mediaPathReady: false,
        now: fresh,
      }),
    ).toEqual({ action: "none" });

    expect(
      planSessionReconciliation({
        status: "ingesting",
        startedAt,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: fresh,
      }),
    ).toEqual({ action: "none" });
  });

  test("marks a ready ingesting session live", () => {
    expect(
      planSessionReconciliation({
        status: "ingesting",
        startedAt,
        hasMediaBinding: true,
        mediaPathReady: true,
        now: fresh,
      }),
    ).toEqual({ action: "mark_live" });
  });

  test("fails an ingesting session that never becomes ready", () => {
    expect(
      planSessionReconciliation({
        status: "ingesting",
        startedAt,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: expired,
      }),
    ).toEqual({ action: "finalize", status: "errored", error: "ingest_not_ready" });

    expect(
      planSessionReconciliation({
        status: "ingesting",
        startedAt,
        hasMediaBinding: false,
        mediaPathReady: false,
        now: expired,
      }),
    ).toEqual({ action: "finalize", status: "errored", error: "media_binding_missing" });
  });

  test("keeps live sessions live while ready and ends them when the path disappears", () => {
    expect(
      planSessionReconciliation({
        status: "live",
        startedAt,
        hasMediaBinding: true,
        mediaPathReady: true,
        now: fresh,
      }),
    ).toEqual({ action: "none" });

    expect(
      planSessionReconciliation({
        status: "live",
        startedAt,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: fresh,
      }),
    ).toEqual({ action: "finalize", status: "offline", error: null });

    expect(
      planSessionReconciliation({
        status: "degraded",
        startedAt,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: fresh,
      }),
    ).toEqual({ action: "finalize", status: "offline", error: null });
  });

  test("handles ending, transcoding, and already-ended states", () => {
    expect(
      planSessionReconciliation({
        status: "ending",
        startedAt,
        hasMediaBinding: true,
        mediaPathReady: true,
        now: fresh,
      }),
    ).toEqual({ action: "finalize", status: "offline", error: null });

    expect(
      planSessionReconciliation({
        status: "transcoding",
        startedAt,
        hasMediaBinding: true,
        mediaPathReady: true,
        now: fresh,
      }),
    ).toEqual({ action: "none" });

    expect(
      planSessionReconciliation({
        status: "transcoding",
        startedAt,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: expired,
      }),
    ).toEqual({ action: "finalize", status: "errored", error: "ingest_not_ready" });

    expect(
      planSessionReconciliation({
        status: "offline",
        startedAt,
        hasMediaBinding: false,
        mediaPathReady: false,
        now: expired,
      }),
    ).toEqual({ action: "none" });
  });
});
