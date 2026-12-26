// The fixture of the review-post suites (#2749): a reviewing task on an
// auto-approving project whose review session has finished and written an
// approving verdict that the next tick ingests. Shared by
// task-reconciler-review-post.test.ts (the ingest, auto-approve and merge
// side) and task-review-post.test.ts (the retry sweep), which register these
// factories with their own `vi.mock` calls.
import path from "node:path";
import { checkHostTaskWorktree } from "./unchecked-worktree.js";
import fs from "node:fs";
import { afterAll, afterEach, beforeAll, vi } from "vitest";
import { eq } from "drizzle-orm";
import { sessions, tasks } from "../../src/db/schema.js";
import { ciRun, closeOpenApps, fakeInfo, mockPr, openApp } from "./task-reconciler-harness.js";

export const mockResolveRepoRef = vi.fn();
export const mockResolveRepoRefResult = vi.fn();
export const mockMergePullRequest = vi.fn();
export const mockResolveGitHubToken = vi.fn();
export const mockResolveReviewerToken = vi.fn();
export const mockResolveMullionReviewLogins = vi.fn();
export const mockGetPullRequestByNumber = vi.fn();
export const mockCreatePullRequestReview = vi.fn();
export const mockListPullRequestReviews = vi.fn();
export const mockFetchPullRequestReviewThreads = vi.fn();
export const mockResolveReviewThread = vi.fn();
export const mockFetchRunsForHead = vi.fn();
export const mockFetchCheckRunsForHead = vi.fn();
export const mockPromoteTaskToPR = vi.fn();

const OVERRIDES = {
  "host-git": {
    resolveRepoRef: mockResolveRepoRef,
    resolveRepoRefResult: mockResolveRepoRefResult,
    // Made-up worktree paths: see unchecked-worktree.ts.
    checkHostTaskWorktree,
  },
  "github-integration": {
    resolveGitHubToken: mockResolveGitHubToken,
    resolveReviewerToken: mockResolveReviewerToken,
    resolveMullionReviewLogins: mockResolveMullionReviewLogins,
  },
  "github-write": {
    getPullRequestByNumber: mockGetPullRequestByNumber,
    createPullRequestReview: mockCreatePullRequestReview,
    listPullRequestReviews: mockListPullRequestReviews,
    fetchPullRequestReviewThreads: mockFetchPullRequestReviewThreads,
    resolveReviewThread: mockResolveReviewThread,
    mergePullRequest: mockMergePullRequest,
  },
  github: {
    fetchRunsForHead: mockFetchRunsForHead,
    fetchRunsForHeadChecked: async (...args: unknown[]) => ({
      ok: true,
      runs: await mockFetchRunsForHead(...args),
    }),
    // #3591 — the auto-approve gate reads the head's check runs on the
    // success path too (the workflow-run aggregate excludes a cancelled run),
    // so a green head needs a green check run here as well.
    fetchCheckRunsForHead: mockFetchCheckRunsForHead,
  },
  "task-promote": { promoteTaskToPR: mockPromoteTaskToPR },
};

/** A `vi.mock` factory: the real module with this fixture's fakes over it. */
export async function reviewPostMock(
  name: keyof typeof OVERRIDES,
  importOriginal: () => Promise<Record<string, unknown>>,
) {
  return { ...(await importOriginal()), ...OVERRIDES[name] };
}

// Loaded on first use, not at import time: the suites' module mocks call back
// into this file, so it must finish evaluating before src/ is imported.
const load = async () => ({
  ...(await import("../../src/db/client.js")),
  ...(await import("../../src/services/github-fetch.js")),
  ...(await import("../../src/services/task-prompt.js")),
});
let mods: Awaited<ReturnType<typeof load>>;

export const rateLimit = () => new mods.GitHubRateLimitError("rate limit in effect", 403, 60_000);

// The fields of a live session's info the reconciler reads; only the turn end matters here.
const finishedInfo = () => fakeInfo({ lastTurnEndedAt: Date.now(), workFinishedAt: Date.now() });

