// pushFinishedRebases (#2143): a rebase worker that ended its turn without
// calling `mullion task push` still gets its rebased branch pushed, through the
// gated openDraftPRForTask, and never while the rebase is half-finished.
import { ne } from "drizzle-orm";
import { tasks } from "../../src/db/schema.js";
import { describe, it, expect, vi, beforeAll, afterAll, afterEach, beforeEach } from "vitest";
import {
  closeOpenApps,
  mockChildProcessFactory,
  mockNodePtyFactory,
  mockSessionInfo,
  setTask,
} from "../helpers/task-reconciler-harness.js";
import { rebaseFixture } from "../helpers/task-rebase-fixture.js";

const m = vi.hoisted(() => ({
  repo: vi.fn(),
  token: vi.fn(),
  getPr: vi.fn(),
  resume: vi.fn(),
  push: vi.fn(),
  prompt: vi.fn(),
  sha: vi.fn(),
  inProgress: vi.fn(),
  paused: vi.fn(),
}));

vi.mock("../../src/services/github-project-pause.js", () => ({
  isProjectGitHubPaused: m.paused,
}));
vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveRepoRef: m.repo,
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: m.token,
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPullRequestByNumber: m.getPr,
}));
vi.mock("../../src/services/git-worktree.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resumeTaskWorktree: m.resume,
}));
vi.mock("../../src/services/task-promote.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  openDraftPRForTask: m.push,
}));
vi.mock("../../src/services/task-reseed.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  promptLiveTaskWorker: m.prompt,
}));
vi.mock("../../src/services/git-refs.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveCommitSha: m.sha,
}));
vi.mock("../../src/services/git-branch-ops.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  operationInProgress: m.inProgress,
}));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

const { closeDb } = await import("../../src/db/client.js");
const { pushFinishedRebases, resetRebasePushState } =
  await import("../../src/services/task-rebase-push.js");
await import("../../src/app.js");
const { holdHost, releaseHost } = await import("../../src/services/host-holds.js");
const { LOCAL_HOST_ID } = await import("../../src/services/host-registry.js");

