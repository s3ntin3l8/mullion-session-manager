// The push-time ancestry fact refunds an outrun rebase (#4030) through a
// reconciler tick: settleRapidRebaseExit, reached from attemptMerge.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import {
  closeOpenApps,
  mockChildProcessFactory,
  mockNodePtyFactory,
} from "../helpers/task-reconciler-harness.js";
import { rebaseFixture, type RebaseOpts } from "../helpers/task-rebase-fixture.js";

const { mockResolveRepoRef, mockResolveGitHubToken, mockGetPullRequestByNumber, mockResume } =
  vi.hoisted(() => ({
    mockResolveRepoRef: vi.fn(),
    mockResolveGitHubToken: vi.fn(),
    mockGetPullRequestByNumber: vi.fn(),
    mockResume: vi.fn(),
  }));

vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveRepoRef: mockResolveRepoRef,
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: mockResolveGitHubToken,
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPullRequestByNumber: mockGetPullRequestByNumber,
}));
vi.mock("../../src/services/github.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchRunsForHeadChecked: vi.fn().mockResolvedValue({ ok: true, runs: [] }),
}));
vi.mock("../../src/services/git-worktree.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resumeTaskWorktree: mockResume,
}));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

const { closeDb } = await import("../../src/db/client.js");
const { reconcileTasks, resetMergeBackoff } = await import("../../src/services/task-reconciler.js");

await import("../../src/app.js");

beforeAll(() => vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true"));
afterAll(() => {
  closeDb();
  vi.unstubAllEnvs();
});
afterEach(async () => {
  await closeOpenApps();
  vi.restoreAllMocks();
});

const { mockPr, getTask, rebaseTask } = rebaseFixture({
  repo: mockResolveRepoRef,
  token: mockResolveGitHubToken,
  getPr: mockGetPullRequestByNumber,
  resume: mockResume,
});

const finished = { ranMs: 5 * 60_000, headAtSpawn: "sha-before" };
const clean = { mergeable: true, mergeableState: "clean" };
const githubDown = () => mockGetPullRequestByNumber.mockRejectedValue(new Error("github down"));

async function tick(slug: string, opts: RebaseOpts, before?: () => void) {
  const { app, task } = await rebaseTask(slug, opts);
  before?.();
  await reconcileTasks(app);
  return { app, task, row: getTask(app, task.id) };
}

describe("an outrun refund from the push-time ancestry fact", () => {
  it("refunds once when the pushed head contained the base tip and the PR now conflicts", async () => {
    const { row } = await tick("p-fact-conflict", { ...finished, contained: true }, () =>
      mockPr("sha-after"),
    );
    expect(row.rebaseAttempts).toBe(0);
    expect(row.rebaseOutrunCount).toBe(1);
    expect(row.rebaseSpawnHeadSha).toBeNull();
    expect(row.rebasePushContainedBaseTip).toBeNull();
  });

  it("refunds when the pushed head contained the base tip and the PR cannot be read", async () => {
    const { row } = await tick("p-fact-unreadable", { ...finished, contained: true }, githubDown);
    expect(row.rebaseAttempts).toBe(0);
    expect(row.rebaseOutrunCount).toBe(1);
    expect(row.rebaseSpawnHeadSha).toBeNull();
    expect(row.rebasePushContainedBaseTip).toBeNull();
  });

  it("does not refund a conflicting PR whose pushed head did not contain the base tip", async () => {
    const { row } = await tick("p-fact-false-dirty", { ...finished, contained: false }, () =>
      mockPr("sha-after"),
    );
    expect(row.rebaseAttempts).toBe(1);
    expect(row.rebaseOutrunCount).toBe(0);
    expect(row.rebaseSpawnHeadSha).toBeNull();
    expect(row.rebasePushContainedBaseTip).toBeNull();
  });

  it("does not fall through to the mergeable-read refund when the fact is false", async () => {
    const { row } = await tick("p-fact-false-clean", { ...finished, contained: false }, () =>
      mockPr("sha-after", clean),
    );
    expect(row.rebaseAttempts).toBe(1);
    expect(row.rebaseOutrunCount).toBe(0);
    expect(row.rebaseSpawnHeadSha).toBeNull();
  });

  it("does not refund a sixth outrun", async () => {
    const { row } = await tick("p-fact-cap", { ...finished, contained: true, outruns: 5 }, () =>
      mockPr("sha-after"),
    );
    expect(row.rebaseAttempts).toBe(1);
    expect(row.rebaseOutrunCount).toBe(5);
    expect(row.rebaseSpawnHeadSha).toBeNull();
    expect(row.rebasePushContainedBaseTip).toBeNull();
  });

  it("does not refund the same attempt on a later tick", async () => {
    const { app, task } = await rebaseTask("p-fact-once", {
      ...finished,
      contained: true,
      attempts: 2,
    });
    mockPr("sha-after");
    await reconcileTasks(app);
    resetMergeBackoff(task.id);
    await reconcileTasks(app);
    const row = getTask(app, task.id);
    expect(row.rebaseAttempts).toBe(1);
    expect(row.rebaseOutrunCount).toBe(1);
    expect(row.rebaseSpawnHeadSha).toBeNull();
    expect(row.rebasePushContainedBaseTip).toBeNull();
  });
});
