import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { spawn as childProcessSpawn } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import { deriveTaskBranchName } from "../../src/services/git-worktree.js";
import { eq } from "drizzle-orm";
import { fakeSessionBackend, git, createGitRepo } from "../helpers/task-claim.js";

// Same fakes as test/routes/tasks.test.ts — claimTask spawns a real
// session via createSessionRecord, faked so this file exercises the
// service directly without a real systemd --user session in CI. `git`
// subprocesses are left real (worktree creation/failure needs real git).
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
      const ee = new EventEmitter() as EventEmitter & { stdout?: EventEmitter };
      setImmediate(() => {
        ee.emit("exit", 0);
        // Issue #1140 — terminate()'s stopScope() now issues a list-units
        // ownership-check spawn FIRST, which (like isMasterAliveBatch)
        // deliberately waits on 'close', not 'exit' — the stdout-delivery
        // race their own doc comments describe. This mock previously only
        // ever fired 'exit', so that listing call hung forever (20s
        // testTimeout) the moment any test here reached terminate(). See
        // test/helpers/mock-spawn.ts's identical fix for the full
        // reasoning.
        ee.stdout = new EventEmitter();
        setImmediate(() => ee.emit("close", 0));
      });
      return ee;
    }),
  };
});

// Made-up worktree paths: the worktree check (#4379) has its own suites.
vi.mock("../../src/services/host-git.js", async (io) =>
  (await import("../helpers/unchecked-worktree.js")).uncheckedWorktrees(io),
);
const mockSyncTaskTransition = vi.fn().mockResolvedValue(undefined);
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: mockSyncTaskTransition,
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { retryTask } = await import("../helpers/retry-task.js");
const { enqueueRetry } = await import("../../src/services/task-retry.js");
const { tasks, projects } = await import("../../src/db/schema.js");
const sessionsModule = await import("../../src/services/session-lifecycle.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const { HostRequestError } = await import("../../src/services/remote-host-client.js");
const { createWorktree, removeWorktreeIfClean } =
  await import("../../src/services/git-worktree.js");

const tmpDb = path.join(os.tmpdir(), `task-claim-retry-test-${process.pid}.db`);

describe("retryTask (#483)", () => {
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

  afterEach(() => {
    vi.restoreAllMocks();
    mockSyncTaskTransition.mockClear();
  });

  async function createProject(app: Awaited<ReturnType<typeof buildApp>>, cwd: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "retry-svc-p", cwd },
    });
    return res.json().id as number;
  }

  function getTask(app: Awaited<ReturnType<typeof buildApp>>, taskId: number) {
    const [row] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
    return row;
  }

  /** Reconstructs the real →failed lifecycle shape: a worker claimed the
   * task, committed real work on `mullion/task-<id>`, then failed —
   * `removeWorktreeIfClean` (session-reconciler.ts/task-reconciler.ts's own
   * cleanup) already removed the worktree DIRECTORY while deliberately
   * leaving the branch (and its commit) intact. Neither failure path nulls
   * worktreePath/branchName on the row (see retryTask's own doc comment),
   * so this inserts the failed row with both still populated. */
  async function insertFailedTaskWithPreservedBranch(
    app: Awaited<ReturnType<typeof buildApp>>,
    projectId: number,
    cwd: string,
    issueNumber: number,
  ) {
    // Inserted first (as a throwaway "ready" row) purely to get a real task
    // id — branchName must match `mullion/task-<id>` exactly, the same
    // closed namespace resumeTaskWorktree/clearOrphanedTaskWorktree
    // enforce, so it can't be derived until the id exists.
    const [placeholder] = app.db
      .insert(tasks)
      .values({ projectId, issueNumber, title: "t", status: "ready" })
      .returning()
      .all();
    const branchName = deriveTaskBranchName(placeholder);

    const created = await createWorktree({ cwd, baseRef: "main", seed: branchName, branchName });
    if (!created?.path) throw new Error("test setup: failed to create worktree");
    fs.writeFileSync(path.join(created.path, "work.txt"), "real committed work");
    git(created.path, ["add", "-A"]);
    git(created.path, ["commit", "-m", "agent did real work", "--no-verify"]);
    const removed = await removeWorktreeIfClean(created.path, cwd);
    if (!removed.removed) throw new Error("test setup: failed to remove worktree");

    const [row] = app.db
      .update(tasks)
      .set({
        status: "failed",
        failureReason: "budget exceeded after 120 minutes",
        completedAt: new Date(),
        worktreePath: created.path,
        branchName,
        sessionId: null,
        // The SHA a real claim would have pinned when this task's worktree
        // was originally created (#491) — asserted unchanged after retry.
        baseSha: "cafef00d",
      })
      .where(eq(tasks.id, placeholder.id))
      .returning()
      .all();
    return row;
  }

  it("404s cleanly for an unknown task id", async () => {
    const app = await buildApp();
    const outcome = await retryTask(app, 999999);
    expect(outcome).toEqual({ ok: false, reason: "not-found" });
    await app.close();
  });

  it("refuses (409-shaped) a task that isn't failed", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const [task] = app.db
      .insert(tasks)
      .values({ projectId, title: "t", status: "ready" })
      .returning()
      .all();

    const outcome = await retryTask(app, task.id);

    expect(outcome).toMatchObject({ ok: false, reason: "not-failed" });

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("resets a branchless failed task to ready instead of refusing (nothing to resume)", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const [task] = app.db
      .insert(tasks)
      .values({ projectId, title: "t", status: "failed", branchName: null })
      .returning()
      .all();

    const outcome = await enqueueRetry(app, task.id);

    expect(outcome).toMatchObject({ ok: true });
    expect(getTask(app, task.id)).toMatchObject({ status: "ready", resumeQueued: false });

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("#484 — resumes a remote-hosted task's worktree through the SessionBackend proxy, no longer hard-refusing it", async () => {
    const app = await buildApp();
    const [project] = app.db
      .insert(projects)
      .values({ name: "remote-retry-p", cwd: "/remote/project", hostId: "remote-host-1" })
      .returning()
      .all();
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId: project.id,
        title: "t",
        status: "failed",
        branchName: "mullion/task-9",
        worktreePath: "/remote/project/.mullion-worktrees/mullion-task-9",
      })
      .returning()
      .all();

    const fakeBackend = fakeSessionBackend({
      spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
      liveStatus: vi.fn().mockResolvedValue({}),
      liveness: vi.fn().mockResolvedValue({}),
      compareWorktreePaths: vi.fn().mockResolvedValue([]),
      terminate: vi.fn().mockResolvedValue(undefined),
      getScrollback: vi.fn().mockResolvedValue(Buffer.alloc(0)),
      getRenderedScrollback: vi.fn().mockResolvedValue(""),
      getTranscript: vi.fn().mockResolvedValue({ ok: false, status: 404, error: "not running" }),
      uploadImage: vi.fn().mockResolvedValue({ path: "/remote/upload" }),
      resolveReviewGate: vi.fn().mockResolvedValue(false),
      acknowledgeAttention: vi.fn().mockResolvedValue(true),
      prompt: vi.fn().mockResolvedValue({ ok: true, outputOffset: 0 }),
      waitOutput: vi.fn().mockResolvedValue({ notRunning: true }),
      createWorktree: vi.fn().mockResolvedValue(null),
      checkoutBranchWorktree: vi.fn().mockResolvedValue(null),
      resumeTaskWorktree: vi.fn().mockResolvedValue({
        path: "/remote/project/.mullion-worktrees/mullion-task-9",
        branch: "mullion/task-9",
      }),
      listTaskWorktreeDirs: vi.fn().mockResolvedValue([]),
      stashSeed: vi.fn().mockResolvedValue(undefined),
      resolvePendingPromote: vi.fn().mockResolvedValue(false),
      removeWorktreeIfClean: vi.fn().mockResolvedValue({ removed: false, reason: "not-a-repo" }),
      pruneWorktrees: vi.fn().mockResolvedValue({ removed: [], skipped: [] }),
      clearOrphanedTaskWorktree: vi.fn().mockResolvedValue({ cleared: true }),
    });
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(fakeBackend);

    const outcome = await retryTask(app, task.id);

    expect(outcome.ok).toBe(true);
    expect(fakeBackend.resumeTaskWorktree).toHaveBeenCalledWith(
      "/remote/project",
      "mullion/task-9",
    );
    expect(fakeBackend.spawn).toHaveBeenCalled();
    const row = getTask(app, task.id);
    // Task-claim queueing (rate-limit-storm fix) — retryTask's own
    // successful commit now lands directly on "in_progress", not "claimed"
    // (a successfully retried task already has a real, running session by
    // this point; leaving it at "claimed" would make it invisible to
    // MULLION_TASK_MAX_CONCURRENT, which only counts "in_progress").
    expect(row.status).toBe("in_progress");

    await app.close();
  });

  it("#484 — surfaces remote-not-supported (not a generic failure) when the host's agent build predates the resume proxy route", async () => {
    const app = await buildApp();
    const [project] = app.db
      .insert(projects)
      .values({ name: "remote-retry-skew-p", cwd: "/remote/project", hostId: "remote-host-1" })
      .returning()
      .all();
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId: project.id,
        title: "t",
        status: "failed",
        branchName: "mullion/task-10",
        worktreePath: "/remote/project/.mullion-worktrees/mullion-task-10",
      })
      .returning()
      .all();

    const fakeBackend = fakeSessionBackend({
      spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
      liveStatus: vi.fn().mockResolvedValue({}),
      liveness: vi.fn().mockResolvedValue({}),
      compareWorktreePaths: vi.fn().mockResolvedValue([]),
      terminate: vi.fn().mockResolvedValue(undefined),
      getScrollback: vi.fn().mockResolvedValue(Buffer.alloc(0)),
      getRenderedScrollback: vi.fn().mockResolvedValue(""),
      getTranscript: vi.fn().mockResolvedValue({ ok: false, status: 404, error: "not running" }),
      uploadImage: vi.fn().mockResolvedValue({ path: "/remote/upload" }),
      resolveReviewGate: vi.fn().mockResolvedValue(false),
      acknowledgeAttention: vi.fn().mockResolvedValue(true),
      prompt: vi.fn().mockResolvedValue({ ok: true, outputOffset: 0 }),
      waitOutput: vi.fn().mockResolvedValue({ notRunning: true }),
      createWorktree: vi.fn().mockResolvedValue(null),
      checkoutBranchWorktree: vi.fn().mockResolvedValue(null),
      // Simulates an agent build old enough that
      // /internal/git-worktree/resume 404s.
      resumeTaskWorktree: vi.fn().mockRejectedValue(new HostRequestError("remote-host-1", 404, "")),
      listTaskWorktreeDirs: vi.fn().mockResolvedValue([]),
      stashSeed: vi.fn().mockResolvedValue(undefined),
      resolvePendingPromote: vi.fn().mockResolvedValue(false),
      removeWorktreeIfClean: vi.fn().mockResolvedValue({ removed: false, reason: "not-a-repo" }),
      pruneWorktrees: vi.fn().mockResolvedValue({ removed: [], skipped: [] }),
      clearOrphanedTaskWorktree: vi.fn().mockResolvedValue({ cleared: true }),
    });
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(fakeBackend);

    const outcome = await retryTask(app, task.id);

    expect(outcome).toMatchObject({ ok: false, reason: "remote-not-supported" });
    const row = getTask(app, task.id);
    expect(row.status).toBe("failed");

    await app.close();
  });

  it("resumes on the preserved branch, keeping its prior commit, and clears failureReason/completedAt/prUrl/prNumber/sessionId/archivedAt", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = await insertFailedTaskWithPreservedBranch(app, projectId, cwd, 70);
    app.db
      .update(tasks)
      .set({
        prUrl: "https://github.com/o/r/pull/1",
        prNumber: 1,
        // A clock left by an earlier queue spell (a task failed by another route).
        dispatchFailingSince: new Date(),
        // Review fix (#1015) — a failed task can be archived (hidden from
        // the board) without losing Retry; resuming it must un-hide it too,
        // or it vanishes from the board the instant it starts running again.
        archivedAt: new Date(),
      })
      .where(eq(tasks.id, task.id))
      .run();

    const outcome = await retryTask(app, task.id);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error("expected ok");
    // A real checkout of the SAME branch, not a fresh one from baseRef —
    // the prior commit is right there.
    expect(fs.readFileSync(path.join(outcome.session.cwd ?? "", "work.txt"), "utf8")).toBe(
      "real committed work",
    );

    const row = getTask(app, task.id);
    // See the earlier remote-hosted retry test's comment — a successful
    // retry lands on "in_progress" now, not "claimed".
    expect(row.status).toBe("in_progress");
    expect(row.failureReason).toBeNull();
    // Issue #1997 — a retry starts a fresh run of dispatch failures.
    expect(row.dispatchFailingSince).toBeNull();
    expect(row.completedAt).toBeNull();
    // #972 — prUrl and prNumber must clear together, never leaving an
    // inconsistent pair (a prNumber with no matching prUrl hid the PR link
    // in the frontend, gated on prUrl truthiness).
    expect(row.prUrl).toBeNull();
    expect(row.prNumber).toBeNull();
    expect(row.sessionId).not.toBeNull();
    expect(row.archivedAt).toBeNull();
    expect(row.branchName).toBe(task.branchName);
    // #491 — retry resumes the preserved branch from its original base, so
    // baseSha must survive unchanged, not be re-resolved or cleared.
    expect(row.baseSha).toBe("cafef00d");

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  // #9 — same naming/locking as a fresh dispatch (dispatchClaimedTask's own
  // test above) — a retry spawns a genuinely new session, so it needs the
  // same treatment, not just the original claim.
  it("records why the retry is on its worker's host (#1959)", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = await insertFailedTaskWithPreservedBranch(app, projectId, cwd, 73);

    const outcome = await retryTask(app, task.id);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error("expected ok");
    const { sessions } = await import("../../src/db/schema.js");
    const [row] = app.db.select().from(sessions).where(eq(sessions.id, outcome.session.id)).all();
    expect(row?.placementReason).toContain(`task #${task.id} retry joins its worker's host`);

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("names and locks the resumed session (#9)", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = await insertFailedTaskWithPreservedBranch(app, projectId, cwd, 72);

    const outcome = await retryTask(app, task.id);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error("expected ok");
    expect(outcome.session).toMatchObject({
      name: `Task #${task.id} · worker`,
      nameLocked: true,
    });

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  // #772 — nothing terminated the PRIOR attempt's worker session before this
  // fix; `insertFailedTaskWithPreservedBranch` sets `sessionId: null`
  // precisely because the real failure paths (budget/no-commits) already
  // null it via a bare terminate today, so this test attaches a real,
  // still-"active" session to the failed row to exercise retry's own new
  // kill call specifically.
  it("kills the previous session before resuming", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = await insertFailedTaskWithPreservedBranch(app, projectId, cwd, 72);
    const oldSession = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "bash" },
    });
    const oldSessionId = oldSession.json().id as number;
    app.db.update(tasks).set({ sessionId: oldSessionId }).where(eq(tasks.id, task.id)).run();

    const outcome = await retryTask(app, task.id);

    expect(outcome.ok).toBe(true);
    const { sessions } = await import("../../src/db/schema.js");
    const [oldRow] = app.db.select().from(sessions).where(eq(sessions.id, oldSessionId)).all();
    expect(oldRow.status).toBe("killed");
    const row = getTask(app, task.id);
    expect(row.sessionId).not.toBe(oldSessionId);

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("does not let a session-kill failure block the retry itself", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = await insertFailedTaskWithPreservedBranch(app, projectId, cwd, 73);
    const oldSession = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "bash" },
    });
    app.db
      .update(tasks)
      .set({ sessionId: oldSession.json().id })
      .where(eq(tasks.id, task.id))
      .run();
    const sessionLifecycleModule = await import("../../src/services/session-lifecycle.js");
    const killSpy = vi
      .spyOn(sessionLifecycleModule, "killSession")
      .mockRejectedValueOnce(new Error("boom"));

    const outcome = await retryTask(app, task.id);

    expect(outcome.ok).toBe(true);
    expect(killSpy).toHaveBeenCalled();

    killSpy.mockRestore();
    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("releases back to failed (not ready) when the branch can no longer be resumed", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = await insertFailedTaskWithPreservedBranch(app, projectId, cwd, 71);
    // Delete the branch out of band — simulates it no longer existing by
    // the time retry runs.
    git(cwd, ["branch", "-D", task.branchName!]);

    const outcome = await retryTask(app, task.id);

    expect(outcome).toMatchObject({ ok: false, reason: "worktree-failed" });

    const row = getTask(app, task.id);
    expect(row.status).toBe("failed");
    expect(row.sessionId).toBeNull();

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  // #483 Hermes review — a resume that succeeds but is followed by a spawn
  // failure used to leave the just-checked-out worktree in place at the
  // deterministic path, occupying it permanently: the next retry's
  // resumeTaskWorktree/`git worktree add` would collide with it, undoing
  // the whole point of this feature.
  it("cleans up a just-resumed worktree when the spawn afterward fails, so a follow-up retry doesn't collide", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = await insertFailedTaskWithPreservedBranch(app, projectId, cwd, 74);

    vi.spyOn(sessionsModule, "createSessionRecord").mockResolvedValueOnce({
      ok: false,
      reason: "spawn-failed",
    });

    const first = await retryTask(app, task.id);
    expect(first).toMatchObject({ ok: false, reason: "spawn-failed" });

    const releasedRow = getTask(app, task.id);
    expect(releasedRow.status).toBe("failed");
    // The worktree directory left behind by the failed spawn is gone —
    // removeWorktreeIfClean ran during release(), not left occupying the
    // deterministic path.
    expect(fs.existsSync(releasedRow.worktreePath ?? "")).toBe(false);

    // The real proof: a second retry attempt succeeds, resuming on the
    // SAME preserved branch — resumeTaskWorktree's `git worktree add`
    // doesn't collide with anything left over from the first attempt.
    const second = await retryTask(app, task.id);
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(fs.readFileSync(path.join(second.session.cwd ?? "", "work.txt"), "utf8")).toBe(
        "real committed work",
      );
    }

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("still retries with an unseedable agent, marking seedDelivered false — always human-initiated, no auto/manual split", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    // gemini, not opencode — opencode is seed-capable now (`--prompt`), see
    // hook-adapters/opencode.ts's initialPromptArgs.
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { defaultAgent: "gemini" },
    });
    const task = await insertFailedTaskWithPreservedBranch(app, projectId, cwd, 73);

    const outcome = await retryTask(app, task.id);

    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.seedDelivered).toBe(false);

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("holds a retry while its host is overloaded, and starts it afterwards (#4348)", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = await insertFailedTaskWithPreservedBranch(app, projectId, cwd, 75);
    const current = vi.spyOn(app.resourceManager, "current").mockReturnValue({
      coresForAll: 1,
      guaranteedCores: 1,
      borrowCores: 1,
      otherBusyCores: 0,
      sessions: {},
      overloaded: { reason: "starting a program takes 4 s", since: new Date().toISOString() },
    });

    const held = await retryTask(app, task.id);

    expect(held).toMatchObject({ ok: false, reason: "host-cap" });
    const row = getTask(app, task.id);
    expect(row).toMatchObject({
      status: "claimed",
      dispatchHeld: true,
      dispatchFailingSince: null,
    });
    expect(row.failureReason).toContain("is overloaded: starting a program takes 4 s");

    current.mockRestore();
    const { dispatchQueuedRetry } = await import("../../src/services/task-claim.js");
    expect((await dispatchQueuedRetry(app, task.id)).ok).toBe(true);

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("delivers the task prompt as the agent's initial-prompt argv on resume, not via stashSeed", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = await insertFailedTaskWithPreservedBranch(app, projectId, cwd, 74);
    const stashSeedSpy = vi.spyOn(app.pty, "stashSeed");

    const outcome = await retryTask(app, task.id);

    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.seedDelivered).toBe(true);
    expect(stashSeedSpy).not.toHaveBeenCalled();

    const call = vi
      .mocked(childProcessSpawn)
      .mock.calls.findLast(([command]) => command === "systemd-run");
    const args = call?.[1] as string[];
    const spawnedArg = args[args.length - 1];
    // Title-only task (no body), so the prompt ends with the bare title.
    expect(spawnedArg).toContain("\n\nt'");
    expect(spawnedArg).toContain("as a Mullion Task Master worker");
    // Retry-specific: the branch already carries the earlier attempt.
    expect(spawnedArg).toContain("This is a retry");
    // Unconditional now, same as the claim path above — a retried worker
    // that stops to ask fails the same "no commits" gate as any other.
    expect(spawnedArg).toContain("Nobody may be watching this session");

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });
});
