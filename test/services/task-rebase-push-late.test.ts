// #4260: a finished auto-rebase that missed its attempt window is still pushed,
// driven through the reconciler tick, and only onto the head it started from.
import { ne, eq } from "drizzle-orm";
import { describe, it, expect, vi, beforeAll, afterAll, afterEach, beforeEach } from "vitest";
import { projects, sessions, tasks } from "../../src/db/schema.js";
import {
  closeOpenApps,
  mockChildProcessFactory,
  mockNodePtyFactory,
  mockPr,
  mockSessionInfo,
  setTask,
  type TestApp,
} from "../helpers/task-reconciler-harness.js";
import { rebaseFixture } from "../helpers/task-rebase-fixture.js";

const m = vi.hoisted(() => ({
  repo: vi.fn(),
  token: vi.fn(),
  getPr: vi.fn(),
  resume: vi.fn(),
  push: vi.fn(),
  sha: vi.fn(),
  inProgress: vi.fn(),
  compare: vi.fn(),
  baseHead: vi.fn(),
  tipState: vi.fn(),
}));

vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkHostTaskWorktree: (await import("../helpers/unchecked-worktree.js")).checkHostTaskWorktree,
  resolveRepoRef: m.repo,
  resolveHostWorktreeTipState: m.tipState,
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: m.token,
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPullRequestByNumber: m.getPr,
  getBranchHeadSha: m.baseHead,
}));
vi.mock("../../src/services/git-worktree.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resumeTaskWorktree: m.resume,
}));
vi.mock("../../src/services/task-promote.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  openDraftPRForTask: m.push,
}));
vi.mock("../../src/services/git-refs.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveCommitSha: m.sha,
}));
vi.mock("../../src/services/git-branch-ops.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  operationInProgress: m.inProgress,
}));
vi.mock("../../src/services/git-diff.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  compareBranchToCommit: m.compare,
}));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

