// The steps a first start and a queued retry share (task-claim-steps.ts),
// observed through dispatchClaimedTask and dispatchQueuedRetry: every refusal of
// the reservation, a given-back reservation, and the row after a start.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { eq } from "drizzle-orm";
import { deriveTaskBranchName } from "../../src/services/git-worktree.js";
import { createGitRepo } from "../helpers/task-claim.js";
import type { DispatchHooks } from "../../src/services/task-claim-types.js";

vi.mock("node-pty", () => ({
  spawn: vi.fn(() => ({
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { dispatchClaimedTask } = await import("../../src/services/task-claim-dispatch.js");
const { dispatchQueuedRetry } = await import("../../src/services/task-claim-retry.js");
const { tasks, sessions, projects } = await import("../../src/db/schema.js");
const { createWorktree, removeWorktreeIfClean } =
  await import("../../src/services/git-worktree.js");
const sessionsModule = await import("../../src/services/session-lifecycle.js");
const slotModule = await import("../../src/services/task-slot-usage.js");
const workerSlotModule = await import("../../src/services/task-worker-slots.js");
const reviewCapModule = await import("../../src/services/task-review-cap.js");
const agentModule = await import("../../src/services/task-agent-resolve.js");

const tmpDb = path.join(os.tmpdir(), `task-claim-steps-${process.pid}.db`);

type App = Awaited<ReturnType<typeof buildApp>>;
type Flow = "claim" | "retry";

const OLD = new Date("2020-01-01T00:00:00Z");

async function setup(flow: Flow, extra: Partial<typeof tasks.$inferInsert> = {}) {
  const app = await buildApp();
  const cwd = createGitRepo();
  const res = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { allowDuplicate: true, createDir: true, name: "steps-p", cwd },
  });
  const projectId = res.json().id as number;
  const [placeholder] = app.db
    .insert(tasks)
    .values({ projectId, issueNumber: 4694, title: "t", status: "ready" })
    .returning()
    .all();
  const branchName = deriveTaskBranchName(placeholder);
  let worktreePath: string | null = null;
  if (flow === "retry") {
    const created = await createWorktree({ cwd, baseRef: "main", seed: branchName, branchName });
    worktreePath = created!.path!;
    await removeWorktreeIfClean(worktreePath, cwd);
  }
  app.db
    .update(tasks)
    .set({
      status: "ready",
      queuedAt: new Date(),
      resumeQueued: flow === "retry",
      branchName: flow === "retry" ? branchName : null,
      worktreePath,
      ...extra,
    })
    .where(eq(tasks.id, placeholder.id))
    .run();
  const id = placeholder.id;
  const row = () => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
  const set = (values: Partial<typeof tasks.$inferInsert>) =>
    app.db.update(tasks).set(values).where(eq(tasks.id, id)).run();
  const dispatch = (hooks?: DispatchHooks) =>
    (flow === "claim" ? dispatchClaimedTask : dispatchQueuedRetry)(app, id, hooks);
  const cleanup = async () => {
    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  };
  return { app, cwd, projectId, id, branchName, row, set, dispatch, cleanup };
}

function keptSession(app: App, projectId: number) {
  const [row] = app.db
    .insert(sessions)
    .values({ projectId, command: "bash", cwd: "/tmp/kept" })
    .returning()
    .all();
  return row;
}

function spawnsOk(app: App, projectId: number) {
  const session = keptSession(app, projectId);
  const spy = vi
    .spyOn(sessionsModule, "createSessionRecord")
    .mockResolvedValue({ ok: true, row: session, initialPromptApplied: true } as never);
  return { session, spy };
}

/** A gate whose first look runs `during`, which stands for what changes while dispatch awaits. */
function gate(peek: () => string | null | undefined = () => null, during?: () => void) {
  let calls = 0;
  return {
    peek,
    check: vi.fn(async () => {
      if (calls++ === 0) during?.();
      return null;
    }),
  };
}

beforeAll(() => {
  fs.rmSync(tmpDb, { force: true });
  process.env.DATABASE_URL = `file:${tmpDb}`;
  process.env.MULLION_TASK_MAX_CONCURRENT = "1000";
});
afterAll(() => {
  closeDb();
  fs.rmSync(tmpDb, { force: true });
  delete process.env.DATABASE_URL;
  delete process.env.MULLION_TASK_MAX_CONCURRENT;
});
afterEach(() => vi.restoreAllMocks());

describe.each(["claim", "retry"] as const)("the reservation's refusals (%s)", (flow) => {
  async function refused(run: (t: Awaited<ReturnType<typeof setup>>) => DispatchHooks) {
    const t = await setup(flow);
    const spy = vi.spyOn(sessionsModule, "createSessionRecord");
    const outcome = await t.dispatch(run(t));
    expect(spy).not.toHaveBeenCalled();
    return { t, outcome, row: t.row() };
  }

  it("the global cap", async () => {
    const { t, outcome, row } = await refused(() => {
      vi.spyOn(slotModule, "countSlots").mockReturnValue({
        total: 100_000,
        byHost: new Map(),
        byProject: new Map(),
      });
      return {};
    });
    expect(outcome).toEqual({
      ok: false,
      reason: "cap",
      limit: 1000,
      detail: "At capacity: 1000 task(s) already running",
    });
    expect(row).toMatchObject({ status: "ready", failureReason: null });
    await t.cleanup();
  });

  it("a file overlap", async () => {
    const { t, outcome, row } = await refused(() => ({
      fileOverlap: gate(() => "Waiting for #1: a.ts"),
    }));
    expect(outcome).toEqual({
      ok: false,
      reason: "file-overlap-held",
      detail: "Waiting for #1: a.ts",
    });
    expect(row).toMatchObject({ status: "ready", failureReason: "Waiting for #1: a.ts" });
    await t.cleanup();
  });

  it("the project limit", async () => {
    const { t, outcome, row } = await refused((t) => {
      t.app.db
        .update(projects)
        .set({ maxConcurrentTasks: 0 })
        .where(eq(projects.id, t.projectId))
        .run();
      t.set({ retryHostId: "gone", retryStrandedOnHost: true });
      return {};
    });
    expect(outcome).toMatchObject({ ok: false, reason: "project-cap", limit: 0 });
    expect(row).toMatchObject({
      status: "ready",
      dispatchHeld: true,
      dispatchFailingSince: null,
      failureReason: (outcome as { detail: string }).detail,
      // Only a retry drops the wait for its original host.
      retryHostId: flow === "retry" ? null : "gone",
      retryStrandedOnHost: flow !== "retry",
    });
    await t.cleanup();
  });

  it("the host limit", async () => {
    const { t, outcome, row } = await refused(() => {
      vi.spyOn(workerSlotModule, "hostSlotRefusal").mockReturnValue({
        hostId: "local",
        name: "local",
        limit: 1,
      });
      return {};
    });
    expect(outcome).toMatchObject({ ok: false, reason: "host-cap", hostId: "local", limit: 1 });
    expect(row).toMatchObject({
      status: "ready",
      dispatchHeld: true,
      failureReason: (outcome as { detail: string }).detail,
    });
    await t.cleanup();
  });

  it("a busy host", async () => {
    const { t, outcome, row } = await refused(() => ({ isHostBusy: () => true }));
    expect(outcome).toEqual({ ok: false, reason: "host-busy" });
    expect(row).toMatchObject({ status: "ready", failureReason: null });
    await t.cleanup();
  });

  it("a proposal edited while dispatch was looking", async () => {
    const { t, outcome, row } = await refused((t) => ({
      fileOverlap: gate(undefined, () =>
        t.set({ proposalState: "approved", approvedBodySha: "stale" }),
      ),
    }));
    expect(outcome).toMatchObject({ ok: false });
    expect(row.status).not.toBe("in_progress");
    await t.cleanup();
  });

  it("a task that moved while dispatch was looking", async () => {
    const { t, outcome, row } = await refused((t) => ({
      fileOverlap: gate(undefined, () => t.set({ queuedAt: null, resumeQueued: false })),
    }));
    expect(outcome).toEqual({ ok: false, reason: "not-queued" });
    expect(row.status).toBe("ready");
    await t.cleanup();
  });

  it("asks again after reading the files of a task started meanwhile", async () => {
    const t = await setup(flow);
    spawnsOk(t.app, t.projectId);
    let peeks = 0;
    const fileOverlap = gate(() => (peeks++ === 0 ? undefined : null));
    const onReserved = vi.fn();
    expect(await t.dispatch({ fileOverlap, onReserved })).toMatchObject({ ok: true });
    expect(fileOverlap.check).toHaveBeenCalledTimes(2);
    expect(onReserved).toHaveBeenCalledWith("local");
    await t.cleanup();
  });
});

describe("refusals only one flow has", () => {
  it("a first start waits at the review limit, a retry does not ask", async () => {
    vi.spyOn(reviewCapModule, "reviewCapReached").mockReturnValue({ inReview: 3, limit: 3 });
    const claim = await setup("claim");
    const outcome = await claim.dispatch();
    expect(outcome).toMatchObject({ ok: false, reason: "review-cap", limit: 3 });
    expect(claim.row()).toMatchObject({ status: "ready", dispatchHeld: true });
    await claim.cleanup();

    const retry = await setup("retry");
    spawnsOk(retry.app, retry.projectId);
    expect(await retry.dispatch()).toMatchObject({ ok: true });
    await retry.cleanup();
  });

  it("a retry with no recorded branch fails", async () => {
    const t = await setup("retry");
    const outcome = await t.dispatch({
      fileOverlap: gate(undefined, () => t.set({ branchName: null })),
    });
    expect(outcome).toMatchObject({ ok: false, reason: "no-worktree" });
    expect(t.row().status).toBe("failed");
    await t.cleanup();
  });
});

describe.each(["claim", "retry"] as const)("a given-back reservation (%s)", (flow) => {
  it("goes back to the queue on a first start, to failed on a retry", async () => {
    const t = await setup(flow, {
      retryHostId: "gone",
      retryStrandedOnHost: true,
      seedDelivered: true,
      baseSha: "cafef00d",
      failureDiagnostics: "old",
    });
    vi.spyOn(sessionsModule, "createSessionRecord").mockResolvedValue({
      ok: false,
      reason: "spawn-failed",
    } as never);
    expect(await t.dispatch()).toMatchObject({ ok: false, reason: "spawn-failed" });
    const common = {
      sessionId: null,
      dispatchReservation: null,
      failureReason: "session spawn failed",
      failureDiagnostics: null,
    };
    expect(t.row()).toMatchObject(
      flow === "claim"
        ? {
            ...common,
            status: "ready",
            claimedAt: null,
            startedAt: null,
            budgetUsedMs: 0,
            budgetCheckedAt: null,
            dispatchFailingSince: expect.any(Date),
            dispatchHeld: false,
            baseSha: null,
            seedDelivered: null,
          }
        : {
            ...common,
            status: "failed",
            resumeQueued: false,
            claimedAt: expect.any(Date),
            startedAt: expect.any(Date),
            retryHostId: null,
            retryStrandedOnHost: false,
            // The last real start's values stay.
            baseSha: "cafef00d",
            seedDelivered: true,
          },
    );
    await t.cleanup();
  });

  it("when the start throws", async () => {
    const t = await setup(flow);
    vi.spyOn(sessionsModule, "createSessionRecord").mockRejectedValue(new Error("boom"));
    expect(await t.dispatch()).toEqual({ ok: false, reason: "spawn-failed", detail: "boom" });
    expect(t.row()).toMatchObject({
      status: flow === "claim" ? "ready" : "failed",
      failureReason: "boom",
    });
    await t.cleanup();
  });
});

describe.each(["claim", "retry"] as const)("the row after a start (%s)", (flow) => {
  it("carries the session and clears the stale fields", async () => {
    const t = await setup(flow, {
      dispatchFailingSince: OLD,
      dispatchHeld: false,
      failureReason: "earlier failure",
      retryHostId: "gone",
      retryStrandedOnHost: true,
      completedAt: OLD,
      autoReturnCapAnnouncedAt: OLD,
      approvalCarriedAt: OLD,
      needsHumanReason: "cap",
      ciHoldNote: "note",
      ciBlockerIssue: 1,
      ciFailureKind: "timeout",
      ciFailureCause: "cause",
      pendingReviewReturn: "payload" as never,
      workerLastMessage: "bye",
      roundOwesCommit: true,
      roundStartHeadSha: "old",
      connectionLostAt: OLD,
      connectionLostDetail: "lost",
      connectionRetryPending: true,
    });
    const { session, spy } = spawnsOk(t.app, t.projectId);
    const outcome = await t.dispatch();
    expect(outcome).toMatchObject({ ok: true, seedDelivered: true });
    expect(spy).toHaveBeenCalledTimes(1);
    const common = {
      status: "in_progress",
      sessionId: session.id,
      dispatchReservation: null,
      worktreePath: "/tmp/kept",
      branchName: t.branchName,
      agentCommand: "claude",
      seedDelivered: true,
      claimedAt: expect.any(Date),
      startedAt: expect.any(Date),
      budgetUsedMs: 0,
      budgetCheckedAt: expect.any(Date),
      featureWorkerIdle: false,
      workerHostId: "local",
      resumeQueued: false,
      connectionLostAt: null,
      connectionLostDetail: null,
      connectionRetryPending: false,
      retryHostId: null,
      retryStrandedOnHost: false,
    };
    expect(t.row()).toMatchObject(
      flow === "claim"
        ? {
            ...common,
            placementRequirement: null,
            baseSha: expect.stringMatching(/^[0-9a-f]{40}$/),
            failureReason: null,
            dispatchFailingSince: null,
            dispatchHeld: false,
            // A first start leaves the rest of the row alone.
            needsHumanReason: "cap",
            completedAt: OLD,
          }
        : {
            ...common,
            roundStartHeadSha: expect.stringMatching(/^[0-9a-f]{7,40}$/),
            roundOwesCommit: false,
            workerLastMessage: null,
            autoReturnCapAnnouncedAt: null,
            approvalCarriedAt: null,
            needsHumanReason: null,
            ciHoldNote: null,
            ciBlockerIssue: null,
            ciFailureKind: null,
            ciFailureCause: null,
            pendingReviewReturn: null,
          },
    );
    await t.cleanup();
  });
});

describe("what a retry now does like a first start", () => {
  it.each([
    ["host-updating", "the host is being updated", "the host is being updated"],
    ["spawn-failed", "cwd does not exist", "session spawn failed: cwd does not exist"],
  ])("keeps the cause of a %s", async (reason, detail, stored) => {
    const t = await setup("retry");
    vi.spyOn(sessionsModule, "createSessionRecord").mockResolvedValue({
      ok: false,
      reason,
      detail,
    } as never);
    expect(await t.dispatch()).toEqual({ ok: false, reason: "spawn-failed", detail: stored });
    expect(t.row()).toMatchObject({ status: "failed", failureReason: stored });
    await t.cleanup();
  });

  it("starts without the text or hold of a checkout wait", async () => {
    const t = await setup("retry", {
      dispatchHeld: true,
      dispatchFailingSince: OLD,
      failureReason: "preparing checkout on mac",
    });
    spawnsOk(t.app, t.projectId);
    expect(await t.dispatch()).toMatchObject({ ok: true });
    expect(t.row()).toMatchObject({
      status: "in_progress",
      dispatchHeld: false,
      dispatchFailingSince: null,
      failureReason: null,
    });
    await t.cleanup();
  });

  it("logs a prompt a remote host did not confirm", async () => {
    const t = await setup("retry");
    vi.spyOn(agentModule, "resolveSeedDelivered").mockReturnValue(false);
    const warn = vi.spyOn(t.app.log, "warn");
    spawnsOk(t.app, t.projectId);
    expect(await t.dispatch()).toMatchObject({ ok: true, seedDelivered: false });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: t.id }),
      expect.stringContaining("possible version skew"),
    );
    await t.cleanup();
  });
});
