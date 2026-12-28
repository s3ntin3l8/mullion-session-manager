// task-merge-stale-base.ts and task-pr-base-changes.ts: the merge sweep does not
// merge a PR whose files the base changed after its checks ran. Driven through
// reconciler ticks against a fake repository answering GitHub's two APIs.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { TestApp } from "../helpers/task-reconciler-harness.js";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  getTask,
  createDoneTaskWithPendingMerge,
  mockPr,
  openApp,
  setTask,
} from "../helpers/task-reconciler-harness.js";

const fake = vi.hoisted(() => ({ request: vi.fn(), graphql: vi.fn() }));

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
vi.mock("../../src/services/github-request.js", async (io) => ({
  ...(await io<object>()),
  githubRequest: fake.request,
}));
vi.mock("../../src/services/github-graphql.js", () => ({ githubGraphQL: fake.graphql }));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { mergeRetryBackoff, resetMergeBackoff } =
  await import("../../src/services/task-merge-backoff.js");
const { readBaseChangesSinceChecks } = await import("../../src/services/task-pr-base-changes.js");

setupReconcilerTestLifecycle("task-merge-stale-base");

const SHARED = "internal/inbox/match.go";
// GitHub's clock: the checks ran at 17:50 unless a test says otherwise.
const at = (time: string) => `2026-01-01T${time}:00Z`;

interface Commit {
  sha: string;
  date: string;
  files: string[];
}

let repo: {
  /** Base commits after the PR's merge base, oldest first. */
  base: Commit[];
  prFiles: Array<{ filename: string; previous_filename?: string }>;
  /** When the required check's workflow run was created; null: unreadable. */
  ranAt: string | null;
  /** A second required run, created later than the first. */
  laterRanAt: string | null;
  head: string;
  down: boolean;
};

function request(_t: string, _o: string, _r: string, _m: string, path: string): unknown {
  if (repo.down) throw new Error("GitHub is down");
  const tip = repo.base.at(-1)?.sha ?? "mb";
  if (path.startsWith("/actions/runs")) {
    // Both were re-run at 19:30, which moves every time but `created_at`.
    const rerun = { run_started_at: at("19:30"), started_at: at("19:30"), updated_at: at("19:30") };
    const created = [
      { id: 9, created_at: repo.laterRanAt },
      { id: 7, created_at: repo.ranAt },
      // Not required, so its age says nothing.
      { id: 8, created_at: at("09:00") },
    ];
    return {
      workflow_runs: created.filter((r) => r.created_at !== null).map((r) => ({ ...r, ...rerun })),
    };
  }
  if (path.startsWith("/commits")) {
    const chain = [{ sha: "mb", date: at("10:00") }, ...repo.base];
    return chain
      .map((c, i) => ({
        sha: c.sha,
        commit: { committer: { date: c.date } },
        parents: i === 0 ? [] : [{ sha: chain[i - 1]!.sha }],
      }))
      .reverse();
  }
  const [, from] = /^\/compare\/([^.]+)\.\.\./.exec(path)!;
  if (from === "main") {
    return { base_commit: { sha: tip }, merge_base_commit: { sha: "mb" }, files: repo.prFiles };
  }
  const since = repo.base.slice(repo.base.findIndex((c) => c.sha === from) + 1);
  return { files: since.flatMap((c) => c.files.map((filename) => ({ filename }))) };
}

function graphql(): unknown {
  const nodes =
    repo.ranAt === null
      ? []
      : [
          { isRequired: true, detailsUrl: "https://github.com/o/r/actions/runs/7/job/1" },
          { isRequired: false, detailsUrl: "https://github.com/o/r/actions/runs/8/job/2" },
          ...(repo.laterRanAt === null
            ? []
            : [{ isRequired: true, detailsUrl: "https://github.com/o/r/actions/runs/9/job/3" }]),
        ];
  const contexts = { pageInfo: { hasNextPage: false }, nodes };
  const commit = { oid: repo.head, statusCheckRollup: { contexts } };
  return { repository: { pullRequest: { commits: { nodes: [{ commit }] } } } };
}

beforeEach(() => {
  repo = {
    // PR A was merged at 19:00, after these checks ran.
    base: [{ sha: "a-merged", date: at("19:00"), files: [SHARED] }],
    prFiles: [{ filename: SHARED }, { filename: "internal/inbox/poller.go" }],
    ranAt: at("17:50"),
    laterRanAt: null,
    head: "sha-head",
    down: false,
  };
  fake.request
    .mockReset()
    .mockImplementation(async (...args: Parameters<typeof request>) => request(...args));
  fake.graphql.mockReset().mockImplementation(async () => graphql());
  reconcilerMocks.mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  reconcilerMocks.mockResolveGitHubToken.mockResolvedValue("tok");
  reconcilerMocks.mockResolveChecksReadToken.mockResolvedValue("checks");
  reconcilerMocks.mockDeleteRemoteBranch.mockResolvedValue(undefined);
  reconcilerMocks.mockMergePullRequest.mockResolvedValue({ merged: true, sha: "merged" });
  reconcilerMocks.mockRebaseRemoteHostBranch.mockReset().mockResolvedValue({
    ok: true,
    value: { ok: true, reason: "rebased", headSha: "sha-new", remoteHeadSha: "sha-head" },
  });
  reconcilerMocks.mockPushHostBranch.mockReset().mockResolvedValue({
    ok: true,
    value: { ok: true },
  });
});