const { closeDb } = await import("../../src/db/client.js");
const { resetRebasePushState } = await import("../../src/services/task-rebase-push.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { attemptAutoRebase } = await import("../../src/services/task-auto-rebase.js");
const { hasUnpushedRebase } = await import("../../src/services/task-rebase-tip.js");
await import("../../src/app.js");

beforeAll(() => vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true"));
afterAll(() => {
  closeDb();
  vi.unstubAllEnvs();
});
beforeEach(() => {
  resetRebasePushState();
  m.push.mockReset().mockResolvedValue({ ok: true, prUrl: "u", prNumber: 9 });
  m.sha.mockReset().mockResolvedValue("sha-new");
  m.inProgress.mockReset().mockResolvedValue(false);
  m.baseHead.mockReset().mockResolvedValue("sha-base");
  m.tipState.mockReset();
  m.compare
    .mockReset()
    .mockResolvedValue({ ahead: true, tip: "sha-new", carriesCommits: true, sameTree: false });
});
afterEach(async () => {
  await closeOpenApps();
  vi.restoreAllMocks();
});

const fixture = rebaseFixture({ repo: m.repo, token: m.token, getPr: m.getPr, resume: m.resume });

const CLEAN = { mergeable: true, mergeableState: "clean" };

/** A parked task whose attempt's window expired, with its worker session exited. */
async function parked(name: string, values: Record<string, unknown> = {}) {
  const { app, task } = await fixture.rebaseTask(name, { ranMs: 60_000 });
  // The DB is shared per file: only this test's task may be swept.
  app.db.delete(tasks).where(ne(tasks.id, task.id)).run();
  app.db.update(sessions).set({ status: "exited" }).where(eq(sessions.id, task.sessionId!)).run();
  app.db.update(sessions).set({ status: "exited" }).where(ne(sessions.id, task.sessionId!)).run();
  await setTask(app, task.id, {
    status: "reviewing",
    mergeRequestedAt: null,
    completedAt: null,
    worktreePath: "/tmp/wt-x",
    needsHumanReason: "head-diverged",
    rebaseStartedAt: new Date(Date.now() - 45 * 60_000),
    rebaseSpawnBaseSha: "sha-base",
    ...values,
  });
  // Mergeable: a conflict would send the task back to its worker first.
  fixture.mockPr("sha-head", CLEAN);
  // autoApprove off: the tick then makes no other GitHub calls for this task.
  await app.inject({
    method: "PATCH",
    url: `/api/projects/${task.projectId}`,
    payload: { autoApprove: false },
  });
  return { app, task };
}

const row = (app: TestApp, id: number) => fixture.getTask(app, id);

describe("a finished auto-rebase past its window", () => {
  it("is pushed after the worker session exited, leased on the starting head", async () => {
    const { app, task } = await parked("p-late-ok");
    await reconcileTasks(app);
    expect(m.push).toHaveBeenCalledTimes(1);
    expect(m.push.mock.calls[0]![4]).toEqual({
      expectedRemoteSha: "sha-head",
      sourceSha: "sha-new",
    });
    expect(row(app, task.id).needsHumanReason).toBeNull();
  });

  it("is pushed when the attempt's start stamp was already cleared", async () => {
    const { app } = await parked("p-late-nostamp", { rebaseStartedAt: null });
    await reconcileTasks(app);
    expect(m.push).toHaveBeenCalledTimes(1);
  });

  it("is not pushed when the PR head moved, and logs why once", async () => {
    const { app } = await parked("p-late-moved");
    fixture.mockPr("sha-human", CLEAN);
    const info = vi.spyOn(app.log, "info");
    await reconcileTasks(app);
    await reconcileTasks(app);
    expect(m.push).not.toHaveBeenCalled();
    const logged = info.mock.calls.filter((c) =>
      String((c as unknown[])[1]).includes("was not pushed"),
    );
    expect(logged).toHaveLength(1);
  });

  it("is not pushed to a closed pull request", async () => {
    const { app } = await parked("p-late-closed");
    m.getPr.mockResolvedValue(mockPr({ headSha: "sha-head", state: "closed" }));
    await reconcileTasks(app);
    expect(m.push).not.toHaveBeenCalled();
  });

  it("is not pushed while a rebase is still in progress", async () => {
    const { app } = await parked("p-late-midrebase");
    m.inProgress.mockResolvedValue(true);
    await reconcileTasks(app);
    expect(m.push).not.toHaveBeenCalled();
  });

  it("is not pushed when the branch does not contain the base commit", async () => {
    const { app } = await parked("p-late-nobase");
    m.compare.mockResolvedValue({
      ahead: false,
      tip: "sha-new",
      carriesCommits: true,
      sameTree: false,
    });
    await reconcileTasks(app);
    expect(m.push).not.toHaveBeenCalled();
    expect(m.compare.mock.calls.map((c) => c[2])).toContain("sha-base");
  });

  it("is not pushed under a worker that is still running a turn", async () => {
    const { app, task } = await parked("p-late-running");
    app.db.update(sessions).set({ status: "active" }).where(eq(sessions.id, task.sessionId!)).run();
    mockSessionInfo(app, { agentTurnInFlight: true, workFinishedAt: Date.now() });
    vi.spyOn(app.pty, "isMasterAliveStateBatch").mockImplementation(async (ids) =>
      Object.fromEntries(ids.map((id) => [id, "alive" as const])),
    );
    await reconcileTasks(app);
    expect(m.push).not.toHaveBeenCalled();
  });

  it("is pushed once a GitHub rate limit that outlasted the window lifts", async () => {
    const { app, task } = await parked("p-late-ratelimit");
    m.getPr.mockRejectedValue(new Error("API rate limit exceeded"));
    await reconcileTasks(app);
    expect(m.push).not.toHaveBeenCalled();
    fixture.mockPr("sha-head");
    await reconcileTasks(app);
    expect(m.push).toHaveBeenCalledTimes(1);
    expect(row(app, task.id).needsHumanReason).toBeNull();
  });

  /** The done, conflicting task whose window expired: the merge sweep acts on it. */
  async function conflicted(name: string, attempts: number) {
    const { app, task } = await fixture.rebaseTask(name, { ranMs: 60 * 60_000, attempts });
    app.db.delete(tasks).where(ne(tasks.id, task.id)).run();
    await setTask(app, task.id, {
      worktreePath: "/tmp/wt-x",
      rebaseSpawnBaseSha: "sha-base",
      rebaseStartedAt: new Date(Date.now() - 45 * 60_000),
    });
    app.db.update(sessions).set({ status: "exited" }).where(eq(sessions.id, task.sessionId!)).run();
    m.resume.mockClear();
    return { app, task };
  }

  it("is pushed instead of spawning another attempt into the worktree", async () => {
    const { app, task } = await conflicted("p-late-first", 1);
    await reconcileTasks(app);
    expect(m.push).toHaveBeenCalledTimes(1);
    expect(m.resume).not.toHaveBeenCalled();
    expect(row(app, task.id).rebaseAttempts).toBe(1);
  });

  it("keeps its record through the merge sweep's judge while the push fails", async () => {
    const { app, task } = await conflicted("p-late-judge", 2);
    m.push.mockResolvedValue({ ok: false, reason: "dirty-tree" });
    await reconcileTasks(app);
    expect(row(app, task.id).rebaseSpawnHeadSha).toBe("sha-head");
  });

  it("checks a row with no base on record against the PR's base branch", async () => {
    const { app } = await parked("p-late-oldrow", { rebaseSpawnBaseSha: null });
    m.getPr.mockResolvedValue(mockPr({ headSha: "sha-head", baseRef: "release/1" }));
    m.baseHead.mockResolvedValue("sha-release");
    await reconcileTasks(app);
    expect(m.baseHead.mock.calls[0]![3]).toBe("release/1");
    expect(m.compare.mock.calls.map((c) => c[2])).toContain("sha-release");
    expect(m.push).toHaveBeenCalledTimes(1);
  });

  it("does not re-read a moved PR head on every tick", async () => {
    const { app } = await parked("p-late-backoff");
    fixture.mockPr("sha-human");
    await reconcileTasks(app);
    const reads = m.inProgress.mock.calls.length;
    await reconcileTasks(app);
    expect(m.inProgress.mock.calls.length).toBe(reads);
  });

  it("logs why a task with no worktree on record is not pushed", async () => {
    const { app } = await parked("p-late-noworktree", { worktreePath: null });
    const info = vi.spyOn(app.log, "info");
    await reconcileTasks(app);
    expect(info.mock.calls.map((c) => (c[0] as { reason?: string }).reason)).toContain(
      "the task has no worktree or branch on record",
    );
  });

  it("keeps the record when the branch moved on after a recorded push", async () => {
    const { app, task } = await parked("p-keep-fact", { rebasePushContainedBaseTip: true });
    const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get()!;
    expect(await hasUnpushedRebase(app, row(app, task.id), project)).toBe(true);
  });

  it("keeps the record when the worker's host agent cannot report the worktree", async () => {
    const { app, task } = await parked("p-keep-old-agent");
    app.db
      .update(sessions)
      .set({ hostId: "remote-1" })
      .where(eq(sessions.id, task.sessionId!))
      .run();
    m.tipState.mockResolvedValue({ ok: false, reason: "unsupported" });
    const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get()!;
    expect(await hasUnpushedRebase(app, row(app, task.id), project)).toBe(true);
    expect(m.tipState).toHaveBeenCalled();
  });

  it("records the tip of the PR's base branch when it spawns an attempt", async () => {
    const { app, task, project } = await conflictedProject("p-spawn-base");
    m.baseHead.mockResolvedValue("sha-release");
    const session = fixture.addSession(app, task.projectId);
    const lifecycle = await import("../../src/services/session-lifecycle.js");
    fixture.spawnsAs(vi.spyOn(lifecycle, "createSessionRecord"), session.id);
    // A tip still on the starting head: nothing to push, so a new attempt spawns.
    m.sha.mockResolvedValue("sha-head");
    expect(await attemptAutoRebase(app, task, project, "release/1")).toBe("spawned");
    expect(m.baseHead.mock.calls.at(-1)![3]).toBe("release/1");
    expect(row(app, task.id).rebaseSpawnBaseSha).toBe("sha-release");
  });

  it.each([
    ["keeps the earlier record", "sha-head", "sha-head"],
    ["takes the branch tip on a first attempt", null, "sha-new"],
  ])("%s when the PR head cannot be read at spawn", async (_, recorded, expected) => {
    const { app, task, project } = await conflictedProject(`p-spawn-nohead-${expected}`);
    await setTask(app, task.id, { rebaseSpawnHeadSha: recorded });
    m.getPr.mockRejectedValue(new Error("API rate limit exceeded"));
    const session = fixture.addSession(app, task.projectId);
    const lifecycle = await import("../../src/services/session-lifecycle.js");
    fixture.spawnsAs(vi.spyOn(lifecycle, "createSessionRecord"), session.id);
    expect(await attemptAutoRebase(app, row(app, task.id), project, "main")).toBe("spawned");
    expect(row(app, task.id).rebaseSpawnHeadSha).toBe(expected);
  });

  it("reads the tip of the derived branch when the task has none on record", async () => {
    const { app, task, project } = await conflictedProject("p-spawn-nobranch");
    await setTask(app, task.id, { rebaseSpawnHeadSha: null, branchName: null });
    m.getPr.mockRejectedValue(new Error("API rate limit exceeded"));
    const session = fixture.addSession(app, task.projectId);
    const lifecycle = await import("../../src/services/session-lifecycle.js");
    fixture.spawnsAs(vi.spyOn(lifecycle, "createSessionRecord"), session.id);
    expect(await attemptAutoRebase(app, row(app, task.id), project, "main")).toBe("spawned");
    expect(row(app, task.id).rebaseSpawnHeadSha).toBe("sha-new");
  });

  it.each(["unsupported", "unreadable"])(
    "spawns nothing on a first attempt when the PR head is unreadable and the tip is %s",
    async (reason) => {
      const { app, task, project } = await conflictedProject(`p-spawn-notip-${reason}`);
      app.db
        .update(sessions)
        .set({ hostId: "remote-1", status: "active" })
        .where(eq(sessions.id, task.sessionId!))
        .run();
      await setTask(app, task.id, { rebaseSpawnHeadSha: null });
      m.getPr.mockRejectedValue(new Error("API rate limit exceeded"));
      m.tipState.mockResolvedValue({ ok: false, reason });
      const lifecycle = await import("../../src/services/session-lifecycle.js");
      const spawn = vi.spyOn(lifecycle, "createSessionRecord");
      // The worker's host needs a path for the project, or it declines earlier.
      const onHost = { ...project, hostCwds: JSON.stringify({ "remote-1": "/tmp/p" }) };
      expect(await attemptAutoRebase(app, row(app, task.id), onHost, "main")).toBe("waiting");
      expect(m.tipState).toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      expect(m.resume).not.toHaveBeenCalled();
      expect(row(app, task.id).rebaseAttempts).toBe(1);
      expect(row(app, task.id).mergeError).toContain("can be read");
      const [session] = app.db
        .select()
        .from(sessions)
        .where(eq(sessions.id, task.sessionId!))
        .all();
      expect(session!.status).toBe("active");
    },
  );

  async function conflictedProject(name: string) {
    const { app, task } = await conflicted(name, 1);
    const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get()!;
    return { app, task: row(app, task.id), project };
  }

  it("is not pushed inside the window over a PR head someone else moved", async () => {
    const { app } = await parked("p-window-moved", {
      rebaseStartedAt: new Date(Date.now() - 10 * 60_000),
    });
    app.db.update(sessions).set({ status: "active" }).run();
    mockSessionInfo(app, { workFinishedAt: Date.now() });
    fixture.mockPr("sha-human");
    m.compare.mockResolvedValue({
      ahead: false,
      tip: "sha-new",
      carriesCommits: true,
      sameTree: false,
    });
    await reconcileTasks(app);
    expect(m.push).not.toHaveBeenCalled();
  });
});
