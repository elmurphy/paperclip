/**
 * A review stage can be handed to a reviewer whose wake was parked or dropped
 * (for example behind a run that was cancelled by the handoff). Until the
 * reviewer has had a fair chance to start, such a wake still counts as a live
 * path. After this grace, an issue that has not changed is treated as stranded.
 */
export const STALE_REVIEW_WAIT_GRACE_MS = 5 * 60_000;

/** The in_review issue has not changed since before the grace window opened. */
export function isReviewWaitStale(
  issueUpdatedAt: Date,
  now: Date,
  graceMs: number = STALE_REVIEW_WAIT_GRACE_MS,
): boolean {
  return now.getTime() - issueUpdatedAt.getTime() >= graceMs;
}

/** Deferred wakes requested at or before this instant no longer prove a live path. */
export function staleDeferredWakeCutoff(
  now: Date,
  graceMs: number = STALE_REVIEW_WAIT_GRACE_MS,
): Date {
  return new Date(now.getTime() - graceMs);
}
