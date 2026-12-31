// The worker nudges task-nudge.ts decides — a stalled in-flight turn
// (nudgeStalledWorker) and a no-commit worker stuck behind a background shell
// job (#3188, nudgeShellTailWorker) — driven through a reconciler tick, which
// only hands them the live session. Moved out of the reconciler's suites; the
// reconciler's own failure path for a stalled worker stays there.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type * as TaskReseed from "../../src/services/task-reseed.js";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  fakeInfo,
  createSessionAndTask,
  createSessionAndTaskWithBase,
  getTask,
  gitStatus,
  openApp,
  setTask,
  mockSessionInfo,
} from "../helpers/task-reconciler-harness.js";

const mockPromptLiveTaskWorker = vi.fn(async () => "typed" as const);

vi.mock("../../src/services/push-delivery.js", (io) => h.mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => h.mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => h.mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => h.mockNodePtyFactory());
vi.mock("node:child_process", (io) => h.mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => h.mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", async (io) => ({
  ...(await h.mockTaskReseedFactory(io)),
  promptLiveTaskWorker: mockPromptLiveTaskWorker,
}));
vi.mock("../../src/services/host-git.js", (io) => h.mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => h.mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => h.mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => h.mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => h.mockGithubFactory(io));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { WORKER_STALL_MS, NUDGE_TURN_GRACE_MS, MAX_WORKER_NUDGES, nudgeStalledWorker } =
  await import("../../src/services/task-nudge.js");
const { resolveBackend } = await import("../../src/services/session-backend.js");
const { registerTaskTransitionListener } = await import("../../src/services/task-state.js");
const { tasks } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const MIN = 60_000;

beforeEach(() => {
  mockPromptLiveTaskWorker.mockReset();
  mockPromptLiveTaskWorker.mockResolvedValue("typed");
});

/** After the tick: still `status`, `nudgeCount` nudges, and no prompt typed. */
async function expectNotNudged(app: TestApp, taskId: number, status: string, nudgeCount: number) {
  const row = await getTask(app, taskId);
  expect(row.status).toBe(status);
  expect(row.nudgeCount).toBe(nudgeCount);
  expect(mockPromptLiveTaskWorker).not.toHaveBeenCalled();
}

/**
 * An in_progress worker with `fields` on its row (claimed 70 minutes back
 * unless `fields` says otherwise) whose live info reads `info()`.
 */
async function worker(fields: Parameters<typeof setTask>[2], info: () => Record<string, unknown>) {
  const app = await openApp();
  const { taskId } = await createSessionAndTask(app, "in_progress");
  await setTask(app, taskId, { claimedAt: new Date(Date.now() - 70 * MIN), ...fields });
  mockSessionInfo(app, info);
  return { app, taskId };
}

/** A turn that is not in flight and has been silent `ms` (past the stall bound by default). */
const silent = (ms = WORKER_STALL_MS + MIN) => ({
  agentTurnInFlight: false,
  lastTurnEndedAt: null,
  lastActivityAt: Date.now() - ms,
});

/** One stall nudge that landed just past NUDGE_TURN_GRACE_MS ago. */
function nudgedPastGrace(stall = true) {
  const at = new Date(Date.now() - (NUDGE_TURN_GRACE_MS + MIN));
  return { nudgeCount: 1, lastNudgedAt: at, lastStallNudgedAt: stall ? at : null };
}