async function pending() {
  const app = await openApp();
  const { taskId } = await createDoneTaskWithPendingMerge(app);
  reconcilerMocks.mockGetPullRequestByNumber.mockImplementation(async () =>
    mockPr({ headSha: repo.head }),
  );
  return { app, taskId };
}

/** One reconcile tick without waiting out the backoff, then the task's row. */
async function tick(app: TestApp, taskId: number) {
  const entry = mergeRetryBackoff.get(taskId);
  if (entry) mergeRetryBackoff.record(taskId, 0, { attempts: entry.attempts });
  await reconcileTasks(app);
  return getTask(app, taskId);
}

const merges = () => reconcilerMocks.mockMergePullRequest.mock.calls.length;
const rebases = () => reconcilerMocks.mockRebaseRemoteHostBranch.mock.calls.length;

describe("merge sweep: the base changed the PR's files after its checks ran", () => {
  it("refreshes the branch instead, and merges once the new head's checks are green", async () => {
    const { app, taskId } = await pending();

    const row = await tick(app, taskId);

    expect(merges()).toBe(0);
    expect(rebases()).toBe(1);
    expect(row.mergeError).toBe(
      "main changed 1 file of this pull request after its checks ran (match.go): updated the branch, waiting for checks",
    );
    expect(row.needsHumanReason).toBeNull();
    expect(row.staleBaseRefreshes).toBe(1);
    expect(row.mergeWaiting).toBe(true);
    expect(row.status).toBe("done");

    // A merge click while the new head's checks run keeps the reason (#4823).
    repo.head = "sha-new";
    reconcilerMocks.mockGetPullRequestByNumber.mockResolvedValue(
      mockPr({ headSha: repo.head, mergeableState: "blocked" }),
    );
    reconcilerMocks.mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "lint", conclusion: null },
    ]);
    const res = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/merge` });
    expect(res.statusCode).toBe(200);
    const held = await tick(app, taskId);
    expect(held.mergeError).toBe(row.mergeError);
    expect(held.mergeWaiting).toBe(true);

    // The new head's checks ran after A landed.
    reconcilerMocks.mockGetPullRequestByNumber.mockResolvedValue(mockPr({ headSha: repo.head }));
    repo.ranAt = at("19:10");
    const merged = await tick(app, taskId);

    expect(reconcilerMocks.mockMergePullRequest).toHaveBeenCalledWith("tok", "o", "r", 9, {
      sha: "sha-new",
      commitTitle: "feat: do the thing",
    });
    expect(merged.mergedAt).not.toBeNull();
    expect(merged.staleBaseRefreshes).toBe(0);
  });

  it.each([
    ["no file is shared", () => (repo.base[0]!.files = ["other.go"])],
    [
      "only a markdown file is shared",
      () => {
        repo.prFiles = [{ filename: "docs/a.md" }];
        repo.base[0]!.files = ["docs/a.md"];
      },
    ],
    ["the shared commit is older than the checks", () => (repo.base[0]!.date = at("17:00"))],
    ["the branch contains the base", () => (repo.base = [])],
  ])("merges on the same tick when %s", async (_title, arrange) => {
    arrange();
    const { app, taskId } = await pending();

    await tick(app, taskId);

    expect(merges()).toBe(1);
    expect(rebases()).toBe(0);
  });

  it("merges after two refreshes, across a restart", async () => {
    const { app, taskId } = await pending();
    await tick(app, taskId);
    await tick(app, taskId);
    // A restart loses the in-memory ledger, not the count on the task.
    resetMergeBackoff(taskId);
    expect((await getTask(app, taskId)).staleBaseRefreshes).toBe(2);

    await tick(app, taskId);

    expect(rebases()).toBe(2);
    expect(merges()).toBe(1);
  });

  it("waits out two unanswered checks and merges on the third", async () => {
    repo.down = true;
    const { app, taskId } = await pending();

    await tick(app, taskId);
    const row = await tick(app, taskId);
    expect(merges()).toBe(0);
    expect(row.mergeError).toContain("Could not tell whether main changed");

    await tick(app, taskId);
    expect(merges()).toBe(1);
  });

  it("merges after three refreshes in a row fail", async () => {
    reconcilerMocks.mockPushHostBranch.mockResolvedValue({ ok: false, detail: "host offline" });
    const { app, taskId } = await pending();

    await tick(app, taskId);
    const row = await tick(app, taskId);
    expect(merges()).toBe(0);
    expect(row.staleBaseRefreshes).toBe(0);

    await tick(app, taskId);
    expect(merges()).toBe(1);
  });

  it("hands a refresh that conflicts to the auto-rebase", async () => {
    reconcilerMocks.mockRebaseRemoteHostBranch.mockResolvedValue({
      ok: true,
      value: { ok: false, reason: "conflicts" },
    });
    const { app, taskId } = await pending();

    const row = await tick(app, taskId);

    // Auto-approve is off here, so the auto-rebase path leaves it to a human.
    expect(row.mergeError).toBe("Conflicts with main — needs manual resolution");
    expect(merges()).toBe(0);

    // However often it is asked: a conflict is not a check that failed.
    await tick(app, taskId);
    await tick(app, taskId);
    const later = await tick(app, taskId);
    expect(merges()).toBe(0);
    expect(later.mergeError).toBe("Conflicts with main — needs manual resolution");
    expect(later.staleBaseRefreshes).toBe(0);
  });

  it("does not merge past the cap while a rebase worker is still running", async () => {
    const { app, taskId } = await pending();
    await setTask(app, taskId, { staleBaseRefreshes: 2, rebaseStartedAt: new Date() });

    await tick(app, taskId);

    expect(merges()).toBe(0);
    expect(rebases()).toBe(0);
  });

  it("skips the check for a human's Merge anyway on this head", async () => {
    const { app, taskId } = await pending();
    await setTask(app, taskId, { mergeOverrideHeadSha: "sha-head" });

    await tick(app, taskId);

    expect(merges()).toBe(1);
  });

  it("keeps the note while the refreshed head's checks run", async () => {
    const { app, taskId } = await pending();
    const note = (await tick(app, taskId)).mergeError;
    reconcilerMocks.mockGetPullRequestByNumber.mockResolvedValue(
      mockPr({ headSha: "sha-new", mergeableState: "blocked" }),
    );
    reconcilerMocks.mockGetPullRequestReviewDecision.mockResolvedValue("APPROVED");
    reconcilerMocks.mockFetchPullRequestReviewThreads.mockResolvedValue({
      threads: [],
      viewerLogin: "mullion",
      truncated: false,
    });
    reconcilerMocks.mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "test", status: "in_progress", conclusion: null },
    ]);

    const row = await tick(app, taskId);
    expect(row.mergeError).toBe(note);
    expect(row.mergeWaiting).toBe(true);
  });
});

describe("readBaseChangesSinceChecks", () => {
  const read = () =>
    readBaseChangesSinceChecks({
      owner: "o",
      repo: "r",
      prNumber: 9,
      headSha: repo.head,
      baseRef: "main",
      token: "tok",
      checksToken: "checks",
    });
  const many = (name: string) => Array.from({ length: 300 }, (_, i) => `${name}${i}.go`);

  it("uses the oldest required run's creation time, which a re-run keeps", async () => {
    // A commit between the two required runs: only the older run missed it.
    repo.base[0]!.date = at("18:00");
    repo.laterRanAt = at("18:10");
    expect(await read()).toEqual({ state: "stale", files: [SHARED] });
  });

  it("is current when the run was created after every base commit", async () => {
    repo.ranAt = at("19:05");
    expect(await read()).toEqual({ state: "current" });
  });

  it("counts a commit of the same second as the run's creation", async () => {
    repo.base[0]!.date = repo.ranAt!;
    expect(await read()).toEqual({ state: "stale", files: [SHARED] });
  });

  it("counts every commit since the merge base when the time cannot be read", async () => {
    repo.ranAt = null;
    repo.base[0]!.date = at("10:30");
    expect(await read()).toEqual({ state: "stale", files: [SHARED] });
  });

  it("matches either name of a renamed file", async () => {
    repo.prFiles = [{ filename: "new.go", previous_filename: SHARED }];
    expect(await read()).toEqual({ state: "stale", files: [SHARED] });
  });

  it("is unknown when a truncated list shows no match, stale when it does", async () => {
    repo.prFiles = many("pr").map((filename) => ({ filename }));
    expect(await read()).toEqual({ state: "unknown" });
    repo.base[0]!.files = ["pr1.go"];
    expect(await read()).toEqual({ state: "stale", files: ["pr1.go"] });
  });
});

describe("the files a pull request changes (the hold before the push)", () => {
  const query = { owner: "o", repo: "r", token: "tok", baseRef: "main", headSha: "sha-head" };
  const read = async () =>
    (await import("../../src/services/task-pr-base-changes.js")).readPrChangedPaths(query);

  it("lists a rename as both paths and leaves Markdown out", async () => {
    fake.request.mockResolvedValueOnce({
      files: [{ filename: "b.go", previous_filename: "a.go" }, { filename: "README.md" }],
    });
    expect([...(await read())!].sort()).toEqual(["a.go", "b.go"]);
  });

  it("answers null when GitHub gives no list or fails", async () => {
    fake.request.mockResolvedValueOnce({});
    expect(await read()).toBeNull();
    fake.request.mockRejectedValueOnce(new Error("offline"));
    expect(await read()).toBeNull();
  });
});
