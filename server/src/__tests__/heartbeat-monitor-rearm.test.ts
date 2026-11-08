import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createRunDispatch, type PostCommitEffect } from "../modules/run-dispatch/index.js";
import { evaluateAgentInvokabilityFromDb } from "../services/agent-invokability.js";
import { createHeartbeatRunState } from "../services/heartbeat/run-state.js";
import { createHeartbeatRetries, type HeartbeatRetryDependencies } from "../services/heartbeat/retries.js";

type Run = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;

function callbacks() {
  return {
    getRun: vi.fn<HeartbeatRetryDependencies["getRun"]>(async () => null),
    getAgent: vi.fn<HeartbeatRetryDependencies["getAgent"]>(async () => undefined),
    resolveSessionBeforeForWakeup: vi.fn(async () => null),
    resolveResponsibleUserIdForRunContext: vi.fn(async () => "retry-user"),
    getAgentInvokability: vi.fn<HeartbeatRetryDependencies["getAgentInvokability"]>(async () => ({ invokable: true })),
    appendRunEvent: vi.fn<HeartbeatRetryDependencies["appendRunEvent"]>(async () => undefined),
    escalatePlanApprovalResumeFailureNeedsAttention: vi.fn(async () => null),
    recordPlanApprovalResumeFailureRetry: vi.fn(async () => null),
    setRunStatusIfRunning: vi.fn<HeartbeatRetryDependencies["setRunStatusIfRunning"]>(async () => ({ updated: false, run: null })),
    setWakeupStatus: vi.fn(async () => undefined),
    releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
    finalizeAgentStatus: vi.fn(async () => undefined),
    getWorktreeExecutionCutoff: vi.fn(async (): Promise<Date | null> => null),
    applyRunDispatchPostCommitEffects: vi.fn<(effects: PostCommitEffect[]) => void>(),
    runDispatch: {
      evaluateScheduledRetryGate: vi.fn<HeartbeatRetryDependencies["runDispatch"]["evaluateScheduledRetryGate"]>(async () => ({ allowed: true })),
      promoteDueScheduledRetries: vi.fn<HeartbeatRetryDependencies["runDispatch"]["promoteDueScheduledRetries"]>(async () => ({ promoted: 0, runIds: [], postCommitEffects: [] })),
      promoteScheduledRetry: vi.fn<HeartbeatRetryDependencies["runDispatch"]["promoteScheduledRetry"]>(async () => ({ outcome: "not_promoted" })),
    },
  } satisfies HeartbeatRetryDependencies;
}

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping monitor re-arm PostgreSQL tests: ${support.reason ?? "unsupported host"}`);

// MUR-2425: consuming a monitor clears monitorNextCheckAt and strips the
// monitor policy. When the woken run then exhausts its bounded retry budget,
// nothing re-arms the monitor and the task goes dark. The retry module must
// re-arm it for monitor-source runs only.
describePostgres("issue monitor re-arm after an exhausted monitor run", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  const now = new Date("2026-11-08T12:00:00Z");

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("heartbeat-monitor-rearm-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await database?.cleanup();
  });

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agents);
    await db.delete(companies);
  });

  function boundRetries() {
    const state = createHeartbeatRunState(db);
    const deps = {
      ...callbacks(),
      getRun: state.getRun,
      getAgent: state.getAgent,
      resolveSessionBeforeForWakeup: state.resolveSessionBeforeForWakeup,
      getAgentInvokability: (agent: Agent | null | undefined) => evaluateAgentInvokabilityFromDb(db, agent),
      runDispatch: createRunDispatch(db),
    };
    return { retries: createHeartbeatRetries(db, deps), deps };
  }

  async function fixture(contextSnapshot: (issueId: string) => Record<string, unknown>) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Monitor rearm", issuePrefix: `M${companyId.slice(0, 8)}` });
    const [agent] = await db.insert(agents).values({
      companyId,
      name: "Monitor agent",
      adapterType: "pi_local",
      status: "active",
    }).returning();
    const [issue] = await db.insert(issues).values({
      companyId,
      title: "Monitor task",
      status: "in_progress",
      assigneeAgentId: agent.id,
      monitorNextCheckAt: null,
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId: agent.id,
      scopeKind: "issue",
      issueId: issue.id,
      status: "failed",
      errorCode: "adapter_failed",
      finishedAt: now,
      contextSnapshot: contextSnapshot(issue.id),
    }).returning();
    return { companyId, agent, issue, run };
  }

  it("re-arms the monitor after an exhausted monitor-fire run", async () => {
    // The service checks monitor bounds against the real clock, so keep this
    // far enough ahead to stay valid regardless of the injected `now`.
    const timeoutAt = "2030-01-01T00:00:00.000Z";
    const { issue, run, agent } = await fixture((issueId) => ({
      issueId,
      source: "issue.monitor",
      monitorAttemptCount: 1,
      maxAttempts: 3,
      timeoutAt,
      monitorNotes: "waiting on CI",
      serviceName: "github-ci",
      recoveryPolicy: "wake_owner",
    }));

    const { retries } = boundRetries();
    // maxAttempts: 0 forces the bounded-retry budget to be already exhausted.
    const result = await retries.scheduleBoundedRetryForRun(run as Run, agent as Agent, { now, maxAttempts: 0 });
    expect(result).toMatchObject({ outcome: "retry_exhausted" });

    const [rearmed] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(rearmed.monitorNextCheckAt).not.toBeNull();
    expect(rearmed.monitorNextCheckAt!.getTime()).toBe(now.getTime() + 5 * 60 * 1000);
    expect(rearmed.monitorScheduledBy).toBe("assignee");
    expect(rearmed.monitorNotes).toBe("waiting on CI");
    expect(rearmed.executionPolicy).toMatchObject({
      monitor: expect.objectContaining({
        serviceName: "github-ci",
        maxAttempts: 3,
        timeoutAt,
        notes: "waiting on CI",
        recoveryPolicy: "wake_owner",
      }),
    });

    const activities = await db.select().from(activityLog).where(eq(activityLog.entityId, issue.id));
    expect(activities.some((row) => row.action === "issue.monitor_rearmed_after_failed_run" && row.runId === run.id)).toBe(true);
  });

  it("leaves a non-monitor run's issue monitor untouched", async () => {
    const { issue, run, agent } = await fixture((issueId) => ({
      issueId,
      source: "issue.timer",
      monitorAttemptCount: 1,
      maxAttempts: 3,
    }));

    const { retries } = boundRetries();
    const result = await retries.scheduleBoundedRetryForRun(run as Run, agent as Agent, { now, maxAttempts: 0 });
    expect(result).toMatchObject({ outcome: "retry_exhausted" });

    const [untouched] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(untouched.monitorNextCheckAt).toBeNull();
    const activities = await db.select().from(activityLog).where(eq(activityLog.entityId, issue.id));
    expect(activities.some((row) => row.action === "issue.monitor_rearmed_after_failed_run")).toBe(false);
  });
});
