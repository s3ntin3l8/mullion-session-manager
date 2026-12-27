import { describe, it, expect, vi } from "vitest";
import { seedHostResponse } from "../helpers/hosts.js";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  inertBackendMembers,
  fakeInfo,
  createSessionAndTask,
  getTask,
  createSessionAndTaskWithBase,
  gitStatus,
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

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { tasks, sessions, projects } = await import("../../src/db/schema.js");
const { WORKER_STALL_MS, NUDGE_TURN_GRACE_MS } = await import("../../src/services/task-nudge.js");
const { registerTaskTransitionListener } = await import("../../src/services/task-state.js");
const reseedModule = await import("../../src/services/task-reseed.js");
const { eq } = await import("drizzle-orm");

const { mockOpenDraftPRForTask, mockResolveHostGitStatus, mockCommitHostWipChanges } =
  reconcilerMocks;

const sessionById = (app: TestApp, id: number) =>
  app.db.select().from(sessions).where(eq(sessions.id, id)).all()[0];

async function setTaskMaster(app: TestApp, enabled: "off" | "inherit") {
  await app.inject({ method: "PATCH", url: "/api/settings", payload: { taskMaster: { enabled } } });
}

describe("reconcileTasks — reviewing gate (#722)", () => {
  setupReconcilerTestLifecycle("task-reconciler-no-commits-gate");
  // #722's investigation (task 213765) — a `stop_failure` (rate-limit,
  // quota) produces the exact same "phase: done" -> derived.status:
  // "finished" signal as a real completion. These prove the "-> reviewing"
  // transition now verifies the branch actually has commits before firing,
  // and that a stale finish latch (the reject snap-back, RC5) can't fire it
  // either.
  describe("reviewing gate — commits ahead of base and finish-since-claim (#722)", () => {
    // Low-entropy on purpose (not a real commit hash) — a realistic-looking
    // 40-char hex string trips detect-secrets' hex-high-entropy heuristic.
    const BASE_SHA = "0000000111122223333444455556666777788889";

    /** commitHostWipChanges ran once, for `hostId` at `worktreePath`. */
    function expectWipSalvage(app: TestApp, hostId: string, worktreePath: string) {
      expect(mockCommitHostWipChanges).toHaveBeenCalledTimes(1);
      expect(mockCommitHostWipChanges.mock.calls[0][0]).toBe(app);
      expect(mockCommitHostWipChanges.mock.calls[0][1]).toBe(hostId);
      expect(mockCommitHostWipChanges.mock.calls[0][2]).toBe(worktreePath);
    }

    /** A worker whose turn just finished and whose git status reads `git`, after one tick. */
    async function finishedWorker(git: unknown) {
      const app = await openApp();
      const { taskId } = await createSessionAndTaskWithBase(app, "in_progress");
      mockSessionInfo(app, () => ({ lastTurnEndedAt: Date.now() }));
      mockResolveHostGitStatus.mockResolvedValue(git);
      await reconcileTasks(app);
      return getTask(app, taskId);
    }

    // A finished worker whose HEAD is still at baseSha ("0000000" is a prefix
    // of BASE_SHA), with the WIP salvage commit answering `salvage`.
    async function noCommitsWorker(salvage: unknown) {
      const app = await openApp();
      const terminateSpy = vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
      const { taskId, sessionId } = await createSessionAndTaskWithBase(app, "in_progress");
      mockSessionInfo(app, () => ({ lastTurnEndedAt: Date.now() }));
      mockResolveHostGitStatus.mockResolvedValue(gitStatus("0000000", false, [{ path: "x" }]));
      mockCommitHostWipChanges.mockResolvedValue(salvage);
      await reconcileTasks(app);
      return { app, terminateSpy, sessionId, row: await getTask(app, taskId) };
    }

    it("fails the task, salvages a WIP commit, and terminates the session when HEAD is still at baseSha", async () => {
      const { app, terminateSpy, sessionId, row } = await noCommitsWorker({
        ok: true,
        value: { committed: true },
      });
      expect(row.status).toBe("failed");
      expect(row.failureReason).toContain("no commits");
      expect(row.failureReason).toContain("mullion/task-999");
      // Not asserting the `app` arg's deep equality via toHaveBeenCalledWith
      // — Fastify's real instance has a `listeningOrigin` getter that
      // throws when the server was never actually .listen()ed (this suite
      // only ever .inject()s) vitest's call-matcher does a structural
      // comparison that would trip it (same pitfall documented in
      // task-github-sync.test.ts and task-watcher-dependencies.test.ts).
      // `toBe` (reference identity) on the individual call args sidesteps
      // that safely.
      expectWipSalvage(app, "local", "/tmp/mullion-task-worktree");
      expect(terminateSpy).toHaveBeenCalledWith(String(sessionId));
      // #772 — killSession, not a bare backend.terminate: the session row
      // itself must flip to "killed", not linger "active" until the 30s
      // exited-session reconciler eventually marks it "exited".
      expect(sessionById(app, sessionId).status).toBe("killed");
    });

    it("still fails the task (best-effort posture) when the WIP salvage commit itself fails", async () => {
      const { row } = await noCommitsWorker({
        ok: true,
        value: { committed: false, error: "git add -u failed" },
      });
      expect(row.status).toBe("failed");
      expect(row.failureReason).toContain("no commits");
    });

    it("still advances to reviewing when the tree is dirty but the branch has commits ahead of base (blast-radius regression)", async () => {
      // Different hash from BASE_SHA — real commits exist, tree just has a
      // stray scratch file (files.length > 0 -> isClean: false).
      const row = await finishedWorker(gitStatus("abcdef1", false, [{ path: "scratch.txt" }]));
      expect(row.status).toBe("reviewing");
      expect(mockCommitHostWipChanges).not.toHaveBeenCalled();
    });

    it("advances to reviewing when clean and ahead of base (unchanged happy path)", async () => {
      expect((await finishedWorker(gitStatus("abcdef1", true))).status).toBe("reviewing");
    });

    // Task 441117 / issue #1380 — a worker's final turn ended, but a
    // background shell job it started (a wait loop that can never exit) was
    // still reported "running", pinning the session at `background` so the
    // handoff never fired and the claim-anchored budget failed finished work.
    describe("background shell tail after a finished turn", () => {
      const MIN = 60_000;
      const shellTask = { id: "b1", type: "shell", status: "running", description: "wait loop" };

      function tailInfo(turnEndedAgoMs: number, tasksOutstanding: unknown[]) {
        return fakeInfo({
          lastTurnEndedAt: Date.now() - turnEndedAgoMs,
          outstandingBackgroundTasks: tasksOutstanding,
        });
      }

      const agentTask = { id: "a1", type: "agent", status: "running", description: "sub" };
      it.each([
        [
          "hands off to reviewing once only shell tasks remain past the grace window",
          30,
          () => tailInfo(10 * MIN, [shellTask]),
          "reviewing",
        ],
        [
          "keeps waiting while the shell tail is still inside the grace window",
          30,
          () => tailInfo(1 * MIN, [shellTask]),
          "in_progress",
        ],
        [
          "still blocks on outstanding non-shell background work (issue #428)",
          30,
          () => tailInfo(10 * MIN, [shellTask, agentTask]),
          "in_progress",
        ],
        [
          "still hands off when a failed last gate run masks the shell tail as tool_failure",
          30,
          () => ({
            ...tailInfo(10 * MIN, [shellTask]),
            errorState: "tool_failure",
            errorDetail: "make format-check failed",
          }),
          "reviewing",
        ],
        [
          "does not hand off while the session is blocked on a human decision",
          30,
          () => ({ ...tailInfo(10 * MIN, [shellTask]), permissionState: "pending" }),
          "in_progress",
        ],
        [
          "ignores a shell tail whose turn ended BEFORE this claim (stale latch)",
          5,
          () => tailInfo(20 * MIN, [shellTask]),
          "in_progress",
        ],
      ] as const)("%s", async (_title, claimedMinAgo, info, status) => {
        const app = await openApp();
        const { taskId } = await createSessionAndTaskWithBase(
          app,
          "in_progress",
          new Date(Date.now() - claimedMinAgo * MIN),
        );
        vi.spyOn(app.pty, "get").mockReturnValue({ toInfo: info } as never);
        mockResolveHostGitStatus.mockResolvedValue(gitStatus("abcdef1", true));

        await reconcileTasks(app);

        expect((await getTask(app, taskId)).status).toBe(status);
      });
    });

    describe("budget salvage for a worker that already finished", () => {
      const shellTask = { id: "b1", type: "shell", status: "running", description: "wait loop" };
      const agentTask = { id: "a1", type: "agent", status: "running", description: "sub" };
      const finished = () => ({ lastTurnEndedAt: Date.now() });
      const tail = (...jobs: unknown[]) => ({
        lastTurnEndedAt: Date.now() - 90 * 60_000,
        outstandingBackgroundTasks: jobs,
      });

      // [title, live info, HEAD, Task Master on, expected status]
      for (const [title, info, head, taskMaster, status] of [
        [
          "hands a finished worker with commits to reviewing instead of failing it on budget",
          finished,
          "abcdef1",
          true,
          "reviewing",
        ],
        [
          "salvages a finished worker stuck behind a background shell job",
          () => tail(shellTask),
          "abcdef1",
          true,
          "reviewing",
        ],
        [
          "still fails on budget when Task Master is disabled (no handoff would follow a salvage)",
          finished,
          "abcdef1",
          false,
          "failed",
        ],
        // "0000000" is a prefix of BASE_SHA — HEAD never moved.
        [
          "still fails on budget when the finished worker made no commits",
          finished,
          "0000000",
          true,
          "failed",
        ],
        [
          "still fails on budget when non-shell background work is outstanding",
          () => tail(shellTask, agentTask),
          "abcdef1",
          true,
          "failed",
        ],
        [
          "still fails on budget when the turn hasn't ended since this claim",
          () => ({ activity: "working" }),
          "abcdef1",
          true,
          "failed",
        ],
      ] as const) {
        it(title, async () => {
          process.env.MULLION_TASK_BUDGET_MINUTES = "1";
          const app = await openApp();
          try {
            vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
            if (!taskMaster) await setTaskMaster(app, "off");
            const { taskId } = await createSessionAndTaskWithBase(
              app,
              "in_progress",
              new Date(Date.now() - 2 * 60 * 60_000),
            );
            vi.spyOn(app.pty, "get").mockReturnValue({ toInfo: () => fakeInfo(info()) } as never);
            mockResolveHostGitStatus.mockResolvedValue(gitStatus(head, true));

            await reconcileTasks(app);

            const row = await getTask(app, taskId);
            expect(row.status).toBe(status);
            if (status === "failed") expect(row.failureReason).toContain("budget exceeded");
            else expect(row.failureReason).toBeNull();
          } finally {
            process.env.MULLION_TASK_BUDGET_MINUTES = "120";
            // Settings persist across tests in this file — restore the default.
            if (!taskMaster) await setTaskMaster(app, "inherit");
          }
        });
      }
    });

    it("leaves an in_progress task alone while its session has no live info", async () => {
      const app = await openApp();
      const { taskId } = await createSessionAndTaskWithBase(app, "in_progress");
      vi.spyOn(app.pty, "get").mockReturnValue(undefined);

      await reconcileTasks(app);

      expect((await getTask(app, taskId)).status).toBe("in_progress");
    });

    it("fails open (advances to reviewing) when the git-status check itself is unresolvable", async () => {
      const row = await finishedWorker({ ok: false, reason: "unsupported" });
      expect(row.status).toBe("reviewing");
    });

    // Issue #1100 inverts the old PR #726 posture: checkReviewingGate is no
    // longer scoped to LOCAL_HOST_ID (resolveHostGitStatus is already fully
    // proxied for a remote host) failReviewingGate now probes
    // commitHostWipChanges itself as the capability check — a remote host
    // that CAN service the salvage goes through the exact same
    // fail/salvage/terminate flow as a local one; only a genuine
    // "unsupported"/"unreachable" probe result still falls open. Both
    // sub-cases get their own test below.
    function buildFakeRemoteBackend(workerSessionId: number) {
      // Mirrors the fake SessionBackend used elsewhere in this file for a
      // remote host (e.g. the CI-gated review spawn tests) — a fake
      // unreachable host would 502 on a real spawn, so the task/session
      // rows are inserted directly via app.db rather than through the HTTP
      // API resolveBackend is stubbed rather than actually dialing out.
      return {
        ...inertBackendMembers(),
        spawn: vi.fn().mockResolvedValue({}),
        liveStatus: vi.fn().mockResolvedValue({
          [String(workerSessionId)]: fakeInfo({ lastTurnEndedAt: Date.now() }),
        }),
        liveness: vi.fn().mockResolvedValue({}),
        restoreInfo: vi.fn().mockResolvedValue({}),
        cwdExists: vi.fn().mockResolvedValue(true),
        compareWorktreePaths: vi.fn().mockResolvedValue([]),
        terminate: vi.fn().mockResolvedValue(undefined),
        getScrollback: vi.fn().mockResolvedValue(Buffer.alloc(0)),
        getRenderedScrollback: vi.fn().mockResolvedValue(""),
        getTranscript: vi.fn().mockResolvedValue({ ok: false, status: 404, error: "not running" }),
        getUsage: vi.fn().mockResolvedValue({ ok: false, error: "no transcript" }),
        getSubagentTranscript: vi
          .fn()
          .mockResolvedValue({ ok: false, status: 404, error: "not running" }),
        uploadImage: vi.fn().mockResolvedValue({ path: "/remote/upload" }),
        resolveReviewGate: vi.fn().mockResolvedValue(false),
        acknowledgeAttention: vi.fn().mockResolvedValue(true),
        prompt: vi.fn().mockResolvedValue({ ok: true, outputOffset: 0 }),
        waitOutput: vi.fn().mockResolvedValue({ notRunning: true }),
        interrupt: vi.fn().mockResolvedValue({ ok: true }),
        createWorktree: vi.fn().mockResolvedValue(null),
        checkoutBranchWorktree: vi.fn().mockResolvedValue(null),
        resumeTaskWorktree: vi.fn().mockResolvedValue(null),
        stashSeed: vi.fn().mockResolvedValue(undefined),
        resolvePendingPromote: vi.fn().mockResolvedValue(false),
        removeWorktreeIfClean: vi.fn().mockResolvedValue({ removed: false, reason: "not-a-repo" }),
        pruneWorktrees: vi.fn().mockResolvedValue({ removed: [], skipped: [] }),
        clearOrphanedTaskWorktree: vi.fn().mockResolvedValue({ cleared: true }),
      };
    }

    // resolveBackend answers with the fake remote backend.
    async function stubRemoteBackend(workerSessionId: number) {
      const sessionBackendModule = await import("../../src/services/session-backend.js");
      return vi
        .spyOn(sessionBackendModule, "resolveBackend")
        .mockReturnValue(buildFakeRemoteBackend(workerSessionId));
    }

    async function seedRemoteInProgressTask(app: TestApp, name: string) {
      const host = await seedHostResponse(app, {
        name: `Remote-${name}`,
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      const hostId = host.json().id as string;
      const project = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          allowDuplicate: true,
          name: `p-remote-gate-${name}`,
          cwd: `/remote/project-${name}`,
          hostId,
        },
      });
      const projectId = project.json().id;
      const [workerSession] = app.db
        .insert(sessions)
        .values({ projectId, command: "bash", status: "active" })
        .returning()
        .all();
      const [row] = app.db
        .insert(tasks)
        .values({
          projectId,
          title: "t",
          status: "in_progress",
          sessionId: workerSession.id,
          claimedAt: new Date(),
          startedAt: new Date(),
          worktreePath: `/remote/project-${name}`,
          branchName: "mullion/task-999",
          baseSha: BASE_SHA,
        })
        .returning()
        .all();
      return { hostId, workerSession, taskRow: row, worktreePath: `/remote/project-${name}` };
    }

    it.each(["reachable", "unreachable"])(
      "preserves a budget failure on a %s worker host",
      async (host) => {
        const app = await openApp();
        const { hostId, workerSession, taskRow, worktreePath } = await seedRemoteInProgressTask(
          app,
          host,
        );
        await setTask(app, taskRow.id, { claimedAt: new Date(Date.now() - 130 * 60_000) });
        app.db
          .update(projects)
          .set({ pushTaskBranchOnFailure: true })
          .where(eq(projects.id, taskRow.projectId))
          .run();
        const backend = buildFakeRemoteBackend(workerSession.id);
        backend.liveStatus.mockResolvedValue({
          [String(workerSession.id)]: fakeInfo({ agentTurnInFlight: true }),
        });
        vi.spyOn(
          await import("../../src/services/session-backend.js"),
          "resolveBackend",
        ).mockReturnValue(backend);
        mockResolveHostGitStatus.mockResolvedValue(
          host === "reachable"
            ? gitStatus("123abcd", true)
            : {
                ok: false,
                reason: "unreachable",
                detail: "Worker host disconnected",
              },
        );
        reconcilerMocks.mockResolveRepoRef.mockResolvedValue({ owner: "acme", repo: "widgets" });
        reconcilerMocks.mockResolveGitHubToken.mockResolvedValue("test-token");
        vi.spyOn(
          await import("../../src/services/task-workflow-gate.js"),
          "evaluateWorkflowGate",
        ).mockResolvedValue({ kind: "clear" });
        const push = vi
          .spyOn(await import("../../src/services/host-git.js"), "pushHostBranch")
          .mockResolvedValue({ ok: true, value: { ok: true } });

        await reconcileTasks(app);

        const row = await getTask(app, taskRow.id);
        expect(row.status).toBe("failed");
        if (host === "reachable") {
          expectWipSalvage(app, hostId, worktreePath);
          expect(push.mock.calls[0].slice(1)).toEqual([
            hostId,
            worktreePath,
            taskRow.branchName,
            "test-token",
          ]);
          expect(push).toHaveBeenCalledBefore(backend.terminate);
        } else {
          expect(mockCommitHostWipChanges).not.toHaveBeenCalled();
          expect(push).not.toHaveBeenCalled();
          expect(row.githubSyncError).toContain("Worker host disconnected");
        }
      },
    );

    // HEAD still at baseSha — would trigger the no-commits failure, same as
    // the local-host tests above, now that the gate isn't skipped. The second
    // case mirrors the local "still fails...when the WIP salvage commit
    // itself fails" test: commitHostWipChanges resolves ok: true (the
    // capability probe succeeded — this host DOES support the route), but
    // value.error is set (a real salvage failure on that host, e.g. a lock
    // file or an isSafeAbsolutePath rejection). This is NOT the fail-open
    // case — ok: true means the CAS still proceeds, same as it always has for
    // a local host with a failed salvage.
    for (const [title, name, salvage] of [
      [
        "fails, salvages the WIP commit, and terminates the session for a remote-hosted task whose commit-wip capability works",
        "works",
        { ok: true, value: { committed: true } },
      ],
      [
        "still fails the task (best-effort posture) for a remote-hosted task whose WIP salvage commit itself fails",
        "salvage-error",
        { ok: true, value: { committed: false, error: "git add -u failed" } },
      ],
    ] as const) {
      it(title, async () => {
        const app = await openApp();
        const { hostId, workerSession, taskRow, worktreePath } = await seedRemoteInProgressTask(
          app,
          name,
        );
        await stubRemoteBackend(workerSession.id);
        mockResolveHostGitStatus.mockResolvedValue(gitStatus("0000000", true));
        mockCommitHostWipChanges.mockResolvedValue(salvage);

        await reconcileTasks(app);

        const updated = await getTask(app, taskRow.id);
        expect(updated.status).toBe("failed");
        expect(updated.failureReason).toContain("no commits");
        expect(mockResolveHostGitStatus).toHaveBeenCalled();
        // toBe, not toHaveBeenCalledWith(app, ...) — see the matching comment
        // on the local-host test above (the real `app`'s `listeningOrigin`
        // getter throws under a structural equality check on an app that was
        // never actually .listen()ed).
        expectWipSalvage(app, hostId, worktreePath);
        expect(sessionById(app, workerSession.id).status).toBe("killed");
      });
    }

    // Fails open here means failReviewingGate returns WITHOUT touching the
    // task's status at all (no CAS to "failed") — not the old pre-#1100
    // posture of blindly promoting straight to "reviewing" without ever
    // checking git status. checkReviewingGate now genuinely determines
    // there are no commits past base (resolveHostGitStatus succeeds), so
    // silently promoting to "reviewing" here would reintroduce the exact
    // #722 zero-diff-PR bug for a remote host; leaving the task
    // "in_progress" is what lets it get re-evaluated (and either recover or
    // still be retried by a human) once the host issue clears, without ever
    // being permanently stuck in "failed" behind a dirty, un-salvageable
    // worktree.
    it.each(["unsupported", "unreachable"] as const)(
      'leaves the task in_progress (fails open, no CAS) for a remote-hosted task whose commit-wip capability probe reports "%s"',
      async (reason) => {
        const app = await openApp();
        const { workerSession, taskRow } = await seedRemoteInProgressTask(app, reason);

        await stubRemoteBackend(workerSession.id);
        // Would trigger the no-commits failure path (HEAD still at
        // baseSha) — the salvage probe result below is what decides
        // whether that path can actually run to completion.
        mockResolveHostGitStatus.mockResolvedValue(gitStatus("0000000", true));
        mockCommitHostWipChanges.mockResolvedValue(
          reason === "unsupported"
            ? { ok: false, reason: "unsupported" }
            : { ok: false, reason: "unreachable", detail: "connect ECONNREFUSED" },
        );

        await reconcileTasks(app);

        const updated = await getTask(app, taskRow.id);
        expect(updated.status).toBe("in_progress");
        expect(updated.failureReason).toBeNull();
        // The session stays alive — fail-open means failReviewingGate never
        // reached its CAS/kill/sync steps at all.
        expect(sessionById(app, workerSession.id).status).toBe("active");
      },
    );

    // The former "applies the same no-commits gate on the claimed ->
    // reviewing edge" sibling of this describe block was deleted (task-claim
    // queueing, rate-limit-storm fix) — that edge no longer exists this
    // block's own in_progress-based no-commits-gate coverage above
    // ("still fails the task... when the WIP salvage commit itself fails")
    // already exercises the identical assertion via the one edge that
    // remains.

    // RC5 — the reject snap-back: derived.status === "finished" is a LATCH
    // on lastTurnEndedAt, not an edge. A task rejected back to "in_progress"
    // whose worker session is still alive keeps its OLD, pre-reject latch —
    // without this guard, the very next tick would re-derive "finished" and
    // snap it straight back to "reviewing" before a human ever gets a
    // chance to type feedback into the terminal.
    it("does not snap an in_progress task back to reviewing when the finish latch predates this claim spell (reject snap-back)", async () => {
      const app = await openApp();
      const claimedAt = new Date();
      const { taskId } = await createSessionAndTask(app, "in_progress", claimedAt);
      const staleLastTurnEndedAt = claimedAt.getTime() - 60_000;
      mockSessionInfo(app, () => ({ lastTurnEndedAt: staleLastTurnEndedAt }));

      await reconcileTasks(app);
      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("in_progress");
      expect(mockOpenDraftPRForTask).not.toHaveBeenCalled();
    });

    it("advances normally once the finish signal postdates the claim spell", async () => {
      const app = await openApp();
      const claimedAt = new Date();
      const { taskId } = await createSessionAndTask(app, "in_progress", claimedAt);
      mockSessionInfo(app, () => ({ lastTurnEndedAt: Date.now() }));

      await reconcileTasks(app);

      expect((await getTask(app, taskId)).status).toBe("reviewing");
    });
  });
});