describe("reconcileTasks — stalled in-flight worker nudge & early fail", () => {
  setupReconcilerTestLifecycle("task-nudge-worker");

  it("leaves a mid-turn worker alone when silent for under WORKER_STALL_MS", async () => {
    const app = await openApp();
    const { taskId } = await createSessionAndTask(app, "in_progress");
    mockSessionInfo(app, () => ({
      agentTurnInFlight: true,
      lastActivityAt: Date.now() - (WORKER_STALL_MS - MIN),
    }));

    await reconcileTasks(app);

    await expectNotNudged(app, taskId, "in_progress", 0);
  });

  it("nudges once when silent past WORKER_STALL_MS and waits during NUDGE_TURN_GRACE_MS", async () => {
    // PtyManager caps agentTurnInFlight at 15m, so by 45m+ of silence it is
    // false while lastTurnEndedAt remains null (or < claimedAt).
    const silentSince = Date.now() - (WORKER_STALL_MS + MIN);
    const { app, taskId } = await worker({ claimedAt: new Date(Date.now() - 60 * MIN) }, () => ({
      ...silent(),
      lastActivityAt: silentSince,
    }));

    await reconcileTasks(app);

    let row = await getTask(app, taskId);
    expect(row.status).toBe("in_progress");
    expect(row.nudgeCount).toBe(1);
    expect(row.lastNudgedAt).not.toBeNull();
    expect(row.lastStallNudgedAt).not.toBeNull();
    expect(mockPromptLiveTaskWorker).toHaveBeenCalledTimes(1);

    // Next tick within NUDGE_TURN_GRACE_MS must neither re-nudge nor fail, even
    // when the nudge's own TUI redraw bumped lastActivityAt right after typing.
    const nudgeEchoAt = row.lastStallNudgedAt!.getTime() + 1_000;
    mockSessionInfo(app, () => ({
      agentTurnInFlight: true,
      lastTurnEndedAt: null,
      lastActivityAt: nudgeEchoAt,
    }));
    await reconcileTasks(app);

    row = await getTask(app, taskId);
    expect(row.status).toBe("in_progress");
    expect(row.nudgeCount).toBe(1);
    expect(mockPromptLiveTaskWorker).toHaveBeenCalledTimes(1);
  });

  it.each(["snapshot", "fresh"] as const)(
    "never types a stall nudge into a worker flagged worker-not-started (%s row)",
    async (source) => {
      const app = await openApp();
      const { taskId } = await createSessionAndTask(app, "in_progress");
      await setTask(app, taskId, {
        claimedAt: new Date(Date.now() - 60 * MIN),
        needsHumanReason: "worker-not-started",
      });
      const info = fakeInfo(silent());
      vi.spyOn(app.pty, "get").mockReturnValue({ toInfo: () => info } as never);
      if (source === "snapshot") {
        await reconcileTasks(app);
      } else {
        // The tick's snapshot predates a flag set earlier in the same tick.
        const row = await getTask(app, taskId);
        const result = await nudgeStalledWorker(
          app,
          { ...row, needsHumanReason: null },
          info as never,
          new Date(),
        );
        expect(result).toEqual({ action: "none" });
      }
      await expectNotNudged(app, taskId, "in_progress", 0);
    },
  );

  it("never nudges or fails a worker with an outstanding background task", async () => {
    const { app, taskId } = await worker(nudgedPastGrace(), () => ({
      ...silent(WORKER_STALL_MS + NUDGE_TURN_GRACE_MS + MIN),
      outstandingBackgroundTasks: [
        { id: "bg-1", kind: "shell", description: "make test", startedAt: Date.now() - MIN },
      ],
    }));

    await reconcileTasks(app);

    expect((await getTask(app, taskId)).status).toBe("in_progress");
    expect(mockPromptLiveTaskWorker).not.toHaveBeenCalled();
  });

  it("takes output within 15 s of a typed stall nudge as its echo", async () => {
    const at = new Date(Date.now() - MIN);
    const { app, taskId } = await worker(
      { nudgeCount: 1, lastNudgedAt: at, lastStallNudgedAt: at },
      () => silent(),
    );
    const row = await getTask(app, taskId);
    // As stored: the columns drop sub-second precision.
    const t = row.lastStallNudgedAt!.getTime();
    const info = fakeInfo({ agentTurnInFlight: true, lastActivityAt: t + 5_000 });
    const tick = (ms: number) => nudgeStalledWorker(app, row, info as never, new Date(t + ms));

    expect(await tick(9 * MIN)).toEqual({ action: "none" });
    expect(await tick(11 * MIN)).toMatchObject({ action: "fail" });
  });

  // [title, row fields, live info, expected status, expected nudgeCount]
  for (const [title, fields, info, status, nudgeCount] of [
    [
      "never nudges or fails a worker with active subagents (subagentCount > 0)",
      {},
      () => ({ ...silent(), subagentCount: 1 }),
      "in_progress",
      0,
    ],
    [
      "never nudges or fails a worker in rate-limit grace",
      { lastRateLimitAt: new Date(Date.now() - MIN) },
      () => silent(),
      "in_progress",
      0,
    ],
    [
      "never fails a worker that produced output after the nudge",
      nudgedPastGrace(),
      () => ({
        agentTurnInFlight: true,
        lastTurnEndedAt: null,
        lastActivityAt: Date.now() - 10_000,
      }),
      "in_progress",
      1,
    ],
    [
      "does not fail on a continuation nudge (lastStallNudgedAt null) before WORKER_STALL_MS",
      nudgedPastGrace(false),
      () => ({
        agentTurnInFlight: true,
        lastTurnEndedAt: null,
        lastActivityAt: Date.now() - (NUDGE_TURN_GRACE_MS + MIN) + 1_000,
      }),
      "in_progress",
      1,
    ],
    [
      "ignores a worker whose turn already ended in this spell",
      {},
      () => ({ ...silent(), lastTurnEndedAt: Date.now() - 69 * MIN }),
      "reviewing",
      0,
    ],
    [
      "leaves the budget as backstop when MAX_WORKER_NUDGES was spent on continuation nudges (lastStallNudgedAt null)",
      {
        nudgeCount: MAX_WORKER_NUDGES,
        lastNudgedAt: new Date(Date.now() - 20 * MIN),
        lastStallNudgedAt: null,
      },
      () => silent(),
      "in_progress",
      MAX_WORKER_NUDGES,
    ],
  ] as const) {
    it(title, async () => {
      const { app, taskId } = await worker(fields, info);

      await reconcileTasks(app);

      await expectNotNudged(app, taskId, status, nudgeCount);
    });
  }

  it("never nudges or fails a worker whose row transitioned to reviewing meanwhile", async () => {
    const app = await openApp();
    const { taskId } = await createSessionAndTask(app, "in_progress");
    await setTask(app, taskId, { claimedAt: new Date(Date.now() - 60 * MIN) });
    vi.spyOn(app.pty, "get").mockReturnValue({
      toInfo: () => {
        // Simulate a concurrent transition to reviewing after the tick's SELECT.
        app.db.update(tasks).set({ status: "reviewing" }).where(eq(tasks.id, taskId)).run();
        return fakeInfo(silent());
      },
    } as never);

    await reconcileTasks(app);

    await expectNotNudged(app, taskId, "reviewing", 0);
  });

  it("asks an agent that takes no typed prompt once per stall, then fails it", async () => {
    const actual = await vi.importActual<typeof TaskReseed>("../../src/services/task-reseed.js");
    mockPromptLiveTaskWorker.mockImplementation(actual.promptLiveTaskWorker as never);
    const backend = resolveBackend({} as never, "local");
    const prompt = vi
      .spyOn(Object.getPrototypeOf(backend) as typeof backend, "prompt")
      .mockResolvedValue({ ok: false, status: 501, error: "not supported" });
    let lastActivityAt = Date.now() - (WORKER_STALL_MS + MIN);
    const { app, taskId } = await worker({}, () => ({ ...silent(), lastActivityAt }));
    const tick = async (now: number) =>
      nudgeStalledWorker(
        app,
        await getTask(app, taskId),
        app.pty.get("1")!.toInfo(),
        new Date(now),
      );
    const noticed = Date.now();

    expect(await tick(noticed)).toEqual({ action: "none" });
    const row = await getTask(app, taskId);
    expect(row.lastStallNudgedAt).not.toBeNull();
    expect(row).toMatchObject({ nudgeCount: 0, lastNudgedAt: null });

    expect(await tick(noticed + NUDGE_TURN_GRACE_MS - MIN)).toEqual({ action: "none" });
    expect(await tick(noticed + NUDGE_TURN_GRACE_MS + MIN)).toMatchObject({ action: "fail" });
    lastActivityAt = noticed + 5_000; // inside the echo window: nothing was typed
    expect(await tick(noticed + NUDGE_TURN_GRACE_MS + MIN)).toEqual({ action: "none" });
    expect(prompt).toHaveBeenCalledTimes(1);
    prompt.mockRestore();
  });

  it("fails early when MAX_WORKER_NUDGES is exhausted and a stall nudge already landed in this spell", async () => {
    const transitions: Array<{ taskId: number; to: string; via: string }> = [];
    registerTaskTransitionListener((_app, p) => {
      transitions.push({ taskId: p.taskId, to: p.to, via: p.via });
    });
    const stallNudgedAt = new Date(Date.now() - 55 * MIN);
    const { app, taskId } = await worker(
      {
        claimedAt: new Date(Date.now() - 105 * MIN),
        nudgeCount: MAX_WORKER_NUDGES,
        lastNudgedAt: stallNudgedAt,
        lastStallNudgedAt: stallNudgedAt,
      },
      () => silent(),
    );
    vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("failed");
    expect(row.failureReason).toMatch(/^worker stalled: no output for \d+ minutes$/);
    expect(mockPromptLiveTaskWorker).not.toHaveBeenCalled();
    expect(transitions).toContainEqual({ taskId, to: "failed", via: "worker-stalled" });
  });
});

