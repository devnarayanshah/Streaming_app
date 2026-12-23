import { describe, expect, test } from "bun:test";
import { planSessionReconciliation } from "../../src/ingest/reconciler";

const startedAt = new Date("2026-01-01T00:00:00.000Z");
const fresh = new Date("2026-01-01T00:00:05.000Z");
const expired = new Date("2026-01-01T00:01:00.000Z");
const endingAt = new Date("2026-01-01T00:00:10.000Z");

describe("planSessionReconciliation", () => {
  test("waits for a fresh ingesting session to get a binding and become ready", () => {
    expect(
      planSessionReconciliation({
        status: "ingesting",
        startedAt,
        endingAt: null,
        hasMediaBinding: false,
        mediaPathReady: false,
        now: fresh,
      }),
    ).toEqual({ action: "none" });

    expect(
      planSessionReconciliation({
        status: "ingesting",
        startedAt,
        endingAt: null,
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
        endingAt: null,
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
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: expired,
      }),
    ).toEqual({ action: "finalize", status: "errored", error: "ingest_not_ready" });

    expect(
      planSessionReconciliation({
        status: "ingesting",
        startedAt,
        endingAt: null,
        hasMediaBinding: false,
        mediaPathReady: false,
        now: expired,
      }),
    ).toEqual({ action: "finalize", status: "errored", error: "media_binding_missing" });
  });

  test("keeps live sessions live while ready and enters ending when the path disappears", () => {
    expect(
      planSessionReconciliation({
        status: "live",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: true,
        now: fresh,
      }),
    ).toEqual({ action: "none" });

    expect(
      planSessionReconciliation({
        status: "live",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: fresh,
      }),
    ).toEqual({ action: "mark_ending" });

    expect(
      planSessionReconciliation({
        status: "degraded",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: fresh,
      }),
    ).toEqual({ action: "mark_ending" });
  });

  test("keeps an ending session open during grace and resumes it if the path returns", () => {
    const now = new Date(endingAt.getTime() + 5_000);
    expect(
      planSessionReconciliation({
        status: "ending",
        startedAt,
        endingAt,
        hasMediaBinding: true,
        mediaPathReady: false,
        now,
        reconnectGraceMs: 15_000,
      }),
    ).toEqual({ action: "none" });

    expect(
      planSessionReconciliation({
        status: "ending",
        startedAt,
        endingAt,
        hasMediaBinding: true,
        mediaPathReady: true,
        now: expired,
        reconnectGraceMs: 15_000,
      }),
    ).toEqual({ action: "mark_live" });
  });

  test("finalizes an ending session after grace expires or if its binding is gone", () => {
    const afterGrace = new Date(endingAt.getTime() + 15_001);
    expect(
      planSessionReconciliation({
        status: "ending",
        startedAt,
        endingAt,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: afterGrace,
        reconnectGraceMs: 15_000,
      }),
    ).toEqual({ action: "finalize", status: "offline", error: null });

    expect(
      planSessionReconciliation({
        status: "ending",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: fresh,
      }),
    ).toEqual({ action: "finalize", status: "offline", error: null });

    expect(
      planSessionReconciliation({
        status: "ending",
        startedAt,
        endingAt,
        hasMediaBinding: false,
        mediaPathReady: false,
        now: fresh,
      }),
    ).toEqual({ action: "finalize", status: "offline", error: null });
  });

  test("handles transcoding and already-ended states", () => {
    expect(
      planSessionReconciliation({
        status: "transcoding",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: true,
        now: fresh,
      }),
    ).toEqual({ action: "none" });

    expect(
      planSessionReconciliation({
        status: "transcoding",
        startedAt,
        endingAt: null,
        hasMediaBinding: true,
        mediaPathReady: false,
        now: expired,
      }),
    ).toEqual({ action: "finalize", status: "errored", error: "ingest_not_ready" });

    expect(
      planSessionReconciliation({
        status: "offline",
        startedAt,
        endingAt: null,
        hasMediaBinding: false,
        mediaPathReady: false,
        now: expired,
      }),
    ).toEqual({ action: "none" });
  });
});