/** Each test's app, closed after it; Task Master on for the whole file. */
export function useReviewPostLifecycle(): void {
  // test/setup.ts gives every test file its own temp DATABASE_URL.
  beforeAll(() => vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true"));
  afterAll(() => {
    // `mods` loads in setup(); a suite that never called it has no DB to close.
    mods?.closeDb();
    vi.unstubAllEnvs();
  });
  afterEach(async () => {
    await closeOpenApps();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
}

export async function setup(name: string) {
  mods ??= await load();
  mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  mockResolveRepoRefResult
    .mockReset()
    .mockResolvedValue({ ok: true, value: { owner: "o", repo: "r" } });
  mockMergePullRequest.mockReset().mockResolvedValue({ merged: true, sha: "abc" });
  mockResolveGitHubToken.mockResolvedValue("tok");
  mockResolveReviewerToken.mockResolvedValue("reviewer_tok");
  mockResolveMullionReviewLogins.mockResolvedValue(new Set(["mullion-reviewer[bot]"]));
  mockGetPullRequestByNumber.mockResolvedValue(mockPr());
  mockCreatePullRequestReview.mockReset().mockResolvedValue({ id: 1, htmlUrl: "https://x" });
  mockListPullRequestReviews.mockReset().mockResolvedValue([]);
  mockFetchPullRequestReviewThreads
    .mockReset()
    .mockResolvedValue({ viewerLogin: "mullion-bot[bot]", threads: [], truncated: false });
  mockResolveReviewThread.mockReset().mockResolvedValue(undefined);
  mockFetchRunsForHead.mockResolvedValue(ciRun("success"));
  mockFetchCheckRunsForHead
    .mockReset()
    .mockResolvedValue([{ name: "CI / test", conclusion: "success" }]);
  mockPromoteTaskToPR.mockReset().mockResolvedValue({
    ok: true,
    prUrl: "https://github.com/o/r/pull/9",
    prNumber: 9,
  });

  const app = await openApp();
  // One sqlite file serves the whole file and reconcileTasks sweeps every
  // task in it: without this a sibling test's leftover task (with its own
  // review-post marker) adds posts to this test's mocks, which made the
  // backoff test count 5 posts instead of 4 under load.
  app.db.delete(tasks).run();
  // sessions.taskId has no FK, so stale session rows would survive the delete above.
  app.db.delete(sessions).run();
  const created = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { allowDuplicate: true, createDir: true, name, cwd: "/tmp" },
  });
  const projectId = created.json().id as number;
  await app.inject({
    method: "PATCH",
    url: `/api/projects/${projectId}`,
    payload: { autoApprove: true, defaultReviewAgent: "codex" },
  });
  const [review] = app.db
    .insert(sessions)
    .values({ projectId, command: "codex", cwd: "/tmp", status: "active" })
    .returning()
    .all();
  const [task] = app.db
    .insert(tasks)
    .values({
      projectId,
      title: "reviewed task",
      status: "reviewing",
      claimedAt: new Date(),
      startedAt: new Date(),
      worktreePath: "/tmp",
      agentCommand: "codex",
      prNumber: 9,
      prUrl: "https://github.com/o/r/pull/9",
      reviewSessionId: review.id,
    })
    .returning()
    .all();
  vi.spyOn(app.pty, "get").mockImplementation(
    (id: string) =>
      ({
        toInfo: () => (String(id) === String(review.id) ? finishedInfo() : null),
      }) as never,
  );
  fs.writeFileSync(
    mods.taskReviewFindingsPath(path.dirname(app.pty.hookSocketPath), task.id, 0),
    JSON.stringify({ verdict: "clean", summary: "All good." }),
  );
  const read = () => app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()!;
  const set = (values: Partial<typeof tasks.$inferInsert>) =>
    app.db.update(tasks).set(values).where(eq(tasks.id, task.id)).run();
  return { app, task, read, set };
}

/** A pending-post marker for an approving round, unposted unless `fields` says otherwise. */
export const pendingMarker = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({
    key: "1-1",
    body: "body",
    verdict: "approved",
    posted: false,
    createdAt: Date.now(),
    ...fields,
  });