describe("reconcileTasks shell-tail nudge (#3188)", () => {
  setupReconcilerTestLifecycle("task-nudge-shell-tail");

  const stuckJob = {
    id: "b1",
    type: "shell",
    status: "running",
    description: "while pgrep -f 'npm ci'; do sleep 5; done",
  };

  // A no-commit worker (or one at `head`), claimed 30 minutes back, whose
  // turn ended `ago` ms back with `jobs` still outstanding.
  async function stuckWorker(ago: number, jobs: unknown[], head = "0000000") {
    const app = await openApp();
    const claimedAt = new Date(Date.now() - 30 * MIN);
    const { taskId } = await createSessionAndTaskWithBase(app, "in_progress", claimedAt);
    const endedAt = Date.now() - ago;
    mockSessionInfo(app, { lastTurnEndedAt: endedAt, outstandingBackgroundTasks: jobs });
    reconcilerMocks.mockResolveHostGitStatus.mockResolvedValue(gitStatus(head, true));
    return { app, taskId };
  }

  it("nudges once at 21 min with job description and leaves unchanged latch alone on next tick", async () => {
    const { app, taskId } = await stuckWorker(21 * MIN, [stuckJob]);

    await reconcileTasks(app);

    expect(mockPromptLiveTaskWorker).toHaveBeenCalledTimes(1);
    const call = mockPromptLiveTaskWorker.mock.calls[0] as unknown[];
    expect(call[2]).toContain(stuckJob.description);
    expect(call[3]).toBe("task shell-tail nudge");
    const afterFirst = await getTask(app, taskId);
    expect(afterFirst.status).toBe("in_progress");
    expect(afterFirst.nudgeCount).toBe(1);

    await reconcileTasks(app);
    expect(mockPromptLiveTaskWorker).toHaveBeenCalledTimes(1);
    expect((await getTask(app, taskId)).nudgeCount).toBe(1);
  });

  const agentTask = { id: "a1", type: "agent", status: "running", description: "sub" };
  for (const [title, ago, jobs] of [
    ["does not nudge at 10 min when no commits are present", 10 * MIN, [stuckJob]],
    [
      "does not nudge when a non-shell background task is outstanding alongside the shell job",
      21 * MIN,
      [stuckJob, agentTask],
    ],
  ] as const) {
    it(title, async () => {
      const { app, taskId } = await stuckWorker(ago, [...jobs]);

      await reconcileTasks(app);

      expect(mockPromptLiveTaskWorker).not.toHaveBeenCalled();
      expect((await getTask(app, taskId)).status).toBe("in_progress");
    });
  }

  it("takes the existing shell-tail handoff without nudging when commits exist ahead of base", async () => {
    const { app, taskId } = await stuckWorker(21 * MIN, [stuckJob], "abcdef1");

    await reconcileTasks(app);

    expect(mockPromptLiveTaskWorker).not.toHaveBeenCalled();
    expect((await getTask(app, taskId)).status).toBe("reviewing");
  });

  it("does not count a nudge and keeps waiting when the worker cannot be typed into", async () => {
    mockPromptLiveTaskWorker.mockResolvedValue("unreachable" as never);
    const { app, taskId } = await stuckWorker(21 * MIN, [stuckJob]);

    await reconcileTasks(app);

    const row = await getTask(app, taskId);
    expect(row.status).toBe("in_progress");
    expect(row.nudgeCount).toBe(0);
    expect(row.lastNudgedAt).toBeNull();
  });
});
