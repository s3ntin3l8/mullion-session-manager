import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { execFileSync, spawn as childProcessSpawn } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import { gitEnv } from "../../src/services/git-env.js";
import { deriveTaskBranchName } from "../../src/services/git-worktree.js";
import { eq } from "drizzle-orm";
import { seedHostResponse } from "../helpers/hosts.js";
import { fakeSessionBackend, git, createGitRepo } from "../helpers/task-claim.js";
import { breakGitStatus } from "../helpers/git-worktree-fixture.js";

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

const mockSyncTaskTransition = vi.fn().mockResolvedValue(undefined);
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: mockSyncTaskTransition,
}));

const { buildApp: buildRealApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { enqueueTask, dispatchClaimedTask } = await import("../../src/services/task-claim.js");
const { tasks, projects } = await import("../../src/db/schema.js");
const sessionsModule = await import("../../src/services/session-lifecycle.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const placementModule = await import("../../src/services/placement.js");
const hostGitModule = await import("../../src/services/host-git.js");

const tmpDb = path.join(os.tmpdir(), `task-claim-test-${process.pid}.db`);

// Issue #3789 — every app a test builds is closed by afterEach, not by the
// test's last line: a failed assertion would otherwise skip the close and
// leave its hooks.sock bound, failing every later buildApp() in the file.
const openApps = new Set<Awaited<ReturnType<typeof buildRealApp>>>();
async function buildApp() {
  const app = await buildRealApp();
  openApps.add(app);
  return app;
}

describe("claimTask", () => {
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

  afterEach(async () => {
    // The DB file is shared by the whole file, and a task a test leaves
    // `claimed` would be dispatched by the next test's opportunistic sweep
    // (#3789), so no task row outlives its test. Deleted once, before any
    // close: every app shares the one getDb() connection, and the first
    // close closes it.
    const closeErrors: unknown[] = [];
    try {
      [...openApps][0]?.db.delete(tasks).run();
    } catch (err) {
      closeErrors.push(err);
    }
    for (const app of openApps) {
      await app.close().catch((err: unknown) => closeErrors.push(err));
    }
    openApps.clear();
    vi.restoreAllMocks();
    mockSyncTaskTransition.mockClear();
    if (closeErrors.length > 0) throw new AggregateError(closeErrors, "app cleanup failed");
  });

  async function createProject(app: Awaited<ReturnType<typeof buildApp>>, cwd: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "claim-svc-p", cwd },
    });
    return res.json().id as number;
  }

  function insertReadyTask(
    app: Awaited<ReturnType<typeof buildApp>>,
    projectId: number,
    issueNumber: number,
    body: string | null = "some details",
  ) {
    const [row] = app.db
      .insert(tasks)
      .values({ projectId, issueNumber, title: "t", body, status: "ready" })
      .returning()
      .all();
    return row;
  }

  // Derives the on-disk worktree directory a real claim for `task` would
  // produce on `cwd`, mirroring task-claim.ts's own
  // `deriveWorktreePath(project.cwd, branchName)` path. Test fixtures that
  // need to set up a leftover or assert a path use this rather than the
  // literal `mullion-task-<id>` shape, which task-claim.ts no longer
  // produces.
  function deriveWorktreePathForTask(cwd: string, task: { id: number; title: string }): string {
    return path.join(cwd, ".mullion-worktrees", deriveTaskBranchName(task).replace(/\//g, "-"));
  }

  it("puts the configured MULLION_TASK_LABEL in the spawned worker's follow-up-issue instruction", async () => {
    const app = await buildApp();
    (app.config as { MULLION_TASK_LABEL: string }).MULLION_TASK_LABEL = "custom-task-label";
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = insertReadyTask(app, projectId, 62, "some details");

    const outcome = await claimAndDispatch(app, task.id, { auto: false });
    expect(outcome.ok).toBe(true);

    const call = vi
      .mocked(childProcessSpawn)
      .mock.calls.findLast(([command]) => command === "systemd-run");
    const args = call?.[1] as string[];
    expect(args[args.length - 1]).toContain("--label custom-task-label");

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // Task-claim queueing (rate-limit-storm fix) — the old single-phase
  // `claimTask` split into `enqueueTask` (reservation, agent resolution,
  // no-seed-channel refusal) and `dispatchClaimedTask` (worktree creation,
  // base-ref resolution, session spawn). Most of this describe block's
  // tests exercise the combined end-to-end behavior the old function had;
  // this helper reproduces that by running both steps and returning
  // dispatch's outcome (or enqueue's own failure, unchanged shape, if it
  // never got that far). Tests that need to inspect the INTERMEDIATE
  // "claimed but not yet dispatched" state call enqueueTask/
  // dispatchClaimedTask separately instead.
  async function claimAndDispatch(
    app: Awaited<ReturnType<typeof buildApp>>,
    taskId: number,
    opts: { auto: boolean; agent?: string | null; reviewAgent?: string | null },
  ) {
    const enqueued = await enqueueTask(app, taskId, opts);
    if (!enqueued.ok) return enqueued;
    return dispatchClaimedTask(app, taskId);
  }

  function getTask(app: Awaited<ReturnType<typeof buildApp>>, taskId: number) {
    const [row] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
    return row;
  }

  it("refuses an auto-claim of an archived ready task with its own `archived` reason, nothing reserved", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = insertReadyTask(app, projectId, 61);
    app.db.update(tasks).set({ archivedAt: new Date() }).where(eq(tasks.id, task.id)).run();

    expect(await enqueueTask(app, task.id, { auto: true })).toMatchObject({
      ok: false,
      reason: "archived",
    });
    expect(getTask(app, task.id)).toMatchObject({ status: "ready", worktreePath: null });

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("refuses an auto-claim outright when the resolved agent has no seed-delivery channel — no spawn, no reservation left behind", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    // pi has no hook adapter at all (KNOWN_AGENTS with no adapter entry
    // — currently pi), so it's genuinely seed-incapable — see
    // task-agent-resolve.test.ts's commandSupportsSeed coverage. opencode
    // used to be this test's example too, but it gained `initialPromptArgs`
    // (`--prompt`) and is seed-capable now — see hook-adapters/opencode.ts.
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { defaultAgent: "pi" },
    });
    const task = insertReadyTask(app, projectId, 60);

    const outcome = await claimAndDispatch(app, task.id, { auto: true });

    expect(outcome).toMatchObject({ ok: false, reason: "no-seed-channel" });
    if (!outcome.ok) expect(outcome.detail).toMatch(/\bpi\b/);

    // No reservation ever made — enqueueTask's no-seed-channel refusal
    // returns before its own transaction runs at all, unlike a dispatch
    // failure (which DOES reserve first, then releases back to "claimed" —
    // see the release() tests below). The task is exactly as claimable as
    // before the attempt.
    const row = getTask(app, task.id);
    expect(row.status).toBe("ready");
    expect(row.sessionId).toBeNull();

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("still claims manually (auto: false) with a no-seed-channel agent, marking seedDelivered false", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { defaultAgent: "pi" },
    });
    const task = insertReadyTask(app, projectId, 61);

    const outcome = await claimAndDispatch(app, task.id, { auto: false });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.seedDelivered).toBe(false);

    // pi has no adapter at all, so no initial-prompt argv form (see
    // hook-adapters/index.ts's getAdapterInitialPromptArgs) — the spawned
    // command must be untouched, not carrying the task's title/body
    // anywhere.
    const call = vi
      .mocked(childProcessSpawn)
      .mock.calls.findLast(([command]) => command === "systemd-run");
    const args = call?.[1] as string[];
    expect(args[args.length - 1]).toBe("pi");

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("delivers the task prompt as the agent's initial-prompt argv, not via stashSeed (SessionStart's additionalContext never starts a turn)", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = insertReadyTask(app, projectId, 62, "some details");
    const stashSeedSpy = vi.spyOn(app.pty, "stashSeed");

    const outcome = await claimAndDispatch(app, task.id, { auto: false });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.seedDelivered).toBe(true);
    // The default launcher agent (claude) is seed-capable — stashSeed must
    // NOT be called for the task prompt: it's delivered as argv instead, at
    // spawn time, so it actually starts a turn.
    expect(stashSeedSpy).not.toHaveBeenCalled();

    const call = vi
      .mocked(childProcessSpawn)
      .mock.calls.findLast(([command]) => command === "systemd-run");
    const args = call?.[1] as string[];
    const spawnedArg = args[args.length - 1];
    // The issue text still lands, and still last — but it now trails the
    // Task Master preamble (task-prompt.ts) rather than being the whole
    // prompt, so this asserts the tail rather than the full quoted string.
    expect(spawnedArg).toContain("t\n\nsome details'");
    expect(spawnedArg).toContain("as a Mullion Task Master worker");
    // The "nobody may be watching" bullet is unconditional now (task-prompt.ts) —
    // checkReviewingGate fails a task the same way regardless of how it was
    // claimed, so even a human-claimed worker gets it.
    expect(spawnedArg).toContain("Nobody may be watching this session");

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // Task-claim queueing (rate-limit-storm fix) — the old single sync
  // ("claimed", carrying the just-spawned session's fields) split into TWO:
  // enqueueTask syncs "claimed" with NO session fields (none exist yet —
  // that's the whole point of the queue), and dispatchClaimedTask syncs
  // "in_progress" with the just-committed session fields, mirroring what
  // the now-removed reconciler "claimed -> in_progress" branch used to sync
  // before dispatch existed (task-reconciler.ts's own history).
  it("syncs claimed with no session fields at enqueue, then in_progress with the just-committed session fields at dispatch", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = insertReadyTask(app, projectId, 62);

    const outcome = await claimAndDispatch(app, task.id, { auto: false });
    expect(outcome.ok).toBe(true);

    expect(mockSyncTaskTransition).toHaveBeenCalledTimes(2);
    const [, claimedTask, claimedProject, claimedEvent] = mockSyncTaskTransition.mock.calls[0];
    expect(claimedEvent).toBe("claimed");
    expect(claimedTask).toMatchObject({ id: task.id, issueNumber: 62, status: "claimed" });
    expect(claimedTask.sessionId).toBeNull();
    expect(claimedProject).toMatchObject({ id: projectId });

    const [, dispatchedTask, dispatchedProject, dispatchedEvent] =
      mockSyncTaskTransition.mock.calls[1];
    expect(dispatchedEvent).toBe("in_progress");
    expect(dispatchedTask).toMatchObject({
      id: task.id,
      issueNumber: 62,
      status: "in_progress",
      branchName: deriveTaskBranchName(task),
    });
    // sessionId/worktreePath came from the just-created session record, not
    // the pre-dispatch task snapshot (which had neither set) — verifies
    // task-claim.ts's hand-merged object actually carries the committed
    // values forward rather than the stale ones from before dispatch.
    expect(dispatchedTask.sessionId).not.toBeNull();
    expect(dispatchedTask.worktreePath).not.toBeNull();
    expect(dispatchedProject).toMatchObject({ id: projectId });

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("stamps baseSha with the resolved commit SHA the worktree actually branched from (#491)", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const expectedSha = execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"], { env: gitEnv() })
      .toString("utf8")
      .trim();
    const projectId = await createProject(app, cwd);
    const task = insertReadyTask(app, projectId, 69);

    const outcome = await claimAndDispatch(app, task.id, { auto: false });
    expect(outcome.ok).toBe(true);

    const row = getTask(app, task.id);
    expect(row.baseSha).toBe(expectedSha);

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // #9 — named and locked at spawn time so the worker session reads as
  // "task #N's worker" anywhere it's shown (sidebar, task-linked-session
  // toggle), instead of the bare launch command, and so a live OSC title
  // update from the agent's own process can't overwrite it.
  it("names and locks the worker session at dispatch time (#9)", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = insertReadyTask(app, projectId, 71);

    const outcome = await claimAndDispatch(app, task.id, { auto: false });
    expect(outcome.ok).toBe(true);

    const row = getTask(app, task.id);
    const { sessions } = await import("../../src/db/schema.js");
    const [session] = app.db.select().from(sessions).where(eq(sessions.id, row.sessionId!)).all();
    expect(session).toMatchObject({ name: `Task #${task.id} · worker`, nameLocked: true });

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // Issue #1722 / roadmap 8.8 — the session records the host it was
  // spawned on. That is what lets every session-scoped operation find it
  // again without deriving it from the project: today the two are the same
  // host, but a placement policy (#1724) will be able to put a task's
  // session somewhere else, and the row is what follows it there.
  it("records the host the worker session was spawned on its row (issue #1722)", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = insertReadyTask(app, projectId, 72);

    const outcome = await claimAndDispatch(app, task.id, { auto: false });
    expect(outcome.ok).toBe(true);

    const row = getTask(app, task.id);
    const { sessions } = await import("../../src/db/schema.js");
    const [session] = app.db.select().from(sessions).where(eq(sessions.id, row.sessionId!)).all();
    // The project's host — where the worker's worktree and its git
    // operations live, and where the spawn was routed.
    expect(session?.hostId).toBe("local");

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // Task Master — the opencode adapter denies the superpowers skills that
  // gate on a human in the loop (brainstorming / writing-plans /
  // finishing-a-development-branch) when it sees a positive `taskId` on
  // the session's HookAdapterContext. The signal originates here:
  // dispatchClaimedTask passes `taskId: task.id` to createSessionRecord,
  // which threads it all the way through to the adapter. Verified failing
  // in branchdam-mobile tasks #66 / #67.
  it("passes the task's id to createSessionRecord as taskId, so the opencode adapter can deny brainstorming et al. for an unattended worker", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = insertReadyTask(app, projectId, 167);

    // Capture every call's taskId arg, but pass through to the real
    // implementation so the rest of the dispatch flow (DB row insert,
    // worktree creation, transition logging) still runs. `taskId` itself
    // is spawn-time only and not persisted, so a pass-through mock is the
    // only way to assert on it — the persisted row's name is asserted
    // separately by the test above.
    const originalCreate = sessionsModule.createSessionRecord;
    const taskIdsSeen: Array<number | undefined> = [];
    const createSpy = vi.spyOn(sessionsModule, "createSessionRecord").mockImplementation((async (
      app,
      params,
    ) => {
      taskIdsSeen.push(params.taskId);
      return originalCreate(app, params);
    }) as typeof sessionsModule.createSessionRecord);

    const outcome = await claimAndDispatch(app, task.id, { auto: false });
    expect(outcome.ok).toBe(true);

    // At least one call must have carried our taskId, and every call must
    // have carried the same value (no undefined / 0 / cross-task leakage
    // from the rate-limit-storm task-dispatch opportunistic hook).
    expect(taskIdsSeen.length).toBeGreaterThan(0);
    for (const seen of taskIdsSeen) {
      expect(seen).toBe(task.id);
    }

    createSpy.mockRestore();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  // Hermes review, PR #966 — same version-skew safety net for `taskId`
  // that the existing test above (PR #538) covers for `initialPrompt`.
  // An old remote agent build (one that pre-dates this field) strips
  // taskId from the request body before the handler runs
  // (spawnSessionSchema's `additionalProperties: false` + Fastify's
  // removeAdditional), so the resulting SpawnResult never includes the
  // `taskIdApplied` echo — session-lifecycle.ts's own version-skew
  // loop must warn, since the opencode brainstorming / writing-plans /
  // finishing-a-development-branch denials are silently not in effect
  // on that agent (branchdam-mobile #66 / #67 will recur there).
  it("Hermes review, PR #966 — warns when a remote host pre-dates the taskId field, since the opencode skill denials are silently not in effect on that agent", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const [project] = app.db
      .insert(projects)
      .values({ name: "taskid-skew-p", cwd, hostId: "remote-host-taskid" })
      .returning()
      .all();
    const task = insertReadyTask(app, project.id, 168);

    const fakeBackend = fakeSessionBackend({
      // Simulates an agent build too old to have `taskIdApplied` in its
      // POST /internal/sessions response — the field was added in PR
      // #966, so a build predating that PR simply never echoes it. The
      // local-side taskId key is the only signal session-lifecycle.ts has
      // that the request was honored, and it's missing here, so the
      // version-skew warning should fire.
      spawn: vi.fn().mockResolvedValue({
        ok: true,
        initialPromptApplied: true,
        injectAgentGuide: true,
        injectProjectBriefing: true,
        // No taskIdApplied — the agent is too old to know the field.
      }),
      liveStatus: vi.fn().mockResolvedValue({}),
      liveness: vi.fn().mockResolvedValue({}),
      compareWorktreePaths: vi.fn().mockResolvedValue([]),
      terminate: vi.fn().mockResolvedValue(undefined),
      getScrollback: vi.fn().mockResolvedValue(Buffer.alloc(0)),
      getRenderedScrollback: vi.fn().mockResolvedValue(""),
      getTranscript: vi.fn().mockResolvedValue({ ok: false, status: 404, error: "not running" }),
      uploadImage: vi.fn().mockResolvedValue({ path: "/tmp/upload" }),
      resolveReviewGate: vi.fn().mockResolvedValue(false),
      acknowledgeAttention: vi.fn().mockResolvedValue(true),
      prompt: vi.fn().mockResolvedValue({ ok: true, outputOffset: 0 }),
      waitOutput: vi.fn().mockResolvedValue({ notRunning: true }),
      createWorktree: vi.fn().mockResolvedValue({
        created: true,
        path: deriveWorktreePathForTask(cwd, task),
        branch: "x",
      }),
      checkoutBranchWorktree: vi.fn().mockResolvedValue(null),
      resumeTaskWorktree: vi.fn().mockResolvedValue(null),
      listTaskWorktreeDirs: vi.fn().mockResolvedValue([]),
      stashSeed: vi.fn().mockResolvedValue(undefined),
      resolvePendingPromote: vi.fn().mockResolvedValue(false),
      removeWorktreeIfClean: vi.fn().mockResolvedValue({ removed: false, reason: "not-a-repo" }),
      pruneWorktrees: vi.fn().mockResolvedValue({ removed: [], skipped: [] }),
      clearOrphanedTaskWorktree: vi.fn().mockResolvedValue({ cleared: true }),
    });
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(fakeBackend);
    // Not what this test is about — the base ref is resolved on the placement
    // host (#1959), and there is no real remote host to ask here.
    vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
      ok: true,
      value: { baseRef: "HEAD", sha: null },
    });
    const warnSpy = vi.spyOn(app.log, "warn");

    const outcome = await claimAndDispatch(app, task.id, { auto: false });
    expect(outcome.ok).toBe(true);

    // The version-skew warning should fire with the exact text from
    // session-lifecycle.ts's own loop, naming the field and the symptom
    // (so a grep for "predates the Task Master skill-denial fix" finds
    // every Task Master session silently running without denials on a
    // version-skewed remote host).
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: expect.anything(),
        hostId: "remote-host-taskid",
        requested: task.id,
      }),
      expect.stringContaining("predates the Task Master skill-denial fix"),
    );

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("releases the reservation back to claimed (not ready) when worktree creation fails, recording a failureReason", async () => {
    const app = await buildApp();
    // Not a git repo at all — resolveDefaultBaseRef/createWorktree fail
    // deterministically without needing to fake git itself.
    const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), "task-claim-test-not-a-repo-"));
    const projectId = await createProject(app, notARepo);
    const task = insertReadyTask(app, projectId, 62);

    const outcome = await claimAndDispatch(app, task.id, { auto: false });

    expect(outcome).toMatchObject({ ok: false, reason: "worktree-failed" });

    // Released to "claimed" (its queue position), not stranded and not
    // demoted all the way back to "ready" — task-claim.ts's
    // dispatchClaimedTask's own doc comment: an enqueue was a real,
    // unconditional commitment. Retryable (task-dispatch.ts's backoff), and
    // the concurrency slot isn't silently leaked forever.
    const row = getTask(app, task.id);
    expect(row.status).toBe("claimed");
    expect(row.sessionId).toBeNull();
    // git's own reason is kept (#1959), not collapsed to an opaque string.
    expect(row.failureReason).toMatch(
      /^worktree creation failed on host local: .*not a git repository/,
    );

    fs.rmSync(notARepo, { recursive: true, force: true });
  });

  it("nulls out a stale seedDelivered on release, so a released (still-claimed) task never carries a prior attempt's value forward", async () => {
    const app = await buildApp();
    const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), "task-claim-test-stale-seed-"));
    const projectId = await createProject(app, notARepo);
    const task = insertReadyTask(app, projectId, 75);
    // Simulates a hypothetical future path landing this row back in
    // "claimed" with a real prior dispatch's seedDelivered still on it —
    // no such path exists today (only dispatchClaimedTask's own commit
    // block ever writes it), but this is belt-and-suspenders against one
    // ever reusing this release() path, same posture as the existing
    // worktreePath/branchName/baseSha nulling just above.
    app.db.update(tasks).set({ seedDelivered: true }).where(eq(tasks.id, task.id)).run();

    const outcome = await claimAndDispatch(app, task.id, { auto: false });

    expect(outcome).toMatchObject({ ok: false, reason: "worktree-failed" });
    const row = getTask(app, task.id);
    expect(row.status).toBe("claimed");
    expect(row.seedDelivered).toBeNull();

    fs.rmSync(notARepo, { recursive: true, force: true });
  });

  it("404s cleanly for an unknown task id", async () => {
    const app = await buildApp();
    const outcome = await claimAndDispatch(app, 999999, { auto: false });
    expect(outcome).toEqual({ ok: false, reason: "not-found" });
  });

  // Issue #1724 — a placement that names a host the project has no path on
  // is refused rather than run in a directory that does not exist there.
  //
  // The refusal FAILS the task, so it is a real transition and it has to be
  // recorded like every other one: a bare status write reaches neither the
  // activity feed nor the issue sync, and the failure would be invisible in
  // both. This is the same `claimed -> failed` write retryTask's own
  // release() makes, and it records it the same way.
  it("records the transition when it refuses a claim the placement host cannot run", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = insertReadyTask(app, projectId, 64);

    // The policy only ever picks a host the project is mapped on, so the
    // refusal is reached by forcing the placement onto a host the project's
    // per-host map does not name.
    app.hostHeartbeatTracker?.recordSuccess("host-without-the-project");
    vi.spyOn(placementModule, "resolvePlacement").mockReturnValue({
      hostId: "host-without-the-project",
      reason: "forced for the test",
      considered: [],
      excluded: [],
      fellBack: false,
    });

    // A "claimed" row, the state dispatch expects — enqueueTask's own
    // transition is not what this test is about.
    app.db.update(tasks).set({ status: "claimed" }).where(eq(tasks.id, task.id)).run();
    const infoSpy = vi.spyOn(app.log, "info");

    const outcome = await dispatchClaimedTask(app, task.id);

    expect(outcome).toMatchObject({ ok: false, reason: "placement-refused" });
    const row = getTask(app, task.id);
    expect(row.status).toBe("failed");
    expect(row.failureReason).toContain("host-without-the-project");

    // The transition record — the activity feed and the board hang off it.
    expect(infoSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: task.id,
        from: "claimed",
        to: "failed",
        via: "placement-refusal",
      }),
      "task transition",
    );
    // And the issue sync — the task's GitHub issue has to learn it failed.
    expect(mockSyncTaskTransition).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: "failed" }),
      expect.anything(),
      "failed",
    );

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("releases the reservation when something throws mid-spawn (not just a documented {ok:false} failure)", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = insertReadyTask(app, projectId, 63);

    // Not `...Once` — task-claim queueing (rate-limit-storm fix) means
    // enqueueTask's own transition unconditionally schedules a deferred
    // background dispatch attempt (task-dispatch.ts's opportunistic hook)
    // alongside this test's own explicit dispatchClaimedTask call, and
    // whichever one reaches createSessionRecord FIRST would otherwise
    // consume a one-shot mock, leaving the other fall through to the real
    // implementation nondeterministically. Rejecting unconditionally makes
    // every call within this test's scope fail the same way, regardless of
    // which one wins that race.
    vi.spyOn(sessionsModule, "createSessionRecord").mockRejectedValue(
      new Error("boom: unexpected spawn error"),
    );

    const outcome = await claimAndDispatch(app, task.id, { auto: false });

    expect(outcome).toMatchObject({ ok: false, reason: "spawn-failed" });
    if (!outcome.ok) expect(outcome.detail).toContain("boom");

    // Released to "claimed", not stranded — same contract as the
    // documented {ok:false} failure paths above, now also covering a
    // thrown error.
    const row = getTask(app, task.id);
    expect(row.status).toBe("claimed");
    expect(row.sessionId).toBeNull();
    expect(row.failureReason).toContain("boom");

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("nulls out a stale baseSha on release, so a released task never carries a prior attempt's value forward (#491)", async () => {
    const app = await buildApp();
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = insertReadyTask(app, projectId, 70);
    // Simulate a leftover baseSha from an earlier claim/release cycle on
    // this same "ready" row (release() doesn't touch baseSha on a task
    // still in "ready" — this stamps it directly to exercise the release
    // path below, which must still clear it).
    app.db.update(tasks).set({ baseSha: "deadbeef" }).where(eq(tasks.id, task.id)).run();

    // Not `...Once` — task-claim queueing (rate-limit-storm fix) means
    // enqueueTask's own transition unconditionally schedules a deferred
    // background dispatch attempt (task-dispatch.ts's opportunistic hook)
    // alongside this test's own explicit dispatchClaimedTask call, and
    // whichever one reaches createSessionRecord FIRST would otherwise
    // consume a one-shot mock, leaving the other fall through to the real
    // implementation nondeterministically. Rejecting unconditionally makes
    // every call within this test's scope fail the same way, regardless of
    // which one wins that race.
    vi.spyOn(sessionsModule, "createSessionRecord").mockRejectedValue(
      new Error("boom: unexpected spawn error"),
    );

    const outcome = await claimAndDispatch(app, task.id, { auto: false });
    expect(outcome).toMatchObject({ ok: false, reason: "spawn-failed" });

    const row = getTask(app, task.id);
    expect(row.baseSha).toBeNull();

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  describe("orphan-clearing before create (6.8/#283)", () => {
    it("clears a clean leftover worktree at the deterministic path before creating, so a retry after a crashed attempt succeeds", async () => {
      const app = await buildApp();
      const cwd = createGitRepo();
      const projectId = await createProject(app, cwd);
      const task = insertReadyTask(app, projectId, 64);

      // Simulate a prior claim attempt that created the worktree but crashed
      // before stamping tasks.worktreePath — the exact gap this step exists
      // to close. The directory sits at the same deterministic path a fresh
      // claim for this task id will try to create. Both the seed (which
      // derives the directory) and the branchName use the new helper's
      // shape, since task-claim.ts now looks for the leftover at the path
      // deriveWorktreePath(cwd, deriveTaskBranchName(task)) produces.
      const branch = deriveTaskBranchName(task);
      const { createWorktree } = await import("../../src/services/git-worktree.js");
      const leftover = await createWorktree({
        cwd,
        baseRef: "main",
        seed: branch,
        branchName: branch,
      });
      expect(leftover).not.toBeNull();

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome.ok).toBe(true);
      if (outcome.ok) expect(outcome.session.cwd).toBe(leftover!.path);

      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("refuses the claim (releasing the reservation) when the leftover worktree at the deterministic path is dirty", async () => {
      const app = await buildApp();
      const cwd = createGitRepo();
      const projectId = await createProject(app, cwd);
      const task = insertReadyTask(app, projectId, 65);
      const branch = deriveTaskBranchName(task);

      const { createWorktree } = await import("../../src/services/git-worktree.js");
      const leftover = await createWorktree({
        cwd,
        baseRef: "main",
        seed: branch,
        branchName: branch,
      });
      expect(leftover).not.toBeNull();
      if (!leftover?.path) throw new Error("test setup: failed to create worktree");
      fs.writeFileSync(path.join(leftover.path, "dirty.txt"), "uncommitted from a stuck attempt");

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome).toMatchObject({ ok: false, reason: "worktree-failed" });
      if (!outcome.ok) expect(outcome.detail).toContain("dirty");

      // Released, retryable — same contract as every other pre-commit
      // failure path.
      const row = getTask(app, task.id);
      expect(row.status).toBe("claimed");
      expect(row.sessionId).toBeNull();
      // The dirty leftover is never destroyed — a human needs to resolve it.
      expect(fs.existsSync(leftover.path)).toBe(true);

      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("releases the claim and keeps the leftover worktree when its git status fails, then dispatches once it works", async () => {
      const app = await buildApp();
      const cwd = createGitRepo();
      const projectId = await createProject(app, cwd);
      const task = insertReadyTask(app, projectId, 70);
      const branch = deriveTaskBranchName(task);
      const { createWorktree } = await import("../../src/services/git-worktree.js");
      const leftover = await createWorktree({
        cwd,
        baseRef: "main",
        seed: branch,
        branchName: branch,
      });
      const worktreePath = leftover!.path!;
      const repair = breakGitStatus(worktreePath);

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome).toMatchObject({ ok: false, reason: "worktree-failed" });
      expect(getTask(app, task.id).status).toBe("claimed");
      expect(getTask(app, task.id).failureReason).toContain("git status");
      expect(fs.existsSync(path.join(worktreePath, ".git"))).toBe(true);

      repair();
      await expect(dispatchClaimedTask(app, task.id)).resolves.toMatchObject({ ok: true });

      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("clears a leftover branch with no directory and no commits, and dispatches (#4272)", async () => {
      const app = await buildApp();
      const cwd = createGitRepo();
      const projectId = await createProject(app, cwd);
      const task = insertReadyTask(app, projectId, 68);
      git(cwd, ["branch", deriveTaskBranchName(task), "main"]);

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome.ok).toBe(true);
      if (outcome.ok) expect(outcome.session.cwd).toBe(deriveWorktreePathForTask(cwd, task));

      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("never deletes a leftover branch that holds a commit", async () => {
      const app = await buildApp();
      const cwd = createGitRepo();
      const projectId = await createProject(app, cwd);
      const task = insertReadyTask(app, projectId, 69);
      const branch = deriveTaskBranchName(task);
      git(cwd, ["checkout", "-b", branch]);
      git(cwd, ["commit", "--allow-empty", "-m", "work", "--no-verify"]);
      git(cwd, ["checkout", "main"]);

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome).toMatchObject({ ok: false, reason: "worktree-failed" });
      if (!outcome.ok) expect(outcome.detail).toContain("stale branch");
      git(cwd, ["rev-parse", "--verify", `refs/heads/${branch}`]);

      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("stamps status/worktreePath/branchName into the row at dispatch's reservation time, before the worktree exists on disk (independent review, PR #476)", async () => {
      // Closes a race with plugins/task-watcher.ts's boot-time orphan sweep:
      // that sweep treats any on-disk task-worktree directory not
      // referenced by a non-terminal task's worktreePath as an orphan. If
      // the DB write lagged the on-disk creation (the old ordering), a
      // human claiming a task moments after a restart could race the
      // fire-and-forget sweep into deleting the worktree this very claim
      // just created. Verified here by inspecting the row from inside a
      // spy on createSessionRecord — i.e. BEFORE the worktree is actually
      // created — and confirming the DB already reflects the claim.
      //
      // Task-claim queueing (rate-limit-storm fix) — worktreePath/branchName
      // are still stamped at ENQUEUE (before this point), but status is now
      // "in_progress" here, not "claimed": dispatchClaimedTask's own
      // reservation transaction flips claimed -> in_progress BEFORE calling
      // createSessionRecord (mirroring the same "DB write precedes disk
      // write" ordering this test was written to pin, just one level
      // further down the pipeline now that claim/dispatch are split).
      const app = await buildApp();
      const cwd = createGitRepo();
      const projectId = await createProject(app, cwd);
      const task = insertReadyTask(app, projectId, 67);

      const realCreateSessionRecord = sessionsModule.createSessionRecord;
      let sawDuringSpawn: ReturnType<typeof getTask> | undefined;
      const spy = vi
        .spyOn(sessionsModule, "createSessionRecord")
        .mockImplementation(async (appArg, params) => {
          sawDuringSpawn = getTask(appArg, task.id);
          return realCreateSessionRecord(appArg, params);
        });

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome.ok).toBe(true);
      expect(sawDuringSpawn?.status).toBe("in_progress");
      expect(sawDuringSpawn?.worktreePath).toBe(deriveWorktreePathForTask(cwd, task));
      expect(sawDuringSpawn?.branchName).toBe(deriveTaskBranchName(task));

      spy.mockRestore();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    // Task-claim queueing (rate-limit-storm fix) — dispatchClaimedTask's
    // own release() deliberately LEAVES worktreePath/branchName as-is,
    // reversing the old claimTask's release() behavior this test used to
    // pin. They're the queue's own predicted path (stamped by enqueueTask,
    // still correct), needed by the NEXT dispatch attempt's own orphan-
    // clearing step — nulling them here would just make that next attempt
    // recompute the identical value.
    it("leaves worktreePath/branchName in place on release — they're the queue's own predicted path, not stale", async () => {
      const app = await buildApp();
      const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), "task-claim-test-release-clear-"));
      const projectId = await createProject(app, notARepo);
      const task = insertReadyTask(app, projectId, 68);

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome).toMatchObject({ ok: false, reason: "worktree-failed" });
      const row = getTask(app, task.id);
      expect(row.status).toBe("claimed");
      expect(row.worktreePath).toBe(deriveWorktreePathForTask(notARepo, task));
      expect(row.branchName).toBe(deriveTaskBranchName(task));

      fs.rmSync(notARepo, { recursive: true, force: true });
    });
  });

  it("no longer hard-rejects a remote-hosted project — claims proceed through the SessionBackend proxy (6.8/#283)", async () => {
    const app = await buildApp();
    const [project] = app.db
      .insert(projects)
      .values({ name: "remote-claim-p", cwd: "/remote/project", hostId: "remote-host-1" })
      .returning()
      .all();
    const task = insertReadyTask(app, project.id, 66);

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
      createWorktree: vi.fn().mockResolvedValue({
        created: true,
        path: "/remote/project/.mullion-worktrees/mullion-task-x",
        branch: "x",
      }),
      checkoutBranchWorktree: vi.fn().mockResolvedValue(null),
      resumeTaskWorktree: vi.fn().mockResolvedValue(null),
      listTaskWorktreeDirs: vi.fn().mockResolvedValue([]),
      stashSeed: vi.fn().mockResolvedValue(undefined),
      resolvePendingPromote: vi.fn().mockResolvedValue(false),
      removeWorktreeIfClean: vi.fn().mockResolvedValue({ removed: false, reason: "not-a-repo" }),
      pruneWorktrees: vi.fn().mockResolvedValue({ removed: [], skipped: [] }),
      clearOrphanedTaskWorktree: vi.fn().mockResolvedValue({ cleared: true }),
    });
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(fakeBackend);
    // #484 — claimTask's base-ref/SHA resolution goes through host-git.ts,
    // not SessionBackend; a real remote call would need a registered host
    // row, irrelevant to what this test actually exercises (the worktree/
    // spawn proxy path), so it's mocked directly the same way every other
    // dependency here is.
    vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
      ok: true,
      value: { baseRef: "HEAD", sha: null },
    });

    const outcome = await claimAndDispatch(app, task.id, { auto: false });

    expect(outcome.ok).toBe(true);
    // The orphan-clear step and worktree creation both ran through the
    // proxy — a remote-hosted claim reaches the same code path a local one
    // does, just against RemoteBackend instead of LocalBackend.
    expect(fakeBackend.clearOrphanedTaskWorktree).toHaveBeenCalled();
    expect(fakeBackend.createWorktree).toHaveBeenCalled();
    expect(fakeBackend.spawn).toHaveBeenCalled();
  });

  it("#484 — resolves a real base ref/SHA for a remote-hosted claim via host-git.ts, not the literal HEAD fallback", async () => {
    const app = await buildApp();
    const [project] = app.db
      .insert(projects)
      .values({ name: "remote-claim-baseref-p", cwd: "/remote/project", hostId: "remote-host-1" })
      .returning()
      .all();
    const task = insertReadyTask(app, project.id, 71);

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
      createWorktree: vi.fn().mockResolvedValue({
        created: true,
        path: "/remote/project/.mullion-worktrees/mullion-task-x",
        branch: "x",
      }),
      checkoutBranchWorktree: vi.fn().mockResolvedValue(null),
      resumeTaskWorktree: vi.fn().mockResolvedValue(null),
      listTaskWorktreeDirs: vi.fn().mockResolvedValue([]),
      stashSeed: vi.fn().mockResolvedValue(undefined),
      resolvePendingPromote: vi.fn().mockResolvedValue(false),
      removeWorktreeIfClean: vi.fn().mockResolvedValue({ removed: false, reason: "not-a-repo" }),
      pruneWorktrees: vi.fn().mockResolvedValue({ removed: [], skipped: [] }),
      clearOrphanedTaskWorktree: vi.fn().mockResolvedValue({ cleared: true }),
    });
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(fakeBackend);
    vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
      ok: true,
      value: { baseRef: "origin/main", sha: "deadbeefcafe" },
    });

    const outcome = await claimAndDispatch(app, task.id, { auto: false });

    expect(outcome.ok).toBe(true);
    const row = getTask(app, task.id);
    // The pinned SHA, not the "HEAD" literal a pre-#484 remote claim used.
    expect(row.baseSha).toBe("deadbeefcafe");
    const branchName = deriveTaskBranchName(task);
    // A task's worktree never gets the project's `.worktreeinclude` files
    // (the dev secrets in a `.env`): an unattended worker must not hold them.
    const noCopy = { copyWorktreeInclude: false };
    const asked = ["/remote/project", "deadbeefcafe", branchName, branchName, noCopy];
    expect(fakeBackend.createWorktree).toHaveBeenCalledWith(...asked);
  });

  it("Hermes review, PR #538 — does not trust seedDelivered:true for a remote host that never confirms the prompt was applied (version skew)", async () => {
    const app = await buildApp();
    const [project] = app.db
      .insert(projects)
      .values({ name: "remote-claim-skew-p", cwd: "/remote/project", hostId: "remote-host-1" })
      .returning()
      .all();
    const task = insertReadyTask(app, project.id, 67);

    const fakeBackend = fakeSessionBackend({
      // Simulates an agent build too old to have `initialPromptApplied` in
      // its POST /internal/sessions response at all — RemoteHostClient.spawn
      // parses whatever JSON the agent actually returned, which for an old
      // build is just `{ ok: true }`.
      spawn: vi.fn().mockResolvedValue({}),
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
      createWorktree: vi.fn().mockResolvedValue({
        created: true,
        path: "/remote/project/.mullion-worktrees/mullion-task-x",
        branch: "x",
      }),
      checkoutBranchWorktree: vi.fn().mockResolvedValue(null),
      resumeTaskWorktree: vi.fn().mockResolvedValue(null),
      listTaskWorktreeDirs: vi.fn().mockResolvedValue([]),
      stashSeed: vi.fn().mockResolvedValue(undefined),
      resolvePendingPromote: vi.fn().mockResolvedValue(false),
      removeWorktreeIfClean: vi.fn().mockResolvedValue({ removed: false, reason: "not-a-repo" }),
      pruneWorktrees: vi.fn().mockResolvedValue({ removed: [], skipped: [] }),
      clearOrphanedTaskWorktree: vi.fn().mockResolvedValue({ cleared: true }),
    });
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(fakeBackend);
    vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
      ok: true,
      value: { baseRef: "HEAD", sha: null },
    });
    const warnSpy = vi.spyOn(app.log, "warn");

    const outcome = await claimAndDispatch(app, task.id, { auto: false });

    expect(outcome.ok).toBe(true);
    // command defaults to "claude" (seed-capable) — a naive
    // seedDelivered:seedCapable would have reported true here.
    if (outcome.ok) expect(outcome.seedDelivered).toBe(false);
    const row = getTask(app, task.id);
    expect(row.seedDelivered).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: task.id, hostId: "remote-host-1" }),
      expect.stringContaining("possible version skew"),
    );
  });

  describe("lazy checkout materialization", () => {
    const checkoutModule = () => import("../../src/services/checkout-materialize.js");

    function forceNeedsCheckout(app: Awaited<ReturnType<typeof buildApp>>, hostId: string) {
      app.hostHeartbeatTracker?.recordSuccess(hostId); // placement picks online hosts only
      vi.spyOn(placementModule, "resolvePlacement").mockReturnValue({
        hostId,
        reason: "forced for the test",
        considered: [],
        excluded: [],
        fellBack: false,
        needsCheckout: true,
      });
    }

    it("holds the claim while the checkout is being prepared, instead of spawning", async () => {
      const { clearMaterializeJobsForTests, getMaterializeJob } = await checkoutModule();
      clearMaterializeJobsForTests();
      const app = await buildApp();
      const cwd = createGitRepo();
      const projectId = await createProject(app, cwd);
      const task = insertReadyTask(app, projectId, 81);
      app.db.update(tasks).set({ status: "claimed" }).where(eq(tasks.id, task.id)).run();
      git(cwd, ["remote", "add", "origin", "https://github.com/acme/widget.git"]);
      const host = await seedHostResponse(app, {
        name: "clone-target",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      const hostId = host.json().id as string;
      forceNeedsCheckout(app, hostId);
      // The clone never finishes within the test: the job stays `cloning`.
      const cloneSpy = vi
        .spyOn(hostGitModule, "cloneHostCheckout")
        .mockReturnValue(new Promise(() => {}));
      const createSpy = vi.spyOn(sessionsModule, "createSessionRecord");

      const outcome = await dispatchClaimedTask(app, task.id);

      expect(outcome).toMatchObject({ ok: false, reason: "placement-held" });
      expect(outcome.ok === false && outcome.detail).toBe(`preparing checkout on ${hostId}`);
      const row = getTask(app, task.id);
      expect(row.status).toBe("claimed");
      expect(row.dispatchHeld).toBe(true);
      expect(row.failureReason).toBe(`preparing checkout on ${hostId}`);
      expect(createSpy).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(cloneSpy).toHaveBeenCalledTimes(1));
      expect(getMaterializeJob(projectId, hostId)?.state).toBe("cloning");
      // A second tick joins the running job: no second clone.
      await dispatchClaimedTask(app, task.id);
      expect(cloneSpy).toHaveBeenCalledTimes(1);

      clearMaterializeJobsForTests();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("takes the failed-attempt path (not a hold) when the clone job failed", async () => {
      const { clearMaterializeJobsForTests } = await checkoutModule();
      clearMaterializeJobsForTests();
      const app = await buildApp();
      const cwd = createGitRepo();
      const projectId = await createProject(app, cwd);
      const task = insertReadyTask(app, projectId, 82);
      app.db.update(tasks).set({ status: "claimed" }).where(eq(tasks.id, task.id)).run();
      forceNeedsCheckout(app, "ghost-host");
      const { startMaterialize, getMaterializeJob } = await checkoutModule();
      // An unregistered host fails the job straight away, with a reason.
      startMaterialize(app, projectId, "ghost-host");
      expect(getMaterializeJob(projectId, "ghost-host")?.state).toBe("failed");

      const outcome = await dispatchClaimedTask(app, task.id);

      expect(outcome).toMatchObject({ ok: false, reason: "worktree-failed" });
      const row = getTask(app, task.id);
      expect(row.status).toBe("claimed");
      expect(row.dispatchHeld).toBe(false);
      expect(row.failureReason).toContain("could not prepare a checkout on ghost-host");
      expect(row.failureReason).toContain("unknown host");
      // Reported once: the failed job is consumed, so the next tick retries.
      expect(getMaterializeJob(projectId, "ghost-host")).toBeUndefined();

      clearMaterializeJobsForTests();
      fs.rmSync(cwd, { recursive: true, force: true });
    });
  });
});
