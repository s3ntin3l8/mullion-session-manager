// #4285 — an auto-rebase attempt a host outage or GitHub's rate limit
// interrupted is not counted (src/services/task-rebase-outage.ts). Driven
// through the reconcile tick.
import { describe, it, expect, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  reconcilerMocks,
  mockPushDeliveryFactory,
  mockHermesIntegrationFactory,
  mockHermesTaskReviewFactory,
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  mockTaskReseedFactory,
  mockHostGitFactory,
  mockGitWorktreeFactory,
  mockGithubIntegrationFactory,
  mockGithubWriteFactory,
  mockGithubFactory,
  setupReconcilerTestLifecycle,
  inertBackendMembers,
  fakeInfo,
  mockPr,
  openApp,
  closeOpenApps,
  setTask,
  type TestApp,
} from "../helpers/task-reconciler-harness.js";
import { seedHostResponse } from "../helpers/hosts.js";

vi.mock("../../src/services/push-delivery.js", (io) => mockPushDeliveryFactory(io));
vi.mock("../../src/services/hermes-integration.js", (io) => mockHermesIntegrationFactory(io));
vi.mock("../../src/services/hermes-task-review.js", (io) => mockHermesTaskReviewFactory(io));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", (io) => mockTaskPromoteFactory(io));
vi.mock("../../src/services/task-reseed.js", (io) => mockTaskReseedFactory(io));
vi.mock("../../src/services/host-git.js", (io) => mockHostGitFactory(io));
vi.mock("../../src/services/git-worktree.js", (io) => mockGitWorktreeFactory(io));
vi.mock("../../src/services/github-integration.js", (io) => mockGithubIntegrationFactory(io));
vi.mock("../../src/services/github-write.js", (io) => mockGithubWriteFactory(io));
vi.mock("../../src/services/github.js", (io) => mockGithubFactory(io));

const { reconcileTasks, resetMergeBackoff } = await import("../../src/services/task-reconciler.js");
const { resetRebasePushState } = await import("../../src/services/task-rebase-push.js");
const { attemptAutoRebase, MAX_REBASE_ATTEMPTS, REBASE_ATTEMPT_STALE_MS } =
  await import("../../src/services/task-auto-rebase.js");
const { MAX_RAPID_REBASE_ABORTS } = await import("../../src/services/worker-rapid-exit.js");
const { GitHubRateLimitError, recordGitHubRateLimit, resetGitHubRateLimitForTests } =
  await import("../../src/services/github-fetch.js");
