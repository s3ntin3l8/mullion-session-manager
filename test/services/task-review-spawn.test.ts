// What spawnReviewAgentNow (task-review-spawn.ts) decides once the reconciler
// has claimed a review slot: the session's name and lock, how the review
// prompt is delivered (argv vs a seed the adapter cannot take, a remote
// host's unconfirmed seed), the findings path on the owning host, the stale
// findings file it unlinks, and the claim it clears or the orphaned session
// it kills when the spawn goes wrong. Driven through reconcileTasks, whose
// processPendingReviewSpawns (task-reconciler-review-spawn.ts) only selects,
// CI-gates and claims the task before calling it; moved out of
// task-reconciler-review-agent.test.ts and task-reconciler-review-spawn.test.ts
// (#3734), which keep the transition, CI gating and claim cases.
import { describe, it, expect, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";
import { seedHostResponse } from "../helpers/hosts.js";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  inertBackendMembers,
  fakeInfo,
  getTask,
  createSessionAndTaskWithReviewAgent,
  mockFinishedSessionIds,
  openApp,
  setTask,
  mockSessionInfo,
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

const { spawn: childProcessSpawn } = await import("node:child_process");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { tasks, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const { taskReviewFindingsPath } = await import("../../src/services/task-prompt.js");
const sessionsModule = await import("../../src/services/session-lifecycle.js");

const { mockResolveRepoRef, mockResolveGitHubToken, mockGetPullRequestByNumber } = reconcilerMocks;

setupReconcilerTestLifecycle("task-review-spawn");

/** One reconcile tick, then the task's row. */
async function tick(app: TestApp, taskId: number) {
  await reconcileTasks(app);
  return getTask(app, taskId);
}

// "in_progress", not "claimed" — task-claim queueing (rate-limit-storm fix)
// removed the claimed -> reviewing edge.
async function finishedWorker(agent: string) {
  const app = await openApp();
  const ids = await createSessionAndTaskWithReviewAgent(app, "in_progress", agent);
  mockSessionInfo(app, () => ({ lastTurnEndedAt: Date.now() }));
  return { app, ...ids };
}

/** The review agent's systemd-run argv: its last element is the agent command line. */
function lastSpawnArg() {
  const call = vi
    .mocked(childProcessSpawn)
    .mock.calls.findLast(([command]) => command === "systemd-run");
  const args = call?.[1] as string[];
  return args[args.length - 1];
}

describe("reconcileTasks — review agent", () => {
  describe("review agent (this phase's binding design)", () => {
    // #9 — named and locked at spawn time, same reasoning/pattern as the
    // worker spawns (task-claim.ts's own tests).
    it("names and locks the review session (#9)", async () => {
      const { app, taskId } = await finishedWorker("codex");

      const row = await tick(app, taskId);
      const [session] = app.db
        .select()
        .from(sessions)
        .where(eq(sessions.id, row.reviewSessionId!))
        .all();
      expect(session).toMatchObject({ name: `Task #${taskId} · review`, nameLocked: true });
    });

    it("spawns the review agent even when its adapter can't receive a seed (#487), recording reviewSeedDelivered: false and logging a warning", async () => {
      const { app, taskId, sessionId: workerSessionId } = await finishedWorker("gemini");
      const warnSpy = vi.spyOn(app.log, "warn");

      const row = await tick(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.reviewSessionId).not.toBeNull();
      expect(row.reviewSessionId).not.toBe(workerSessionId);
      expect(row.reviewSeedDelivered).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ taskId }),
        expect.stringContaining("can't receive an initial prompt"),
      );
      expect(lastSpawnArg()).toBe("gemini");
    });

    it("records reviewSeedDelivered: true for a seed-capable review agent, delivering the review prompt as argv (not stashSeed — additionalContext never starts a turn)", async () => {
      const { app, taskId } = await finishedWorker("codex");
      const stashSeedSpy = vi.spyOn(app.pty, "stashSeed");

      const row = await tick(app, taskId);
      expect(row.reviewSeedDelivered).toBe(true);
      expect(stashSeedSpy).not.toHaveBeenCalled();

      const spawnedArg = lastSpawnArg();
      expect(spawnedArg).toContain(
        "'Review this task'\\''s diff. You are not expected to make changes.",
      );
      expect(spawnedArg).toContain("Task: reviewed task\n\nsome spec'");
    });

    // A finished worker on a remote host, whose backend is faked.
    async function remoteReviewTask(name: string, backend: Record<string, unknown> = {}) {
      const app = await openApp();
      const warnSpy = vi.spyOn(app.log, "warn");
      const host = await seedHostResponse(app, {
        name: "Remote",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      const hostId = host.json().id as string;
      const project = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, name, cwd: "/remote/project", hostId },
      });
      const projectId = project.json().id;
      await app.inject({
        method: "PATCH",
        url: `/api/projects/${projectId}`,
        payload: { defaultReviewAgent: "codex" },
      });
      const [workerSession] = app.db
        .insert(sessions)
        .values({ projectId, command: "bash", status: "active" })
        .returning()
        .all();
      const [task] = app.db
        .insert(tasks)
        .values({
          projectId,
          title: "reviewed task",
          body: "some spec",
          status: "in_progress",
          sessionId: workerSession.id,
          claimedAt: new Date(),
          startedAt: new Date(),
          worktreePath: "/remote/project",
        })
        .returning()
        .all();

      const sessionBackendModule = await import("../../src/services/session-backend.js");
      const fakeBackend = {
        ...inertBackendMembers(),
        spawn: vi.fn().mockResolvedValue({}),
        liveStatus: vi.fn().mockResolvedValue({
          [String(workerSession.id)]: fakeInfo({ lastTurnEndedAt: Date.now() }),
        }),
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
        resumeTaskWorktree: vi.fn().mockResolvedValue(null),
        stashSeed: vi.fn().mockResolvedValue(undefined),
        resolvePendingPromote: vi.fn().mockResolvedValue(false),
        removeWorktreeIfClean: vi.fn().mockResolvedValue({ removed: false, reason: "not-a-repo" }),
        pruneWorktrees: vi.fn().mockResolvedValue({ removed: [], skipped: [] }),
        clearOrphanedTaskWorktree: vi.fn().mockResolvedValue({ cleared: true }),
        ...backend,
      };
      vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(fakeBackend as never);
      return { app, warnSpy, hostId, task, fakeBackend };
    }

    /** A fake spawn() that captures the initial prompt it was given. */
    function capturingSpawn() {
      const captured: { prompt?: string } = {};
      const spawn = vi.fn().mockImplementation((opts: { initialPrompt?: string }) => {
        captured.prompt = opts.initialPrompt;
        return Promise.resolve({});
      });
      return { captured, spawn };
    }

    // #1724 — a remote host that predates initialPromptApplied never confirms
    // the prompt landed, so a seed-capable agent is not trusted as seeded.
    it("does not trust reviewSeedDelivered:true for a remote host that never confirms the review prompt was applied (version skew)", async () => {
      const { app, warnSpy, hostId, task } = await remoteReviewTask("p-review-skew");

      const row = await tick(app, task.id);
      expect(row.status).toBe("reviewing");
      expect(row.reviewSeedDelivered).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: task.id, hostId, seedCapable: true }),
        expect.stringContaining("possible version skew"),
      );
    });

    it("embeds the remote host's own sessionsDir in the review agent's findings path (#778)", async () => {
      const { captured, spawn } = capturingSpawn();
      const { app, task, fakeBackend } = await remoteReviewTask("p-review-remote-dir", {
        spawn,
        resolveSessionsDir: vi.fn().mockResolvedValue("/remote/own/sessions-dir"),
      });

      await reconcileTasks(app);

      expect(captured.prompt).toBeDefined();
      expect(captured.prompt).toContain(`/remote/own/sessions-dir/task-${task.id}.review.0.md`);
      expect(captured.prompt).not.toContain(path.dirname(app.pty.hookSocketPath));
      expect(fakeBackend.resolveSessionsDir).toHaveBeenCalled();
    });

    it("falls back to the primary's local sessionsDir when resolving the remote host's own fails (#778)", async () => {
      const { captured, spawn } = capturingSpawn();
      const { app, warnSpy, hostId, task } = await remoteReviewTask("p-review-remote-fallback", {
        spawn,
        resolveSessionsDir: vi.fn().mockRejectedValue(new Error("host unreachable")),
      });

      await reconcileTasks(app);

      const localSessionsDir = path.dirname(app.pty.hookSocketPath);
      expect(captured.prompt).toBeDefined();
      expect(captured.prompt).toContain(`${localSessionsDir}/task-${task.id}.review.0.md`);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: task.id, hostId }),
        expect.stringContaining("failed to resolve the owning host's own sessionsDir"),
      );
    });
  });
});

