import { describe, expect, it } from "vitest";
import {
  STALE_REVIEW_WAIT_GRACE_MS,
  isReviewWaitStale,
  staleDeferredWakeCutoff,
} from "./stale-review-wait.js";

const now = new Date("2026-11-17T06:00:00.000Z");

describe("stale review wait", () => {
  it("is not stale inside the grace window", () => {
    expect(isReviewWaitStale(new Date(now.getTime() - 60_000), now)).toBe(false);
    expect(isReviewWaitStale(new Date(now.getTime() - STALE_REVIEW_WAIT_GRACE_MS + 1), now)).toBe(false);
  });

  it("is stale once the grace window has passed", () => {
    expect(isReviewWaitStale(new Date(now.getTime() - STALE_REVIEW_WAIT_GRACE_MS), now)).toBe(true);
    expect(isReviewWaitStale(new Date(now.getTime() - 60 * 60_000), now)).toBe(true);
  });

  it("puts the deferred wake cutoff one grace window before now", () => {
    expect(staleDeferredWakeCutoff(now).getTime()).toBe(now.getTime() - STALE_REVIEW_WAIT_GRACE_MS);
  });
});