const { HostUnreachableError } = await import("../../src/services/remote-host-errors.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const clientCacheModule = await import("../../src/services/remote-host-client-cache.js");
const lifecycle = await import("../../src/services/session-lifecycle.js");
const { isTaskBusy } = await import("../../src/services/task-slow-work.js");
const { tasks, sessions, projects } = await import("../../src/db/schema.js");

const { mockResolveRepoRef, mockResolveGitHubToken, mockGetPullRequestByNumber } = reconcilerMocks;

const WORKTREE = "/tmp/.mullion-worktrees/mullion-task-x";

describe("reconcileTasks — an auto-rebase attempt an outage interrupted (#4285)", () => {
  setupReconcilerTestLifecycle("task-auto-rebase-outage");

  const conflicting = (headSha = "sha-head") =>
    mockPr({ headSha, mergeable: false, mergeableState: "dirty" });
  const rateLimit = () => new GitHubRateLimitError("GitHub rate limit", 429, 60_000);

  /** A done, conflicting task with a rebase attempt spawned five minutes ago. */
  async function rebaseTask(
    values: Partial<typeof tasks.$inferInsert> = {},
    opts: { remote?: boolean; status?: "done" | "reviewing" } = {},
  ) {
    resetGitHubRateLimitForTests();
    resetRebasePushState();
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    reconcilerMocks.mockResumeTaskWorktree.mockResolvedValue({
      path: WORKTREE,
      branch: "mullion/task-x",
    });
    mockGetPullRequestByNumber.mockReset().mockResolvedValue(conflicting());
    const app = await openApp();
    const projectId = (
      await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, createDir: true, name: "outage", cwd: "/tmp" },
      })
    ).json().id as number;
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { autoApprove: true },
    });
    const host = { down: false, info: null as ReturnType<typeof fakeInfo> | null };
    let hostId: string | undefined;
    let remote: { resumeTaskWorktree: ReturnType<typeof vi.fn> } | undefined;
    if (opts.remote) {
      hostId = (
        await seedHostResponse(app, { name: "Remote", baseUrl: "http://127.0.0.1:1", token: "t" })
      ).json().id as string;
      app.db
        .update(projects)
        .set({ hostCwds: JSON.stringify({ [hostId]: "/remote/proj" }) })
        .where(eq(projects.id, projectId))
        .run();
      const reach = () => {
        if (host.down) throw new HostUnreachableError(hostId!, new Error("channel timed out"));
      };
      const fake = {
        ...inertBackendMembers(),
        liveStatus: vi.fn(async (ids: string[]) => {
          reach();
          return Object.fromEntries(ids.map((id) => [id, host.info ?? fakeInfo({})]));
        }),
        terminate: vi.fn(async () => reach()),
        resumeTaskWorktree: vi.fn(async () => ({ path: WORKTREE, branch: "mullion/task-x" })),
      };
      remote = fake;
      const real = sessionBackendModule.resolveBackend;
      vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation((a, id) =>
        id === hostId ? (fake as never) : real(a, id),
      );
      vi.spyOn(clientCacheModule, "getRemoteHostClient").mockReturnValue({
        probe: async () => (host.down ? "down" : "ok"),
      } as never);
    } else {
      vi.spyOn(app.pty, "get").mockImplementation(
        () => ({ toInfo: () => host.info ?? fakeInfo({}) }) as never,
      );
    }
    const addSession = () =>
      app.db
        .insert(sessions)
        .values({
          projectId,
          command: "claude",
          cwd: "/tmp",
          status: "active",
          ...(hostId ? { hostId } : {}),
        })
        .returning()
        .get();
    const session = addSession();
    const next = addSession();
    const create = vi
      .spyOn(lifecycle, "createSessionRecord")
      .mockResolvedValue({ ok: true, row: { id: next.id }, initialPromptApplied: true } as never);
    const task = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "conflicted",
        status: opts.status ?? "done",
        claimedAt: new Date(),
        completedAt: new Date(),
        prNumber: 9,
        prUrl: "https://github.com/o/r/pull/9",
        mergeRequestedAt: opts.status === "reviewing" ? null : new Date(),
        branchName: "mullion/task-x",
        agentCommand: "claude",
        sessionId: session.id,
        rebaseAttempts: 1,
        rebaseStartedAt: ago(5 * 60_000),
        rebaseSpawnHeadSha: "sha-head",
        ...values,
      })
      .returning()
      .get();
    return { app, task, host, create, remote };
  }

  /** A second-precision stamp, as the column stores it. */
  function ago(ms: number): Date {
    return new Date(Math.floor((Date.now() - ms) / 1000) * 1000);
  }

  const row = (app: TestApp, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
  const tick = async (app: TestApp) => {
    const ids = () => app.db.select({ id: tasks.id }).from(tasks).all();
    for (const t of ids()) resetMergeBackoff(t.id);
    await reconcileTasks(app);
    // A slow step goes on after the tick returns.
    for (const t of ids()) {
      await vi.waitFor(() => expect(isTaskBusy(t.id)).toBe(false), { timeout: 10_000 });
    }
  };
  const expire = (app: TestApp, id: number) =>
    setTask(app, id, { rebaseStartedAt: ago(REBASE_ATTEMPT_STALE_MS + 60_000) });

  it("gives back an attempt whose host was unreachable, and spawns once it is back", async () => {
    const { app, task, host, create } = await rebaseTask({}, { remote: true });
    host.down = true;
    await tick(app);
    expect(row(app, task.id).rebaseInterruptedBy).toBe("host-unreachable");
    expect(row(app, task.id).rebaseAttempts).toBe(1);

    await expire(app, task.id);
    await tick(app);
    let now = row(app, task.id);
    expect(now.rebaseAttempts).toBe(0);
    expect(now.rebaseAbortedAttempts).toBe(1);
    expect(now.rebaseInterruptedBy).toBeNull();
    expect(now.mergeError).toContain("waiting: the worker's host is unreachable");
    expect(create).not.toHaveBeenCalled();

    host.down = false;
    await tick(app);
    now = row(app, task.id);
    expect(create).toHaveBeenCalledOnce();
    expect(now.rebaseAttempts).toBe(1);
    expect(now.rebaseAbortedAttempts).toBe(1);
  });

  it("waits when the host does not answer the worktree resume (#4442)", async () => {
    const { app, task, create, remote } = await rebaseTask(
      { rebaseStartedAt: null, reviewSessionId: null, reviewRunId: "run-1" },
      { remote: true },
    );
    remote!.resumeTaskWorktree.mockRejectedValue(
      new HostUnreachableError("remote", new Error("channel timed out")),
    );
    await tick(app);
    const now = row(app, task.id);
    expect(now.reviewRunId).toBeNull();
    expect(now.mergeError).toContain("the host did not answer");
    expect(now.rebaseAttempts).toBe(task.rebaseAttempts);
    expect(create).not.toHaveBeenCalled();
  });

  it("records an unreadable worktree on a host that is down", async () => {
    const { app, task, host } = await rebaseTask({ worktreePath: "/remote/wt" }, { remote: true });
    host.down = true;
    host.info = fakeInfo({});
    await tick(app);
    expect(row(app, task.id).rebaseInterruptedBy).toBe("host-unreachable");
  });

  it("gives back an attempt GitHub's rate limit interrupted", async () => {
    const { app, task, create } = await rebaseTask();
    recordGitHubRateLimit("Bearer tok", Date.now() + 60_000, "core");
    mockGetPullRequestByNumber.mockRejectedValue(rateLimit());
    await tick(app);
    expect(row(app, task.id).rebaseInterruptedBy).toBe("github-rate-limit");

    await expire(app, task.id);
    resetGitHubRateLimitForTests();
    mockGetPullRequestByNumber.mockResolvedValue(conflicting());
    await tick(app);
    const now = row(app, task.id);
    expect(create).toHaveBeenCalledOnce();
    expect(now.rebaseAttempts).toBe(1);
    expect(now.rebaseAbortedAttempts).toBe(1);
    expect(now.rebaseInterruptedBy).toBeNull();
  });

  // The tick's own sweeps skip a paused repository; the other callers of
  // attemptAutoRebase need not have, so the gate is asked directly.
  it("does not spawn while GitHub's rate limit is in effect", async () => {
    const { app, task, create } = await rebaseTask({
      rebaseAttempts: 0,
      rebaseStartedAt: null,
      rebaseSpawnHeadSha: null,
    });
    recordGitHubRateLimit("Bearer tok", Date.now() + 60_000, "core");
    const project = app.db.select().from(projects).where(eq(projects.id, task.projectId)).get()!;
    await expect(attemptAutoRebase(app, row(app, task.id), project, "main")).resolves.toBe(
      "waiting",
    );
    expect(create).not.toHaveBeenCalled();
    expect(row(app, task.id).mergeError).toContain("waiting: GitHub's rate limit is in effect");
    resetGitHubRateLimitForTests();
  });

  it("keeps the record across a restart", async () => {
    const { app, task } = await rebaseTask({ rebaseAttempts: MAX_REBASE_ATTEMPTS });
    recordGitHubRateLimit("Bearer tok", Date.now() + 60_000, "core");
    await tick(app);
    resetGitHubRateLimitForTests();
    resetRebasePushState();
    await expire(app, task.id);
    await closeOpenApps();

    const restarted = await openApp();
    vi.mocked(lifecycle.createSessionRecord).mockResolvedValue({
      ok: false,
      reason: "spawn-failed",
    } as never);
    await tick(restarted);
    const now = row(restarted, task.id);
    expect(now.rebaseAbortedAttempts).toBe(1);
    expect(now.needsHumanReason).not.toBe("rebase-exhausted");
  });

  it("gives back the last attempt of two interrupted ones", async () => {
    const { app, task, create } = await rebaseTask({
      rebaseAttempts: MAX_REBASE_ATTEMPTS,
      rebaseAbortedAttempts: 1,
      rebaseInterruptedBy: "host-unreachable",
    });
    await expire(app, task.id);
    await tick(app);
    const now = row(app, task.id);
    expect(now.needsHumanReason).toBeNull();
    expect(create).toHaveBeenCalledOnce();
    expect(now.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS);
    expect(now.rebaseAbortedAttempts).toBe(2);
  });

  it("gives back a finished attempt still inside its window", async () => {
    const { app, task, host, create } = await rebaseTask({
      rebaseInterruptedBy: "github-rate-limit",
    });
    host.info = fakeInfo({ workFinishedAt: Date.now() });
    await tick(app);
    expect(row(app, task.id).rebaseAbortedAttempts).toBe(1);
    expect(create).toHaveBeenCalledOnce();
    expect(row(app, task.id).rebaseAttempts).toBe(1);
  });

  it("counts an attempt no outage interrupted", async () => {
    const { app, task, create } = await rebaseTask();
    await expire(app, task.id);
    await tick(app);
    expect(create).toHaveBeenCalledOnce();
    expect(row(app, task.id).rebaseAttempts).toBe(2);
    expect(row(app, task.id).rebaseAbortedAttempts).toBe(0);
  });

  it("gives nothing back when the pull request head moved", async () => {
    const { app, task } = await rebaseTask({
      rebaseAttempts: MAX_REBASE_ATTEMPTS,
      rebaseInterruptedBy: "host-unreachable",
      rebaseSpawnHeadSha: "sha-before",
    });
    await expire(app, task.id);
    await tick(app);
    const now = row(app, task.id);
    expect(now.rebaseAbortedAttempts).toBe(0);
    expect(now.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS);
    expect(now.rebaseInterruptedBy).toBeNull();
    expect(now.needsHumanReason).toBe("rebase-exhausted");
    expect(now.mergeError).not.toContain("interrupted");
  });

  it("parks the task once the give-backs are spent, naming the outage", async () => {
    const { app, task, create } = await rebaseTask({
      rebaseAbortedAttempts: MAX_RAPID_REBASE_ABORTS - 1,
      rebaseInterruptedBy: "host-unreachable",
    });
    await expire(app, task.id);
    await tick(app);
    await tick(app);
    const now = row(app, task.id);
    expect(create).not.toHaveBeenCalled();
    expect(now.rebaseAbortedAttempts).toBe(MAX_RAPID_REBASE_ABORTS);
    expect(now.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS);
    expect(now.needsHumanReason).toBe("rebase-exhausted");
    expect(now.mergeError).toContain("the worker's host was unreachable");
  });

  it.each(["done", "reviewing"] as const)(
    "waits for a readable pull request head before counting (%s)",
    async (status) => {
      const { app, task, create } = await rebaseTask(
        {
          rebaseAttempts: MAX_REBASE_ATTEMPTS,
          rebaseInterruptedBy: "host-unreachable",
          lastReviewVerdict: "clean",
        },
        { status },
      );
      await expire(app, task.id);
      // The merge sweep reads the PR first; only the judge's read fails.
      mockGetPullRequestByNumber
        .mockResolvedValueOnce(conflicting())
        .mockRejectedValue(new Error("boom"));
      await tick(app);
      const now = row(app, task.id);
      expect(create).not.toHaveBeenCalled();
      expect(now.rebaseAttempts).toBe(MAX_REBASE_ATTEMPTS);
      expect(now.rebaseInterruptedBy).toBe("host-unreachable");
      expect(now.needsHumanReason).not.toBe("rebase-exhausted");
    },
  );
});
