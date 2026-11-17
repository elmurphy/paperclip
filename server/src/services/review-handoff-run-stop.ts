/**
 * An agent that hands its own issue to a review stage does so from inside the
 * run that did the work. Cancelling that run leaves a terminal run with an
 * unreleased lease or process behind. The execution blocker then reports the
 * issue as owned by the stopped run, and the reviewer's wake is recorded as
 * `skipped` (execution_reconciliation_required) instead of being delivered.
 * The worker run ends by itself right after the handoff, so it must be kept.
 */
export function shouldKeepActorRunOnReviewHandoff(input: {
  actorAgentId: string | null | undefined;
  actorRunId: string | null | undefined;
  existingAssigneeAgentId: string | null | undefined;
  activeRunId: string;
  nextStatus: unknown;
  workflowControlledAssignment: boolean | undefined;
  nextExecutionStateStatus: unknown;
}): boolean {
  return Boolean(
    input.actorAgentId &&
      input.actorAgentId === input.existingAssigneeAgentId &&
      input.actorRunId &&
      input.actorRunId === input.activeRunId &&
      input.nextStatus === "in_review" &&
      input.workflowControlledAssignment === true &&
      input.nextExecutionStateStatus === "pending",
  );
}
