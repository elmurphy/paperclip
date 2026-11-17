import { describe, expect, it } from "vitest";
import { shouldKeepActorRunOnReviewHandoff } from "./review-handoff-run-stop.js";

const base = {
  actorAgentId: "worker",
  actorRunId: "run-1",
  existingAssigneeAgentId: "worker",
  activeRunId: "run-1",
  nextStatus: "in_review",
  workflowControlledAssignment: true,
  nextExecutionStateStatus: "pending",
};

describe("shouldKeepActorRunOnReviewHandoff", () => {
  it("keeps the worker's own run when it hands the issue to a review stage", () => {
    expect(shouldKeepActorRunOnReviewHandoff(base)).toBe(true);
  });

  it.each([
    ["a board user acts", { actorAgentId: null, actorRunId: null }],
    ["another agent acts", { actorAgentId: "manager", actorRunId: "run-9" }],
    ["the active run is not the actor's run", { activeRunId: "run-2" }],
    ["the actor has no run id", { actorRunId: null }],
    ["the status is not in_review", { nextStatus: "in_progress" }],
    ["the assignment is not workflow controlled", { workflowControlledAssignment: false }],
    ["no review stage becomes pending", { nextExecutionStateStatus: "changes_requested" }],
    ["the execution state is cleared", { nextExecutionStateStatus: undefined }],
  ])("still stops the run when %s", (_name, override) => {
    expect(shouldKeepActorRunOnReviewHandoff({ ...base, ...override })).toBe(false);
  });
});
