// A conflict round's handoff is held while its head still conflicts with the
// base (#4352), driven through reconciler ticks. The git answer itself is
// covered in git-merge-check.test.ts.
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  createSessionAndTask,
  getTask,
  mockSessionInfo,
  openApp,
  setTask,
  setupReconcilerTestLifecycle,
} from "../helpers/task-reconciler-harness.js";

const mockPrompt = vi.fn(async (..._args: unknown[]) => "typed");
const mockCheck = vi.fn();

vi.mock("../../src/services/push-delivery.js", (io) => h.mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => h.mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => h.mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => h.mockNodePtyFactory());
vi.mock("node:child_process", (io) => h.mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => h.mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", async (io) => ({
  ...(await h.mockTaskReseedFactory(io)),
  promptLiveTaskWorker: mockPrompt,
}));
vi.mock("../../src/services/task-rebase-ancestry.js", async (io) => ({
  ...(await io<object>()),
  readBranchTip: async () => "a".repeat(40),
}));
vi.mock("../../src/services/git-merge-check.js", () => ({
  fetchedHeadMergesIntoBase: mockCheck,
}));
vi.mock("../../src/services/host-git.js", (io) => h.mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => h.mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => h.mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => h.mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { NUDGE_TURN_GRACE_MS } = await import("../../src/services/task-nudge.js");
const { MAX_BASE_CONFLICT_REPEATS } = await import("../../src/services/task-base-conflict.js");
const { autoReturnTask } = await import("../../src/services/task-reconciler-auto-return.js");
const { projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const CONFLICTS = { state: "conflicts", baseRef: "origin/main", paths: ["drizzle/0172.sql"] };

beforeEach(() => {
  mockPrompt.mockReset().mockResolvedValue("typed");
  mockCheck.mockReset().mockResolvedValue(CONFLICTS);
});

/** A conflict round whose worker just ended its turn. */
async function conflictRound(fields: Parameters<typeof setTask>[2] = {}) {
  const app = await openApp();
  const claimedAt = new Date(Date.now() - 60_000);
  const { taskId } = await createSessionAndTask(app, "in_progress", claimedAt);
  await setTask(app, taskId, {
    lastAutoReturnReason: "conflict",
    resumeRoundReason: "conflict",
    resumeSeedPrompt: "rebase",
    worktreePath: "/tmp/base-conflict-wt",
    branchName: "mullion/task-x",
    ...fields,
  });
  let turnEnd = Date.now() - 1_000;
  mockSessionInfo(app, () => ({ lastTurnEndedAt: turnEnd }));
  const tick = async () => {
    await reconcileTasks(app);
    return getTask(app, taskId);
  };
  return { tick, endTurn: () => (turnEnd += 500) };
}

describe("reconcileTasks — a conflict round that still conflicts (#4352)", () => {
  setupReconcilerTestLifecycle("task-base-conflict");

  beforeEach(() => {
    h.reconcilerMocks.mockResolveHostGitStatus.mockResolvedValue(h.gitStatus("abc", true));
  });

  it("stays in_progress with one follow-up, not repeated for the same turn", async () => {
    const { tick } = await conflictRound();

    expect(await tick()).toMatchObject({ status: "in_progress", baseConflictRepeats: 1 });
    expect(mockPrompt).toHaveBeenCalledTimes(1);
    expect(mockPrompt.mock.calls[0][2]).toContain("`drizzle/0172.sql`");

    expect(await tick()).toMatchObject({
      status: "in_progress",
      baseConflictRepeats: 1,
      nudgeCount: 0,
      autoReturnRounds: 0,
    });
    expect(mockPrompt).toHaveBeenCalledTimes(1);
  });

  it("asks again after the next turn, then hands off when the repeats are used up", async () => {
    const { tick, endTurn } = await conflictRound();

    await tick();
    endTurn();
    expect(await tick()).toMatchObject({ status: "in_progress", baseConflictRepeats: 2 });
    endTurn();
    expect((await tick()).status).toBe("reviewing");
    expect(mockPrompt).toHaveBeenCalledTimes(MAX_BASE_CONFLICT_REPEATS);
  });

  it("hands off when the answered turn still reads as finished past the grace", async () => {
    const { tick } = await conflictRound({
      baseConflictRepeats: 1,
      baseConflictRepeatAt: new Date(Date.now() - NUDGE_TURN_GRACE_MS - 1_000),
      baseConflictRepeatTurnEnd: Date.now(),
    });
    expect((await tick()).status).toBe("reviewing");
    expect(mockPrompt).not.toHaveBeenCalled();
  });

  it("gives a new auto-return round its own repeats", async () => {
    const app = await openApp();
    const { taskId } = await createSessionAndTask(app, "in_progress", new Date());
    await setTask(app, taskId, {
      status: "reviewing",
      baseConflictRepeats: 2,
      baseConflictRepeatAt: new Date(),
      baseConflictRepeatTurnEnd: 1,
    });
    const { projectId } = await getTask(app, taskId);
    const project = app.db.select().from(projects).where(eq(projects.id, projectId)).get()!;
    h.reconcilerMocks.mockReseedTaskIfSessionExited.mockResolvedValue(true);

    await autoReturnTask(app, await getTask(app, taskId), project, {
      reason: "conflict",
      seedPrompt: async () => "rebase",
    });

    expect(await getTask(app, taskId)).toMatchObject({
      status: "in_progress",
      baseConflictRepeats: 0,
      baseConflictRepeatAt: null,
      baseConflictRepeatTurnEnd: null,
    });
  });

  it.each([{ state: "clean" }, { state: "unknown" }])("hands off a $state head", async (answer) => {
    mockCheck.mockResolvedValue(answer);
    const { tick } = await conflictRound();
    expect(await tick()).toMatchObject({ status: "reviewing", baseConflictRepeats: 0 });
    expect(mockCheck).toHaveBeenCalled();
  });

  it("hands off when the live session cannot be typed into", async () => {
    mockPrompt.mockResolvedValue("declined");
    const { tick } = await conflictRound();
    expect((await tick()).status).toBe("reviewing");
  });

  it.each([
    ["another round", { lastAutoReturnReason: "ci" as const, resumeRoundReason: "ci" as const }],
    ["a reject after a conflict round", { resumeRoundReason: null }],
  ])("does not check %s", async (_name, fields) => {
    const { tick } = await conflictRound(fields);
    expect((await tick()).status).toBe("reviewing");
    expect(mockCheck).not.toHaveBeenCalled();
  });
});