// The reconciler's own failure path for a stalled worker: the reason it
// writes, and budget-before-stall ordering. The nudge decisions themselves
// are task-nudge.ts's (test/services/task-nudge-worker.test.ts).
describe("reconcileTasks — stalled in-flight worker nudge & early fail", () => {
  setupReconcilerTestLifecycle("task-reconciler-stall-fail");

  // A worker claimed `claimedMinAgo` back, one stall nudge past its grace,
  // whose live info reads `info()`; and the transitions the tick records.
  async function nudgedWorker(
    claimedMinAgo: number,
    info: (nudgedAt: number) => Record<string, unknown>,
  ) {
    const app = await openApp();
    const terminateSpy = vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
    const transitions: Array<{ taskId: number; to: string; via: string }> = [];
    registerTaskTransitionListener((_app, p) => {
      transitions.push({ taskId: p.taskId, to: p.to, via: p.via });
    });
    const { taskId, sessionId } = await createSessionAndTask(app, "in_progress");
    const nudgedAt = new Date(Date.now() - (NUDGE_TURN_GRACE_MS + 60_000));
    await setTask(app, taskId, {
      claimedAt: new Date(Date.now() - claimedMinAgo * 60_000),
      nudgeCount: 1,
      lastNudgedAt: nudgedAt,
      lastStallNudgedAt: nudgedAt,
    });
    mockSessionInfo(app, () => info(nudgedAt.getTime()));
    const prompt = vi.spyOn(reseedModule, "promptLiveTaskWorker");
    await reconcileTasks(app);
    return {
      app,
      taskId,
      sessionId,
      terminateSpy,
      transitions,
      prompt,
      row: await getTask(app, taskId),
    };
  }

  it("fails the task with worker-stalled when still silent NUDGE_TURN_GRACE_MS after the nudge (including nudge echo)", async () => {
    const { app, taskId, sessionId, terminateSpy, transitions, prompt, row } = await nudgedWorker(
      70,
      // The nudge's own echo is the last output.
      (nudgedAt) => ({
        agentTurnInFlight: true,
        lastTurnEndedAt: null,
        lastActivityAt: nudgedAt + 1_000,
      }),
    );
    expect(row.status).toBe("failed");
    expect(row.failureReason).toMatch(/^worker stalled: no output for \d+ minutes$/);
    expect(prompt).not.toHaveBeenCalled();
    expect(terminateSpy).toHaveBeenCalledWith(String(sessionId));
    expect(sessionById(app, sessionId).status).toBe("killed");
    expect(transitions).toContainEqual({ taskId, to: "failed", via: "worker-stalled" });
  });

  it.each([
    { enabled: false, refusal: null },
    { enabled: true, refusal: null },
    { enabled: true, refusal: "remote rejected the push" },
  ])(
    "preserves budget-exceeded work with setting $enabled and refusal $refusal",
    async ({ enabled, refusal }) => {
      const app = await openApp();
      const expired = new Date(Date.now() - 130 * 60_000);
      const { taskId, sessionId } = await createSessionAndTaskWithBase(app, "in_progress", expired);
      const { projectId } = await getTask(app, taskId);
      expect(
        app.db.select().from(projects).where(eq(projects.id, projectId)).get()
          ?.pushTaskBranchOnFailure,
      ).toBe(false);
      if (enabled) {
        const updated = await app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}`,
          payload: { pushTaskBranchOnFailure: true },
        });
        expect(updated.statusCode).toBe(200);
        expect(updated.json().pushTaskBranchOnFailure).toBe(true);
      }
      const terminate = vi.spyOn(app.pty, "terminate").mockResolvedValue(undefined);
      mockSessionInfo(app, () => ({ agentTurnInFlight: true }));
      mockResolveHostGitStatus.mockResolvedValue(gitStatus("123abcd", false));
      mockCommitHostWipChanges.mockResolvedValue({ ok: true, value: { committed: true } });
      reconcilerMocks.mockResolveRepoRef.mockResolvedValue({ owner: "acme", repo: "widgets" });
      reconcilerMocks.mockResolveGitHubToken.mockResolvedValue("test-token");
      vi.spyOn(
        await import("../../src/services/task-workflow-gate.js"),
        "evaluateWorkflowGate",
      ).mockResolvedValue({ kind: "clear" });
      const push = vi
        .spyOn(await import("../../src/services/git-push.js"), "pushBranch")
        .mockResolvedValue(refusal ? { ok: false, detail: refusal } : { ok: true });

      await reconcileTasks(app);

      const row = await getTask(app, taskId);
      expect(row.status).toBe("failed");
      expect(row.failureReason).toContain("budget exceeded");
      expect(row.githubSyncError).toBe(
        refusal && `Could not preserve the task branch on origin: ${refusal}`,
      );
      expect(terminate).toHaveBeenCalledWith(String(sessionId));
      if (enabled) {
        expect(mockCommitHostWipChanges.mock.calls[0].slice(1, 3)).toEqual([
          "local",
          "/tmp/mullion-task-worktree",
        ]);
        expect(push).toHaveBeenCalledWith(
          "/tmp/mullion-task-worktree",
          "mullion/task-999",
          "test-token",
        );
        expect(mockCommitHostWipChanges).toHaveBeenCalledBefore(push);
        expect(push).toHaveBeenCalledBefore(terminate);
      } else {
        expect(mockCommitHostWipChanges).not.toHaveBeenCalled();
        expect(push).not.toHaveBeenCalled();
      }
    },
  );

  it("fires only budget-exceeded (not worker-stalled) when both budget and stall are past due", async () => {
    const { taskId, transitions, row } = await nudgedWorker(130, () => ({
      agentTurnInFlight: false,
      lastTurnEndedAt: null,
      lastActivityAt: Date.now() - (WORKER_STALL_MS + NUDGE_TURN_GRACE_MS + 60_000),
    }));
    expect(row.status).toBe("failed");
    expect(row.failureReason).toContain("budget exceeded");
    expect(transitions.filter((t) => t.taskId === taskId)).toEqual([
      { taskId, to: "failed", via: "budget-exceeded" },
    ]);
  });
});