beforeAll(() => vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true"));
afterAll(() => {
  closeDb();
  vi.unstubAllEnvs();
});
beforeEach(() => {
  resetRebasePushState();
  m.push.mockReset().mockResolvedValue({ ok: true, prUrl: "u", prNumber: 9 });
  m.prompt.mockReset().mockResolvedValue("typed");
  m.sha.mockReset().mockImplementation(async () => "sha-new");
  m.inProgress.mockReset().mockResolvedValue(false);
  m.paused.mockReset().mockResolvedValue(false);
});
afterEach(async () => {
  await closeOpenApps();
  vi.restoreAllMocks();
});

const { getTask, rebaseTask } = rebaseFixture({
  repo: m.repo,
  token: m.token,
  getPr: m.getPr,
  resume: m.resume,
});

async function setup(name: string, ranMs = 60_000) {
  const { app, task } = await rebaseTask(name, { ranMs });
  // The DB is shared per file: only this test's task may be swept.
  app.db.delete(tasks).where(ne(tasks.id, task.id)).run();
  await setTask(app, task.id, { worktreePath: "/tmp/wt-x" });
  return { app, task };
}

describe("pushFinishedRebases", () => {
  it("pushes a finished worker whose head moved, through the gated path", async () => {
    const { app, task } = await setup("p-rp-ok");
    await pushFinishedRebases(app);
    expect(m.push).toHaveBeenCalledTimes(1);
    expect(m.push.mock.calls[0]![1]).toMatchObject({ id: task.id });
    // Settled: the next tick does not push again.
    await pushFinishedRebases(app);
    expect(m.push).toHaveBeenCalledTimes(1);
  });

  it("reads and pushes nothing while GitHub is paused, and pushes after", async () => {
    const { app, task } = await setup("p-rp-paused");
    m.paused.mockResolvedValue(true);
    await pushFinishedRebases(app);
    expect(m.sha).not.toHaveBeenCalled();
    expect(m.push).not.toHaveBeenCalled();
    expect(getTask(app, task.id).rebaseInterruptedBy).toBe("github-rate-limit");
    m.paused.mockResolvedValue(false);
    await pushFinishedRebases(app);
    expect(m.push).toHaveBeenCalledTimes(1);
  });

  it("pushes a late attempt on the first tick after the GitHub pause lifts", async () => {
    const { app, task } = await setup("p-rp-paused-late", 24 * 60 * 60_000);
    m.paused.mockResolvedValue(true);
    await pushFinishedRebases(app);
    m.paused.mockResolvedValue(false);
    await pushFinishedRebases(app);
    expect(m.push).toHaveBeenCalledTimes(1);
    expect(m.push.mock.calls[0]![1]).toMatchObject({ id: task.id });
  });

  it("leaves the push for after the release while the host is held", async () => {
    const { app } = await setup("p-rp-held");
    holdHost(LOCAL_HOST_ID, "box");
    try {
      await pushFinishedRebases(app);
      expect(m.push).not.toHaveBeenCalled();
    } finally {
      releaseHost(LOCAL_HOST_ID);
    }
    await pushFinishedRebases(app);
    expect(m.push).toHaveBeenCalledTimes(1);
  });

  it("does not push when the PR already carries the head", async () => {
    const { app } = await setup("p-rp-already");
    m.getPr.mockResolvedValue({ headSha: "sha-new", mergeable: true, mergeableState: "clean" });
    await pushFinishedRebases(app);
    expect(m.push).not.toHaveBeenCalled();
  });

  it("does not push a detached HEAD", async () => {
    const { app } = await setup("p-rp-detached");
    m.sha.mockImplementation(async (_c: string, ref: string) =>
      ref === "HEAD" ? "sha-mid" : "sha-new",
    );
    await pushFinishedRebases(app);
    expect(m.push).not.toHaveBeenCalled();
  });

  it("does not push while a rebase or merge is in progress", async () => {
    const { app } = await setup("p-rp-midrebase");
    m.inProgress.mockResolvedValue(true);
    await pushFinishedRebases(app);
    expect(m.push).not.toHaveBeenCalled();
  });

  it("does not push a head that has not moved off the spawn head", async () => {
    const { app } = await setup("p-rp-unmoved");
    m.sha.mockResolvedValue("sha-head");
    await pushFinishedRebases(app);
    expect(m.push).not.toHaveBeenCalled();
  });

  it("does not push an unfinished worker", async () => {
    const { app } = await setup("p-rp-unfinished");
    mockSessionInfo(app, { lastTurnEndedAt: null, workFinishedAt: null });
    await pushFinishedRebases(app);
    expect(m.push).not.toHaveBeenCalled();
  });

  it("prompts the session once when the push fails, and not again", async () => {
    const { app, task } = await setup("p-rp-failed");
    m.push.mockResolvedValue({ ok: false, reason: "push-failed", detail: "stale info" });
    await pushFinishedRebases(app);
    expect(m.prompt).toHaveBeenCalledTimes(1);
    expect(m.prompt.mock.calls[0]![2]).toBe(
      "Mullion's push of your rebase failed: stale info; fix it, then run `mullion task push`",
    );
    // The worker finishes again, the push fails again: recorded, not re-prompted.
    mockSessionInfo(app, { workFinishedAt: Date.now() + 1000 });
    await pushFinishedRebases(app);
    await pushFinishedRebases(app);
    expect(m.prompt).toHaveBeenCalledTimes(1);
    expect(getTask(app, task.id).mergeError).toContain("failed again");
  });

  it("waits for a new turn after the prompt: the same workFinishedAt does not re-push", async () => {
    const { app, task } = await setup("p-rp-sameturn");
    m.push.mockResolvedValue({ ok: false, reason: "push-failed", detail: "stale info" });
    const stamp = Date.now() - 1000;
    mockSessionInfo(app, { lastTurnEndedAt: stamp, workFinishedAt: stamp });
    await pushFinishedRebases(app);
    expect(m.push).toHaveBeenCalledTimes(1);
    expect(m.prompt).toHaveBeenCalledTimes(1);
    await pushFinishedRebases(app);
    expect(m.push).toHaveBeenCalledTimes(1);
    expect(getTask(app, task.id).mergeError ?? "").not.toContain("failed again");
  });

  it("only records mergeError for workflow-approval-required", async () => {
    const { app, task } = await setup("p-rp-workflow");
    m.push.mockResolvedValue({
      ok: false,
      reason: "workflow-approval-required",
      detail: "touches .github/workflows",
    });
    await pushFinishedRebases(app);
    expect(m.prompt).not.toHaveBeenCalled();
    expect(getTask(app, task.id).mergeError).toContain("workflow-approval-required");
  });

  it("backs off an outcome that neither settles nor prompts", async () => {
    const { app } = await setup("p-rp-backoff");
    m.push.mockResolvedValue({ ok: false, reason: "dirty-tree" });
    await pushFinishedRebases(app);
    await pushFinishedRebases(app);
    expect(m.push).toHaveBeenCalledTimes(1);
    expect(m.prompt).not.toHaveBeenCalled();
  });
});