describe("reconcileTasks — CI-gated review spawn", () => {
  describe("CI-gated review spawn (processPendingReviewSpawns)", () => {
    // A finished worker with a PR whose head has green CI; only the worker's
    // own session reads as finished.
    async function openAndClaimWithPR() {
      const app = await openApp();
      const { taskId, sessionId: workerSessionId } = await createSessionAndTaskWithReviewAgent(
        app,
        "in_progress",
        "codex",
      );
      await setTask(app, taskId, { prNumber: 9 });
      mockFinishedSessionIds(app, workerSessionId);
      mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
      mockResolveGitHubToken.mockResolvedValue("tok");
      mockGetPullRequestByNumber.mockResolvedValue({
        number: 9,
        htmlUrl: "https://x/pull/9",
        nodeId: "n",
        draft: true,
        headSha: "sha1",
      });
      reconcilerMocks.mockFetchRunsForHead.mockResolvedValueOnce([
        {
          name: "CI",
          status: "completed",
          conclusion: "success",
          htmlUrl: "https://x/1",
          headSha: "sha1",
        },
      ]);
      return { app, taskId };
    }

    // The session the spawn killed, by the id it terminated.
    function killedSession(app: TestApp, terminateSpy: { mock: { calls: unknown[][] } }) {
      return app.db
        .select()
        .from(sessions)
        .where(eq(sessions.id, Number(terminateSpy.mock.calls[0]?.[0])))
        .all()[0];
    }

    // Task Master trial 220921 / PR #743 — a leftover from a prior same-round
    // attempt would be read as this fresh attempt's output; spawnReviewAgentNow
    // unlinks it before the fresh agent even starts.
    it("unlinks a stale round-N findings file at spawn time, before the fresh review agent writes anything", async () => {
      const { app, taskId } = await openAndClaimWithPR();
      const findingsPath = taskReviewFindingsPath(path.dirname(app.pty.hookSocketPath), taskId, 0);
      fs.mkdirSync(path.dirname(findingsPath), { recursive: true });
      fs.writeFileSync(
        findingsPath,
        JSON.stringify({
          verdict: "clean",
          summary: "STALE — left over from a prior attempt at this same round.",
        }),
      );

      const row = await tick(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.reviewSessionId).not.toBeNull();
      expect(fs.existsSync(findingsPath)).toBe(false);
    });

    it("clears the spawn claim on a failed spawn so the next tick retries, rather than leaving the task with no reviewer forever", async () => {
      const { app, taskId } = await finishedWorker("codex");
      const projectId = (await getTask(app, taskId)).projectId;
      const actualCreateSessionRecord = sessionsModule.createSessionRecord;
      let failedOnce = false;
      vi.spyOn(sessionsModule, "createSessionRecord").mockImplementation(async (a, opts) => {
        if (!failedOnce && opts.projectId === projectId) {
          failedOnce = true;
          return { ok: false, reason: "spawn-failed" };
        }
        return actualCreateSessionRecord(a, opts);
      });

      let row = await tick(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.reviewSessionId).toBeNull();
      expect(row.reviewSpawnClaimedAt).toBeNull();

      row = await tick(app, taskId);
      expect(row.reviewSessionId).not.toBeNull();
    });

    // The CAS on `status = "reviewing"` when recording the session: a human's
    // Reject landing while createSessionRecord is in flight must not leave a
    // live, untracked reviewer behind.
    it("kills the orphaned session when the task leaves 'reviewing' while its review agent is still spawning", async () => {
      const { app, taskId } = await openAndClaimWithPR();
      const terminateSpy = vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
      const projectId = (await getTask(app, taskId)).projectId;
      const actualCreateSessionRecord = sessionsModule.createSessionRecord;
      vi.spyOn(sessionsModule, "createSessionRecord").mockImplementation(async (a, opts) => {
        if (opts.projectId === projectId) {
          await setTask(app, taskId, { status: "in_progress" });
        }
        return actualCreateSessionRecord(a, opts);
      });

      const row = await tick(app, taskId);
      expect(row.status).toBe("in_progress"); // the concurrent reject wins
      expect(row.reviewSessionId).toBeNull(); // never recorded onto a task that moved on
      expect(terminateSpy).toHaveBeenCalledWith(expect.any(String));
      expect(killedSession(app, terminateSpy)?.status).toBe("killed");
    });

    // PR #742 — a throw AFTER createSessionRecord succeeded must still reach
    // the session it created, not leave it "active" and untracked.
    it("kills the orphaned session when a later step throws after createSessionRecord already succeeded", async () => {
      const { app, taskId } = await openAndClaimWithPR();
      const terminateSpy = vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
      const taskAgentResolveModule = await import("../../src/services/task-agent-resolve.js");
      vi.spyOn(taskAgentResolveModule, "resolveSeedDelivered").mockImplementation(() => {
        throw new Error("boom");
      });

      const row = await tick(app, taskId);
      expect(row.status).toBe("reviewing");
      expect(row.reviewSessionId).toBeNull(); // the throw happened before this write
      expect(row.reviewSpawnClaimedAt).toBeNull(); // cleared by the catch block
      expect(terminateSpy).toHaveBeenCalledWith(expect.any(String));
      expect(killedSession(app, terminateSpy)?.status).toBe("killed");
    });
  });
});
