// #4559 — a task's time budget counts only the time in which its worker's host
// answered. Driven through real reconciler ticks with a fake clock and a fake
// backend whose host can be made unreachable.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  setupReconcilerTestLifecycle,
  inertBackendMembers,
  fakeInfo,
  createSessionAndTask,
  getTask,
  openApp,
  setTask,
} from "../helpers/task-reconciler-harness.js";

vi.mock("../../src/services/push-delivery.js", (io) => h.mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => h.mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => h.mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => h.mockNodePtyFactory());
vi.mock("node:child_process", (io) => h.mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => h.mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", (io) => h.mockTaskReseedFactory(io));
vi.mock("../../src/services/host-git.js", (io) => h.mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => h.mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => h.mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => h.mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { countBudgetTime, countTaskBudgetTime, freshBudget, isBudgetSpent } =
  await import("../../src/services/task-budget.js");
const sessionBackend = await import("../../src/services/session-backend.js");

const MIN = 60_000;
// The default reconcile interval is 30 s, so one check adds at most a minute.
const CAP = 60_000;

describe("task time budget (#4559)", () => {
  setupReconcilerTestLifecycle("task-budget");

  let reachable = true;
  let now = 0;

  beforeEach(() => {
    reachable = true;
    now = Math.floor(Date.now() / 1000) * 1000;
    vi.useFakeTimers({ toFake: ["Date"], now });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Moves the clock on; the session stays busy, so nothing but the budget acts. */
  function advance(ms: number) {
    now += ms;
    vi.setSystemTime(now);
  }

  async function running(intervalSeconds = 30): Promise<{ app: TestApp; taskId: number }> {
    const app = await openApp();
    // The suite shares one database, so a test's interval must not leak.
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { sessions: { reconcileIntervalSeconds: intervalSeconds } },
    });
    const { taskId, sessionId } = await createSessionAndTask(app, "in_progress", new Date(now));
    await setTask(app, taskId, freshBudget(new Date(now)));
    const backend = {
      ...inertBackendMembers(),
      liveStatus: vi.fn(async () => {
        if (!reachable) throw new Error("host unreachable");
        return {
          [String(sessionId)]: fakeInfo({
            activity: "working",
            agentTurnInFlight: true,
            lastOutputAt: Date.now(),
          }),
        };
      }),
      liveness: vi.fn().mockResolvedValue({}),
      terminate: vi.fn().mockResolvedValue(undefined),
      getScrollback: vi.fn().mockResolvedValue(Buffer.alloc(0)),
      getRenderedScrollback: vi.fn().mockResolvedValue(""),
      compareWorktreePaths: vi.fn().mockResolvedValue([]),
    };
    vi.spyOn(sessionBackend, "resolveBackend").mockReturnValue(backend as never);
    return { app, taskId };
  }

  /** `count` ticks, `apart` milliseconds apart. */
  async function tick(app: TestApp, count: number, apart = MIN) {
    for (let i = 0; i < count; i++) {
      advance(apart);
      await reconcileTasks(app);
    }
  }

  const used = async (app: TestApp, taskId: number) => (await getTask(app, taskId)).budgetUsedMs;

  it("does not count two unreachable hours, then fails after the remaining reachable time", async () => {
    // A 5-minute reconcile interval (cap: 10), so two hours take few ticks.
    const { app, taskId } = await running(300);
    await tick(app, 2, 5 * MIN);
    expect(await used(app, taskId)).toBe(10 * MIN);

    reachable = false;
    await tick(app, 4, 30 * MIN);
    expect(await used(app, taskId)).toBe(10 * MIN);

    reachable = true;
    await tick(app, 1, 5 * MIN);
    // The first answered check adds the cap, not the two hours.
    expect(await used(app, taskId)).toBe(20 * MIN);

    await tick(app, 20, 5 * MIN);
    expect(await used(app, taskId)).toBe(120 * MIN);
    expect((await getTask(app, taskId)).status).toBe("in_progress");
    await tick(app, 1, 5 * MIN);
    const failed = await getTask(app, taskId);
    expect(failed.status).toBe("failed");
    expect(failed.failureReason).toContain("budget exceeded after 120 minutes");
    expect(failed.failureDiagnostics).toContain("host away for another");
  }, 120_000);

  it("adds only the cap for each single answered tick in an unreachable period", async () => {
    const { app, taskId } = await running();
    for (let i = 1; i <= 4; i++) {
      advance(15 * MIN);
      reachable = true;
      await reconcileTasks(app);
      expect(await used(app, taskId)).toBe(i * CAP);
      reachable = false;
      await reconcileTasks(app);
    }
  });

  it("does not count the same time twice for two passes at once", async () => {
    const { app, taskId } = await running();
    advance(MIN);
    await Promise.all([reconcileTasks(app), reconcileTasks(app), countTaskBudgetTime(app)]);
    expect(await used(app, taskId)).toBe(MIN);
    // A pass whose clock is behind the last check neither adds nor rewinds.
    expect(countBudgetTime(app, taskId, new Date(now - MIN))).toBe(MIN);
    expect((await getTask(app, taskId)).budgetCheckedAt?.getTime()).toBe(now);
  });

  it("keeps the used time across a restart, counting the downtime only up to the cap", async () => {
    const { app, taskId } = await running();
    await tick(app, 5);
    // All of it is on the row, so a new process carries on from it.
    advance(60 * MIN);
    await countTaskBudgetTime(app);
    expect(await used(app, taskId)).toBe(5 * MIN + CAP);
  });

  it("starts a task already running at release at zero", async () => {
    const { app, taskId } = await running();
    await setTask(app, taskId, {
      claimedAt: new Date(now - 600 * MIN),
      budgetUsedMs: 0,
      budgetCheckedAt: null,
    });
    await reconcileTasks(app);
    expect(await getTask(app, taskId)).toMatchObject({ status: "in_progress", budgetUsedMs: 0 });
    await tick(app, 1);
    expect(await used(app, taskId)).toBe(MIN);
  });

  it("counts nothing for an unreachable host or a task with no worker", async () => {
    const { app, taskId } = await running();
    reachable = false;
    advance(MIN);
    await countTaskBudgetTime(app);
    expect(await used(app, taskId)).toBe(0);
    await setTask(app, taskId, { status: "reviewing" });
    expect(countBudgetTime(app, taskId, new Date(now))).toBe(0);
  });

  it("treats 0 minutes as no limit", () => {
    expect(isBudgetSpent({ budgetUsedMs: 10_000 * MIN }, 0)).toBe(false);
    expect(isBudgetSpent({ budgetUsedMs: 120 * MIN }, 120)).toBe(false);
    expect(isBudgetSpent({ budgetUsedMs: 120 * MIN + 1 }, 120)).toBe(true);
  });
});
