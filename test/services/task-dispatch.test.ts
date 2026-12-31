// task-dispatch.ts — the scheduler half of the claim/dispatch split
// (task-claim.ts). Hermes review, PR #770: the crux of this module
// (capacity accounting, the sweepPending reentrancy guard, and per-task
// backoff) had no dedicated coverage — this file is that coverage. Same
// node-pty/child_process faking as test/services/task-claim.test.ts, for
// the same reason (exercise the service directly without a real
// systemd --user session in CI).
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import { gitEnv } from "../../src/services/git-env.js";
import { eq } from "drizzle-orm";
import { seedHostResponse } from "../helpers/hosts.js";

vi.mock("../../src/services/host-git.js", async (io) =>
  (await import("../helpers/unchecked-worktree.js")).uncheckedWorktrees(io),
);

vi.mock("node-pty", () => ({
  spawn: vi.fn(() => ({
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn((command: string, args?: readonly string[], options?: object) => {
      if (command === "git") return actual.spawn(command, args, options);
      const ee = new EventEmitter();
      setImmediate(() => ee.emit("exit", 0));
      return ee;
    }),
  };
});

vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb, getDb } = await import("../../src/db/client.js");
const { enqueueTask, dispatchClaimedTask } = await import("../../src/services/task-claim.js");
const { enqueueRetry } = await import("../../src/services/task-retry.js");
const {
  dispatchQueuedTasks,
  dispatchReviewCapHeld,
  resetDispatchBackoffForTests,
  resetDispatchStateForTests,
} = await import("../../src/services/task-dispatch.js");
const { applySettingsPatch } = await import("../../src/services/settings.js");
const { recordTaskTransition } = await import("../../src/services/task-state.js");
const { startTaskWatcher } = await import("../../src/services/task-watcher.js");
const { tasks, projects, hosts } = await import("../../src/db/schema.js");
const { autoReturnTask } = await import("../../src/services/task-reconciler-auto-return.js");
const { RATE_LIMIT_PARK_REASON } = await import("../../src/shared/constants.js");

const tmpDb = path.join(os.tmpdir(), `task-dispatch-test-${process.pid}.db`);

function git(cwd: string, args: string[]) {
  execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
}

function createGitRepo(): string {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-dispatch-test-repo-"));
  git(cwd, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(cwd, "a.txt"), "a");
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", "initial", "--no-verify"]);
  return cwd;
}

describe("task-dispatch (opportunistic hook + dispatchQueuedTasks)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDispatchBackoffForTests();
    // See resetDispatchStateForTests's own doc comment — a straggling
    // background sweep from THIS test's own opportunistic hook (fire-and-
    // forget) can still be resolving after the test's own assertions and
    // app.close() have already run; reset before the next test's app ever
    // calls dispatchQueuedTasks against it.
    resetDispatchStateForTests();
    // Every test shares one tmpDb file across many short-lived `buildApp()`
    // instances (same pattern as task-claim.test.ts). Capacity accounting
    // (runOneSweep's own `inArray(tasks.status, CONCURRENCY_CAPPED_STATUSES)`
    // count) is global across the whole `tasks` table, not scoped to a
    // single test's rows — a task left "in_progress" by a finished test
    // would otherwise silently eat into the NEXT test's own
    // MULLION_TASK_MAX_CONCURRENT budget. Clear the slate between tests.
    getDb().delete(tasks).run();
    getDb().delete(projects).run();
  });

  async function createProject(app: Awaited<ReturnType<typeof buildApp>>, cwd: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "dispatch-p", cwd },
    });
    return res.json().id as number;
  }

  function insertReadyTask(
    app: Awaited<ReturnType<typeof buildApp>>,
    projectId: number,
    issueNumber: number,
    boardOrder = 0,
  ) {
    const [row] = app.db
      .insert(tasks)
      .values({ projectId, issueNumber, title: "t", status: "ready", boardOrder })
      .returning()
      .all();
    return row;
  }

  function getTask(app: Awaited<ReturnType<typeof buildApp>>, taskId: number) {
    const [row] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
    return row;
  }

  // The opportunistic hook's sweep runs a real worktree creation (actual
  // `git` subprocesses, real filesystem I/O) — genuine async work that
  // outlasts a handful of setImmediate/microtask hops. Poll instead of
  // assuming a fixed number of ticks is enough.
  async function waitFor(
    predicate: () => boolean,
    { timeoutMs = 5000, intervalMs = 20 } = {},
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("waitFor: timed out");
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    // The predicate passing means the DB row we're watching reached its
    // final state, but the background sweep promise that produced it
    // (task-dispatch.ts's fire-and-forget opportunistic hook) may still
    // have a few trailing awaits left (logging, the broadcast/sync calls
    // after its own commit) before it reaches its own `finally` and clears
    // `sweepInFlight`. A grace pause here, not just the predicate, is what
    // keeps that straggling promise from still being in flight when the
    // NEXT test's own explicit dispatchQueuedTasks call starts (see
    // resetDispatchStateForTests's own doc comment on the same hazard).
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  it("the opportunistic hook dispatches a freshly-enqueued task without an explicit dispatchQueuedTasks call", async () => {
    process.env.MULLION_TASK_MAX_CONCURRENT = "5";
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = insertReadyTask(app, projectId, 1);

    const enqueued = await enqueueTask(app, task.id, { auto: false });
    expect(enqueued.ok).toBe(true);
    // Not yet dispatched — enqueueTask's own recordTaskTransition schedules
    // the sweep via setImmediate, deliberately deferred past this point
    // (see task-dispatch.ts's own doc comment).
    expect(getTask(app, task.id).status).toBe("claimed");

    // "in_progress" is written by the reservation transaction, at the START
    // of dispatch (task-claim.ts's dispatchClaimedTask) — sessionId isn't
    // stamped until the very end, once createSessionRecord itself has
    // resolved. Wait on sessionId, not just the status flip, or this
    // assertion can observe the reserved-but-not-yet-spawned window.
    await waitFor(() => getTask(app, task.id).sessionId !== null);

    const row = getTask(app, task.id);
    expect(row.status).toBe("in_progress");
    expect(row.sessionId).not.toBeNull();

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });

  it("dispatches exactly maxConcurrent queued tasks and leaves the rest claimed", async () => {
    process.env.MULLION_TASK_MAX_CONCURRENT = "1";
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const first = insertReadyTask(app, projectId, 10, 0);
    const second = insertReadyTask(app, projectId, 11, 1);

    const firstEnqueued = await enqueueTask(app, first.id, { auto: false });
    const secondEnqueued = await enqueueTask(app, second.id, { auto: false });
    expect(firstEnqueued.ok).toBe(true);
    expect(secondEnqueued.ok).toBe(true);

    // Not an explicit dispatchQueuedTasks() call — each enqueueTask above
    // already scheduled its own opportunistic sweep (task-dispatch.ts's own
    // hook), so this exercises the real production trigger path rather
    // than racing an explicit call against those already-scheduled
    // immediates (which one wins is unspecified and irrelevant to the
    // invariant this test actually checks: at most maxConcurrent dispatch).
    await waitFor(() => getTask(app, first.id).sessionId !== null);

    const firstRow = getTask(app, first.id);
    const secondRow = getTask(app, second.id);
    // boardOrder decides which one wins the single slot.
    expect(firstRow.status).toBe("in_progress");
    expect(secondRow.status).toBe("claimed");
    expect(secondRow.sessionId).toBeNull();

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });

  it("starts the next queued task while an earlier one's dispatch is still running", async () => {
    process.env.MULLION_TASK_MAX_CONCURRENT = "5";
    const app = await buildApp();
    const projectId = await createProject(
      app,
      fs.mkdtempSync(path.join(os.tmpdir(), "task-dispatch-test-slow-")),
    );
    const slow = insertReadyTask(app, projectId, 15, 0);
    const next = insertReadyTask(app, projectId, 16, 1);
    app.db.update(tasks).set({ status: "claimed" }).run();

    const started: number[] = [];
    let finish!: () => void;
    vi.spyOn(
      await import("../../src/services/task-claim.js"),
      "dispatchClaimedTask",
    ).mockImplementation(async (_app, taskId) => {
      started.push(taskId);
      if (taskId === slow.id) await new Promise<void>((resolve) => (finish = resolve));
      return { ok: false, reason: "not-queued" };
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const sweep = dispatchQueuedTasks(app);
      await vi.advanceTimersByTimeAsync(15_000);
      await sweep;
      expect(started).toEqual([slow.id, next.id]);
      // A later sweep leaves the one still running alone.
      await dispatchQueuedTasks(app);
      expect(started).toEqual([slow.id, next.id, next.id]);
      finish();
    } finally {
      vi.useRealTimers();
    }
    await app.close();
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });

  it("backs off a task whose dispatch failed instead of retrying it on every sweep", async () => {
    process.env.MULLION_TASK_MAX_CONCURRENT = "5";
    const app = await buildApp();
    // Not a git repo at all — resolveDefaultBaseRef/createWorktree fail
    // deterministically without needing to fake git itself, same trick as
    // task-claim.test.ts's own "releases the reservation back to claimed"
    // test.
    const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), "task-dispatch-test-not-a-repo-"));
    const projectId = await createProject(app, notARepo);
    const task = insertReadyTask(app, projectId, 20);
    const enqueued = await enqueueTask(app, task.id, { auto: false });
    expect(enqueued.ok).toBe(true);

    const dispatchSpy = vi.spyOn(
      await import("../../src/services/task-claim.js"),
      "dispatchClaimedTask",
    );

    await dispatchQueuedTasks(app);
    expect(getTask(app, task.id).status).toBe("claimed");
    expect(dispatchSpy).toHaveBeenCalledTimes(1);

    // A second sweep, well inside the 5-minute backoff window, must not
    // retry the same failing task — this is the fix for the real bug
    // caught during design: dispatchClaimedTask's own release() fires a
    // "in_progress -> claimed" transition that matches this module's own
    // opportunistic trigger, which would otherwise re-invoke the sweep and
    // retry the identical failure forever.
    await dispatchQueuedTasks(app);
    expect(dispatchSpy).toHaveBeenCalledTimes(1);

    dispatchSpy.mockRestore();
    fs.rmSync(notARepo, { recursive: true, force: true });
    await app.close();
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });

  // Issue #1954 — a claim refused for a placement requirement leaves the task
  // `failed`, with nothing pending to retry, so it must not be backed off: an
  // author who fixes the host and moves the task back to `ready` would
  // otherwise wait out a window (5 minutes, escalating) that protects against
  // nothing.
  it("does not back off a task whose claim was refused outright", async () => {
    process.env.MULLION_TASK_MAX_CONCURRENT = "5";
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-dispatch-test-refused-"));
    const projectId = await createProject(app, cwd);
    // Requires a Mac; no host is registered, so no host can qualify.
    const task = insertReadyTask(app, projectId, 21);
    app.db.update(tasks).set({ body: "Platform: darwin" }).where(eq(tasks.id, task.id)).run();
    const dispatchSpy = vi.spyOn(
      await import("../../src/services/task-claim.js"),
      "dispatchClaimedTask",
    );

    expect((await enqueueTask(app, task.id, { auto: false })).ok).toBe(true);
    await dispatchQueuedTasks(app);
    expect(getTask(app, task.id).status).toBe("failed");
    expect(getTask(app, task.id).failureReason).toContain("requires platform darwin");

    // The author fixes the host and moves the task back to ready; it is
    // claimed again at once, well inside the window a backoff would impose.
    app.db.update(tasks).set({ status: "ready" }).where(eq(tasks.id, task.id)).run();
    expect((await enqueueTask(app, task.id, { auto: false })).ok).toBe(true);
    const callsBefore = dispatchSpy.mock.calls.length;
    await dispatchQueuedTasks(app);

    expect(dispatchSpy.mock.calls.length).toBeGreaterThan(callsBefore);

    dispatchSpy.mockRestore();
    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });

  // Issue #2006 — a task held for a required host is looked at again on every
  // sweep (no backoff), and does not stop the tasks queued behind it.
  it("does not back off a held task, and still dispatches the tasks behind it", async () => {
    process.env.MULLION_TASK_MAX_CONCURRENT = "5";
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    // First in line, and held: a Mac is registered but parked.
    const heldRes = await seedHostResponse(app, {
      name: "parked-mac",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const macId = heldRes.json().id as string;
    app.hostHeartbeatTracker?.recordSuccess(macId);
    app.db
      .update(hosts)
      .set({ drained: true, platform: "darwin" })
      .where(eq(hosts.id, macId))
      .run();
    app.db
      .update(projects)
      .set({ hostCwds: JSON.stringify({ [macId]: "/Users/me/proj" }) })
      .where(eq(projects.id, projectId))
      .run();
    const held = insertReadyTask(app, projectId, 30, 0);
    app.db.update(tasks).set({ body: "Platform: darwin" }).where(eq(tasks.id, held.id)).run();
    const behind = insertReadyTask(app, projectId, 31, 1);
    expect((await enqueueTask(app, held.id, { auto: false })).ok).toBe(true);
    expect((await enqueueTask(app, behind.id, { auto: false })).ok).toBe(true);
    const dispatchSpy = vi.spyOn(
      await import("../../src/services/task-claim.js"),
      "dispatchClaimedTask",
    );

    await dispatchQueuedTasks(app);
    expect(getTask(app, held.id).status).toBe("claimed");
    expect(getTask(app, held.id).failureReason).toContain("not eligible right now");
    expect(getTask(app, held.id).dispatchHeld).toBe(true);
    // The task behind it was not blocked by the hold.
    expect(getTask(app, behind.id).sessionId).not.toBeNull();

    // No backoff: the very next sweep asks about the held task again.
    const heldCalls = () => dispatchSpy.mock.calls.filter(([, id]) => id === held.id).length;
    const before = heldCalls();
    await dispatchQueuedTasks(app);
    expect(heldCalls()).toBeGreaterThan(before);

    dispatchSpy.mockRestore();
    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });

  // Issue #2364 — a claimed task with an open GitHub blocker waits.
  describe("the review limit (#4239)", () => {
    async function setup(maxInReview: number, inReview: number) {
      process.env.MULLION_TASK_MAX_CONCURRENT = "5";
      const app = await buildApp();
      const cwd = createGitRepo();
      const projectId = await createProject(app, cwd);
      app.db.update(projects).set({ defaultReviewAgent: "claude" }).run();
      applySettingsPatch(app, { taskMaster: { maxInReview } });
      const reviewing = Array.from({ length: inReview }, (_, i) => {
        const [row] = app.db
          .insert(tasks)
          .values({
            projectId,
            issueNumber: 500 + i,
            title: "r",
            status: "reviewing",
            worktreePath: "/tmp/review-wt",
            prNumber: 1,
          })
          .returning()
          .all();
        return row;
      });
      const queue = (issueNumber: number, boardOrder = 0) => {
        const [row] = app.db
          .insert(tasks)
          .values({
            projectId,
            issueNumber,
            title: "t",
            status: "claimed",
            boardOrder,
            queuedAt: new Date(),
          })
          .returning()
          .all();
        return row;
      };
      const done = async () => {
        // The setting is in the database, which the later tests share.
        applySettingsPatch(app, { taskMaster: { maxInReview: 0 } });
        await app.close();
        fs.rmSync(cwd, { recursive: true, force: true });
        delete process.env.MULLION_TASK_MAX_CONCURRENT;
      };
      return { app, projectId, cwd, reviewing, queue, done };
    }

    it("holds a fresh task at the limit and starts it when a review finishes", async () => {
      const { app, projectId, reviewing, queue, done } = await setup(1, 1);
      const task = queue(1);

      await dispatchQueuedTasks(app);
      expect(getTask(app, task.id)).toMatchObject({
        status: "claimed",
        failureReason: "Waiting for reviews to finish (1 of 1)",
        dispatchHeld: true,
        dispatchFailingSince: null,
      });

      app.db.update(tasks).set({ status: "done" }).where(eq(tasks.id, reviewing[0].id)).run();
      recordTaskTransition(app, {
        taskId: reviewing[0].id,
        projectId,
        from: "reviewing",
        to: "done",
        via: "test",
      });
      await waitFor(() => getTask(app, task.id).sessionId !== null);
      expect(getTask(app, task.id).failureReason).toBeNull();
      await done();
    });

    it("starts the held task when a review moves to waiting for a human", async () => {
      const { app, reviewing, queue, done } = await setup(1, 1);
      const task = queue(1);
      await dispatchQueuedTasks(app);
      expect(getTask(app, task.id).status).toBe("claimed");

      app.db
        .update(tasks)
        .set({ needsHumanReason: "cap" })
        .where(eq(tasks.id, reviewing[0].id))
        .run();
      await dispatchReviewCapHeld(app);
      expect(getTask(app, task.id).status).toBe("in_progress");
      await done();
    });

    it("starts a queued retry behind a held task", async () => {
      const { app, projectId, cwd, queue, done } = await setup(1, 1);
      const held = queue(1, 0);
      const retry = insertReadyTask(app, projectId, 2, 1);
      // A real preserved branch, so the retry can resume it and start.
      const branchName = `mullion/task-${retry.id}-retry`;
      git(cwd, ["branch", branchName]);
      app.db
        .update(tasks)
        .set({ status: "claimed", resumeQueued: true, branchName })
        .where(eq(tasks.id, retry.id))
        .run();

      await dispatchQueuedTasks(app);
      expect(getTask(app, retry.id).status).toBe("in_progress");
      expect(getTask(app, retry.id).sessionId).not.toBeNull();
      expect(getTask(app, held.id)).toMatchObject({
        status: "claimed",
        failureReason: "Waiting for reviews to finish (1 of 1)",
      });
      await done();
    });

    it("does not hold a fix round", async () => {
      const { app, projectId, cwd, reviewing, queue, done } = await setup(1, 2);
      const fresh = queue(1);
      const [project] = app.db.select().from(projects).where(eq(projects.id, projectId)).all();
      const spawned = await app.inject({
        method: "POST",
        url: "/api/sessions",
        payload: { projectId, command: "claude" },
      });
      app.db
        .update(tasks)
        .set({ worktreePath: cwd, agentCommand: "claude", sessionId: spawned.json().id })
        .where(eq(tasks.id, reviewing[0].id))
        .run();

      // The other review keeps the count at the limit throughout.
      const returned = await autoReturnTask(app, getTask(app, reviewing[0].id), project, {
        reason: "review",
        seedPrompt: async () => "fix it",
      });
      await dispatchQueuedTasks(app);

      expect(returned.ok).toBe(true);
      expect(getTask(app, reviewing[0].id)).toMatchObject({
        status: "in_progress",
        failureReason: null,
      });
      expect(getTask(app, fresh.id)).toMatchObject({
        status: "claimed",
        failureReason: "Waiting for reviews to finish (1 of 1)",
      });
      await done();
    });

    it("holds both of two concurrent reservations at the limit", async () => {
      const { app, queue, done } = await setup(1, 1);
      const a = queue(1);
      const b = queue(2, 1);
      const outcomes = await Promise.all([
        dispatchClaimedTask(app, a.id),
        dispatchClaimedTask(app, b.id),
      ]);
      expect(outcomes.map((o) => (o.ok ? "ok" : o.reason))).toEqual(["review-cap", "review-cap"]);
      await done();
    });

    it("starts only one of two concurrent reservations at one below the limit", async () => {
      const { app, queue, done } = await setup(8, 7);
      const a = queue(1);
      const b = queue(2, 1);
      const outcomes = await Promise.all([
        dispatchClaimedTask(app, a.id),
        dispatchClaimedTask(app, b.id),
      ]);
      expect(outcomes.map((o) => (o.ok ? "ok" : o.reason)).sort()).toEqual(["ok", "review-cap"]);
      const held = [a, b].map((t) => getTask(app, t.id)).find((t) => t.status === "claimed");
      expect(held?.failureReason).toBe("Waiting for reviews to finish (8 of 8)");
      await done();
    });

    it("does not count a running fix round", async () => {
      const { app, reviewing, queue, done } = await setup(2, 2);
      app.db
        .update(tasks)
        .set({ status: "in_progress", autoReturnRounds: 1 })
        .where(eq(tasks.id, reviewing[0].id))
        .run();
      const task = queue(1);
      await dispatchQueuedTasks(app);
      expect(getTask(app, task.id).status).toBe("in_progress");
      await done();
    });

    it("starts as before with no limit", async () => {
      const { app, queue, done } = await setup(0, 3);
      const task = queue(1);
      await dispatchQueuedTasks(app);
      expect(getTask(app, task.id).status).toBe("in_progress");
      await done();
    });

    it("lets auto-claim take nothing while the limit is reached", async () => {
      process.env.MULLION_TASK_MASTER_ENABLED = "true";
      const { app, projectId, done } = await setup(1, 1);
      const ready = insertReadyTask(app, projectId, 1);
      // A park's resume finishes existing work, so it is still taken.
      const parked = insertReadyTask(app, projectId, 2, 1);
      app.db.update(tasks).set({ dependencyCount: 0 }).where(eq(tasks.status, "ready")).run();
      app.db
        .update(tasks)
        .set({
          resumeQueued: true,
          branchName: "mullion/parked",
          failureReason: RATE_LIMIT_PARK_REASON,
          rateLimitUntil: new Date(Date.now() - 1000),
        })
        .where(eq(tasks.id, parked.id))
        .run();

      vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
      const stop = startTaskWatcher(app);
      try {
        await vi.advanceTimersByTimeAsync(app.config.MULLION_TASK_POLL_INTERVAL * 2000 + 10_000);
        vi.useRealTimers();
        await waitFor(() => getTask(app, parked.id).status !== "ready");
      } finally {
        vi.useRealTimers();
        stop();
      }
      expect(getTask(app, ready.id).status).toBe("ready");
      await done();
      delete process.env.MULLION_TASK_MASTER_ENABLED;
    });
  });

  describe("holding a claimed task until its blockers close (#2364)", () => {
    const blocker = JSON.stringify([
      { owner: "o", repo: "r", number: 2346, title: "dep", htmlUrl: null },
    ]);

    function blockTask(app: Awaited<ReturnType<typeof buildApp>>, id: number) {
      app.db
        .update(tasks)
        .set({ dependencyCount: 1, blockedBy: blocker, blockedByCheckedAt: new Date() })
        .where(eq(tasks.id, id))
        .run();
    }

    it("holds a blocked task without failing it, dispatches the one behind, then starts it once the blocker closes", async () => {
      process.env.MULLION_TASK_MAX_CONCURRENT = "1";
      const app = await buildApp();
      const cwd = createGitRepo();
      const projectId = await createProject(app, cwd);
      const blocked = insertReadyTask(app, projectId, 50, 0);
      const behind = insertReadyTask(app, projectId, 51, 1);
      expect((await enqueueTask(app, blocked.id, { auto: false })).ok).toBe(true);
      blockTask(app, blocked.id);
      expect((await enqueueTask(app, behind.id, { auto: false })).ok).toBe(true);

      await dispatchQueuedTasks(app);
      const held = getTask(app, blocked.id);
      expect(held.status).toBe("claimed");
      expect(held.sessionId).toBeNull();
      expect(held.failureReason).toBe("Waiting for #2346 to close");
      // The hold took no slot (maxConcurrent 1): the later task still ran.
      expect(getTask(app, behind.id).sessionId).not.toBeNull();

      // Blocker closes and the slot frees: the held task starts by itself.
      app.db
        .update(tasks)
        .set({ blockedBy: "[]", dependencyCount: 0 })
        .where(eq(tasks.id, blocked.id))
        .run();
      app.db.update(tasks).set({ status: "done" }).where(eq(tasks.id, behind.id)).run();
      await dispatchQueuedTasks(app);
      const started = getTask(app, blocked.id);
      expect(started.sessionId).not.toBeNull();
      expect(started.failureReason).toBeNull();

      fs.rmSync(cwd, { recursive: true, force: true });
      await app.close();
      delete process.env.MULLION_TASK_MAX_CONCURRENT;
    });

    it("dispatches anyway when the blockers can never be checked (no repository)", async () => {
      process.env.MULLION_TASK_MAX_CONCURRENT = "5";
      const app = await buildApp();
      const cwd = createGitRepo();
      const projectId = await createProject(app, cwd);
      const task = insertReadyTask(app, projectId, 52, 0);
      expect((await enqueueTask(app, task.id, { auto: false })).ok).toBe(true);
      // dependencyCount null + an issue number: "unresolved". The temp repo
      // has no GitHub remote, so the refresh cannot run.
      app.db.update(tasks).set({ dependencyCount: null }).where(eq(tasks.id, task.id)).run();

      await dispatchQueuedTasks(app);
      expect(getTask(app, task.id).sessionId).not.toBeNull();

      fs.rmSync(cwd, { recursive: true, force: true });
      await app.close();
      delete process.env.MULLION_TASK_MAX_CONCURRENT;
    });
  });

  // Issue #1997 — a dispatch that has been failing for 6 hours stops retrying
  // and fails the task with the last reason.
  describe("giving up on a task that cannot be dispatched (#1997)", () => {
    const HOURS = 60 * 60 * 1000;

    async function failingTask() {
      process.env.MULLION_TASK_MAX_CONCURRENT = "5";
      const app = await buildApp();
      const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), "task-dispatch-test-give-up-"));
      const projectId = await createProject(app, notARepo);
      const task = insertReadyTask(app, projectId, 40);
      expect((await enqueueTask(app, task.id, { auto: false })).ok).toBe(true);
      await dispatchQueuedTasks(app);
      expect(getTask(app, task.id).status).toBe("claimed");
      expect(getTask(app, task.id).dispatchFailingSince).toBeInstanceOf(Date);
      return { app, notARepo, task };
    }

    it("keeps retrying a task that has been failing for less than 6 hours", async () => {
      const { app, notARepo, task } = await failingTask();
      app.db
        .update(tasks)
        .set({ dispatchFailingSince: new Date(Date.now() - 5 * HOURS) })
        .where(eq(tasks.id, task.id))
        .run();
      resetDispatchBackoffForTests();

      await dispatchQueuedTasks(app);

      expect(getTask(app, task.id).status).toBe("claimed");

      fs.rmSync(notARepo, { recursive: true, force: true });
      await app.close();
      delete process.env.MULLION_TASK_MAX_CONCURRENT;
    });

    it("fails a task that has been failing for 6 hours, with the last reason, keeping the worktree it may have left", async () => {
      const { app, notARepo, task } = await failingTask();
      app.db
        .update(tasks)
        .set({ dispatchFailingSince: new Date(Date.now() - 7 * HOURS) })
        .where(eq(tasks.id, task.id))
        .run();
      resetDispatchBackoffForTests();

      await dispatchQueuedTasks(app);

      const row = getTask(app, task.id);
      expect(row.status).toBe("failed");
      expect(row.failureReason).toMatch(/^gave up after 6h of failed dispatch attempts — last: .+/);
      expect(row.dispatchFailingSince).toBeNull();
      // A failed ATTEMPT may have left a partial or unclean worktree on the
      // host: the branch and path stay, so it can still be found and resumed.
      expect(row.branchName).not.toBeNull();
      expect(row.worktreePath).not.toBeNull();

      fs.rmSync(notARepo, { recursive: true, force: true });
      await app.close();
      delete process.env.MULLION_TASK_MAX_CONCURRENT;
    });

    it("clears the branch and path when the task only ever waited for its host, so Retry has nothing to resume", async () => {
      process.env.MULLION_TASK_MAX_CONCURRENT = "5";
      const app = await buildApp();
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-dispatch-test-give-up-hold-"));
      const projectId = await createProject(app, cwd);
      const hostRes = await seedHostResponse(app, {
        name: "gone-mac",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      const macId = hostRes.json().id as string;
      app.hostHeartbeatTracker?.recordSuccess(macId);
      app.db
        .update(hosts)
        .set({ drained: true, platform: "darwin" })
        .where(eq(hosts.id, macId))
        .run();
      app.db
        .update(projects)
        .set({ hostCwds: JSON.stringify({ [macId]: "/Users/me/proj" }) })
        .where(eq(projects.id, projectId))
        .run();
      const task = insertReadyTask(app, projectId, 41);
      app.db.update(tasks).set({ body: "Platform: darwin" }).where(eq(tasks.id, task.id)).run();
      expect((await enqueueTask(app, task.id, { auto: false })).ok).toBe(true);
      await dispatchQueuedTasks(app);
      expect(getTask(app, task.id).status).toBe("claimed");

      app.db
        .update(tasks)
        .set({ dispatchFailingSince: new Date(Date.now() - 7 * HOURS) })
        .where(eq(tasks.id, task.id))
        .run();
      await dispatchQueuedTasks(app);

      const row = getTask(app, task.id);
      expect(row.status).toBe("failed");
      // A held task never failed an attempt: its own "it will start once one
      // is" must not be echoed back after the give-up.
      expect(row.failureReason).toMatch(/^gave up after 6h waiting for a host/);
      expect(row.failureReason).not.toContain("will start");
      expect(row.dispatchHeld).toBe(false);
      expect(row.branchName).toBeNull();
      expect(row.worktreePath).toBeNull();
      // ...so Retry has no branch to resume and resets it to ready instead.
      await expect(enqueueRetry(app, task.id)).resolves.toMatchObject({ ok: true });
      expect(getTask(app, task.id).status).toBe("ready");

      fs.rmSync(cwd, { recursive: true, force: true });
      await app.close();
      delete process.env.MULLION_TASK_MAX_CONCURRENT;
    });
  });

  // Issue #2006 — auto-claim paces itself by what is occupying worker slots; a
  // task held for a required host is waiting for a HOST, not a slot.
  it("does not count a task held for its host against auto-claim pacing", async () => {
    const { countOccupiedSlots } = await import("../../src/services/task-watcher.js");
    process.env.MULLION_TASK_MAX_CONCURRENT = "5";
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-dispatch-test-pacing-"));
    const projectId = await createProject(app, cwd);
    const base = { projectId, title: "t", boardOrder: 0 };
    const insert = (issueNumber: number, values: Partial<typeof tasks.$inferInsert>) =>
      app.db
        .insert(tasks)
        .values({ ...base, issueNumber, ...values })
        .run();
    const now = new Date();
    insert(1, { status: "in_progress" });
    // Queued, genuinely waiting for a slot.
    insert(2, { status: "claimed" });
    // Queued and failing - even with a host requirement, if the attempt FAILED
    // rather than being held - it is still waiting for a slot.
    insert(3, {
      status: "claimed",
      dispatchFailingSince: now,
      failureReason: "worktree failed",
      placementRequirement: JSON.stringify({ platform: "darwin" }),
    });
    // Held for its required host: does not count.
    insert(4, {
      status: "claimed",
      dispatchFailingSince: now,
      dispatchHeld: true,
      placementRequirement: JSON.stringify({ platform: "darwin" }),
    });
    insert(5, { status: "ready" });

    expect(countOccupiedSlots(app)).toBe(3);

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });

  it("clears backoff on a later successful dispatch, so a task isn't stuck backed off forever", async () => {
    process.env.MULLION_TASK_MAX_CONCURRENT = "5";
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = insertReadyTask(app, projectId, 21);
    const enqueued = await enqueueTask(app, task.id, { auto: false });
    expect(enqueued.ok).toBe(true);

    // First call to createSessionRecord fails, every later call succeeds —
    // chained rather than a single `...Once`, because enqueueTask's own
    // transition unconditionally schedules a deferred opportunistic
    // dispatch (task-dispatch.ts's own hook) alongside this test's explicit
    // calls below; either one could reach createSessionRecord first. Same
    // race, same fix, as task-claim.test.ts's own "not `...Once`" comments.
    const claimModule = await import("../../src/services/session-lifecycle.js");
    const spawnSpy = vi
      .spyOn(claimModule, "createSessionRecord")
      .mockResolvedValueOnce({ ok: false, reason: "spawn-failed" });

    await dispatchQueuedTasks(app);
    expect(getTask(app, task.id).status).toBe("claimed");

    // Bypasses the still-active backoff window deliberately — this test is
    // about backoff clearing on success, not about waiting out the window
    // (covered above) — so it dispatches directly rather than through
    // another dispatchQueuedTasks sweep.
    const outcome = await dispatchClaimedTask(app, task.id);
    expect(outcome.ok).toBe(true);
    expect(getTask(app, task.id).status).toBe("in_progress");
    spawnSpy.mockRestore();

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });

  it("coalesces overlapping dispatchQueuedTasks calls instead of dropping or double-dispatching", async () => {
    process.env.MULLION_TASK_MAX_CONCURRENT = "5";
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const first = insertReadyTask(app, projectId, 30, 0);
    const second = insertReadyTask(app, projectId, 31, 1);
    await enqueueTask(app, first.id, { auto: false });
    await enqueueTask(app, second.id, { auto: false });

    // Two overlapping calls, neither awaited before the other starts — the
    // second must not be silently dropped (the sweepInFlight/sweepPending
    // guard's whole job) nor cause either task to be dispatched twice.
    const [a, b] = [dispatchQueuedTasks(app), dispatchQueuedTasks(app)];
    await Promise.all([a, b]);

    const firstRow = getTask(app, first.id);
    const secondRow = getTask(app, second.id);
    expect(firstRow.status).toBe("in_progress");
    expect(secondRow.status).toBe("in_progress");
    expect(firstRow.sessionId).not.toBe(secondRow.sessionId);

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });

  it("a scheduled sweep for a closed app never fires against a later app's rows", async () => {
    process.env.MULLION_TASK_MAX_CONCURRENT = "5";
    const appA = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(appA, cwd);
    const task = insertReadyTask(appA, projectId, 40);

    // Schedules a sweep (via the opportunistic hook) and closes the app
    // immediately after, before that sweep has any chance to run — this is
    // exactly the onClose fix's own scenario (Hermes review, PR #770): a
    // pending setImmediate must be cancelled, not merely orphaned, so it
    // can never later act on a DIFFERENT app's connection.
    const enqueued = await enqueueTask(appA, task.id, { auto: false });
    expect(enqueued.ok).toBe(true);
    await appA.close();

    // Give the event loop several turns — if the cancelled immediate were
    // still pending, it would have fired by now.
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    const appB = await buildApp();
    // No assertion needed beyond "this doesn't throw" — a leaked immediate
    // calling dispatchQueuedTasks(appA) against a closed app's connection
    // would surface as an unhandled rejection/error here.
    await dispatchQueuedTasks(appB);
    await appB.close();

    fs.rmSync(cwd, { recursive: true, force: true });
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });

  // Issue #4148 — board order is queue order, through the real auto-claim
  // and dispatch sweeps. The drag is the PATCHes the board sends.
  it("dragging the second ready task above the first makes it dispatch first", async () => {
    process.env.MULLION_TASK_MAX_CONCURRENT = "1";
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const first = insertReadyTask(app, projectId, 70, 0);
    const second = insertReadyTask(app, projectId, 71, 1);
    // Known to have no blockers, or auto-claim waits for GitHub to say so.
    app.db.update(tasks).set({ dependencyCount: 0 }).run();
    for (const [id, boardOrder] of [
      [second.id, 0],
      [first.id, 1],
    ]) {
      await app.inject({ method: "PATCH", url: `/api/tasks/${id}`, payload: { boardOrder } });
    }

    // Only the timers the watcher schedules on: git I/O and setImmediate stay real.
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
    const stop = startTaskWatcher(app);
    try {
      // Past the start-up delay, which is twice the (default) poll interval.
      await vi.advanceTimersByTimeAsync(app.config.MULLION_TASK_POLL_INTERVAL * 2000 + 10_000);
      vi.useRealTimers();
      await waitFor(() => getTask(app, second.id).sessionId !== null);
    } finally {
      vi.useRealTimers();
      stop();
    }

    expect(getTask(app, second.id).status).toBe("in_progress");
    expect(getTask(app, first.id).status).toBe("ready");

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  it("a newly claimed task queues behind the ones already waiting, whatever its old position", async () => {
    process.env.MULLION_TASK_MAX_CONCURRENT = "1";
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const later = insertReadyTask(app, projectId, 72, 0);
    const [waiting] = app.db
      .insert(tasks)
      .values({ projectId, issueNumber: 73, title: "t", status: "claimed", boardOrder: 4 })
      .returning()
      .all();

    await enqueueTask(app, later.id, { auto: false });
    expect(getTask(app, later.id).boardOrder).toBe(5);
    await waitFor(() => getTask(app, waiting.id).sessionId !== null);
    expect(getTask(app, later.id).status).toBe("claimed");

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });
});
