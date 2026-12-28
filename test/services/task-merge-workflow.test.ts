// task-merge-workflow.ts: an approved workflow change whose file the base branch
// changed too. Driven through the merge sweep with GitHub stubbed at the HTTP
// level, so the tokens each call carries are the ones really minted.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  getTask,
  createDoneTaskWithPendingMerge,
  openApp,
  setTask,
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

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { resetMergeBackoff } = await import("../../src/services/task-merge-backoff.js");
const { setGitHubApp, clearGitHubApp } = await import("../../src/services/github-integration.js");
const { resetGitHubRateLimitForTests } = await import("../../src/services/github-fetch.js");

const { privateKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "pkcs1", format: "pem" },
});

setupReconcilerTestLifecycle("task-merge-workflow");

const ORDINARY = "ghs_ordinary";
const ELEVATED = "ghs_elevated";

/** The fake repository one test's GitHub answers from. */
let repo: {
  /** Workflow files (name -> blob sha) per commit. */
  workflows: Record<string, Record<string, string>>;
  mergeBase: Record<string, string>;
  checkRuns: { name: string; status: string; conclusion: string | null }[];
  reviewDecision: string | null;
  openThreads: number;
  appMayWriteWorkflows: boolean;
  /** `mergeable_state` as each token reads it. */
  state: { ordinary: string; elevated: string };
  treesFail: boolean;
  mergeStatus: number;
  /** The head as the elevated token reads it. */
  elevatedHead: string;
  /** Review threads can only be read in full this many times. */
  completeThreadReads: number;
};
let calls: { method: string; path: string; token: string; body: string }[];

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function answer(method: string, path: string, token: string, body: string): Response {
  // Connecting a PAT checks it here.
  if (path === "/user") return json(200, { login: "octocat" });
  if (path.startsWith("/app/installations?"))
    return json(200, [{ id: 1, account: { login: "o" } }]);
  if (path.endsWith("/access_tokens")) {
    const elevated = (JSON.parse(body) as { permissions: { workflows?: string } }).permissions
      .workflows;
    if (elevated && !repo.appMayWriteWorkflows) return json(422, { message: "not granted" });
    return json(201, {
      token: elevated ? ELEVATED : ORDINARY,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
  }
  if (path === "/graphql") {
    const { query } = JSON.parse(body) as { query: string };
    if (query.includes("reviewDecision")) {
      return json(200, {
        data: { repository: { pullRequest: { reviewDecision: repo.reviewDecision } } },
      });
    }
    const nodes = Array.from({ length: repo.openThreads }, (_, i) => ({
      id: `t${i}`,
      isResolved: false,
      comments: { nodes: [{ author: { login: "octocat" }, body: "x", createdAt: "2026-01-01" }] },
    }));
    return json(200, {
      data: {
        viewer: { login: "mullion" },
        repository: {
          pullRequest: {
            reviewThreads: {
              totalCount: repo.completeThreadReads-- > 0 ? nodes.length : nodes.length + 1,
              pageInfo: { hasNextPage: false },
              nodes,
            },
          },
        },
      },
    });
  }
  if (path === "/repos/o/r/pulls/9" && method === "GET") {
    return json(200, {
      number: 9,
      html_url: "https://github.com/o/r/pull/9",
      node_id: "PR_9",
      draft: false,
      head: { sha: token === ELEVATED ? repo.elevatedHead : "head", ref: "mullion/task-x" },
      base: { ref: "main" },
      title: "ci: change the workflow",
      state: "open",
      merged: false,
      merged_at: null,
      mergeable: true,
      mergeable_state: token === ELEVATED ? repo.state.elevated : repo.state.ordinary,
    });
  }
  if (path === "/repos/o/r/pulls/9/merge") {
    return repo.mergeStatus === 200
      ? json(200, { merged: true, sha: "merged" })
      : json(repo.mergeStatus, { message: "Head branch was modified" });
  }
  const compare = /^\/repos\/o\/r\/compare\/(?:main|base)\.\.\.([\w-]+)/.exec(path);
  if (compare) {
    return json(200, {
      base_commit: { sha: "tip" },
      merge_base_commit: { sha: repo.mergeBase[compare[1]!] },
      // No file for the stale-base check (task-merge-stale-base.test.ts).
      files: [],
    });
  }
  const tree = /^\/repos\/o\/r\/git\/trees\/([\w-]+)/.exec(path);
  if (tree && !repo.treesFail) {
    const [, kind, commit] = /^(?:(gh|wf)-)?(.*)$/.exec(tree[1]!)!;
    const entries =
      kind === undefined
        ? [{ path: ".github", type: "tree", mode: "040000", sha: `gh-${commit}` }]
        : kind === "gh"
          ? [{ path: "workflows", type: "tree", mode: "040000", sha: `wf-${commit}` }]
          : Object.entries(repo.workflows[commit!]!).map(([name, sha]) => ({
              path: name,
              type: "blob",
              mode: "100644",
              sha,
            }));
    return json(200, { tree: entries, truncated: false });
  }
  if (/^\/repos\/o\/r\/commits\/head\/check-runs/.test(path)) {
    return json(200, { check_runs: repo.checkRuns });
  }
  return json(404, { message: "Not Found" });
}

beforeEach(() => {
  resetGitHubRateLimitForTests();
  calls = [];
  repo = {
    // main changed ci.yml since the branch was cut, and so did the PR.
    workflows: {
      base: { "ci.yml": "v1" },
      tip: { "ci.yml": "v2" },
      head: { "ci.yml": "pr" },
      old: { "ci.yml": "pr" },
    },
    mergeBase: { head: "base", old: "base" },
    checkRuns: [{ name: "test", status: "completed", conclusion: "success" }],
    reviewDecision: "APPROVED",
    openThreads: 0,
    appMayWriteWorkflows: true,
    state: { ordinary: "blocked", elevated: "clean" },
    treesFail: false,
    mergeStatus: 200,
    elevatedHead: "head",
    completeThreadReads: Infinity,
  };
  reconcilerMocks.mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    const call = {
      method: init?.method ?? "GET",
      path: `${url.pathname}${url.search}`,
      token: (headers.get("authorization") ?? "").replace(/^\w+ /, ""),
      body: typeof init?.body === "string" ? init.body : "",
    };
    calls.push(call);
    return answer(call.method, call.path, call.token, call.body);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetGitHubRateLimitForTests();
});

/** One sweep tick over a done task whose merge is pending. */
async function sweep(approvedSha: string | null, credential: "app" | "pat" = "app") {
  const app = await openApp();
  if (credential === "app") {
    setGitHubApp(app, "555", privateKey);
  } else {
    // The database is shared with the tests before this one.
    clearGitHubApp(app);
    await app.inject({
      method: "PUT",
      url: "/api/integrations/github/token",
      payload: { token: "ghp_connected" },
    });
  }
  const { taskId } = await createDoneTaskWithPendingMerge(app);
  await setTask(app, taskId, { workflowApprovedSha: approvedSha });
  resetMergeBackoff(taskId);
  await reconcileTasks(app);
  return getTask(app, taskId);
}

const elevatedMints = () =>
  calls.filter((c) => c.path.endsWith("/access_tokens") && c.body.includes('"workflows"'));
const merges = () => calls.filter((c) => c.path === "/repos/o/r/pulls/9/merge");

const CONFLICT =
  "main also changed ci.yml, so GitHub does not let Mullion merge this. Merge it on GitHub, or send it back to rebase.";
const NEUTRAL =
  "GitHub blocks the merge without giving a reason — look at the pull request on GitHub";

describe("merge sweep: an approved workflow change the base changed too", () => {
  it.each([
    ["the head is the approved commit", "head"],
    ["the approved commit is older, with identical workflow files", "old"],
  ])("merges with the elevated token when %s", async (_title, approvedSha) => {
    const row = await sweep(approvedSha);

    expect(elevatedMints()).toHaveLength(1);
    expect(merges()).toHaveLength(1);
    expect(merges()[0]!.token).toBe(ELEVATED);
    expect(JSON.parse(merges()[0]!.body)).toMatchObject({ sha: "head" });
    // The elevated token reads the PR once and merges; nothing else carries it.
    expect(calls.filter((c) => c.token === ELEVATED).map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /repos/o/r/pulls/9",
      "PUT /repos/o/r/pulls/9/merge",
    ]);
    expect(row.mergedAt).not.toBeNull();
    expect(row.mergeError).toBeNull();
    expect(row.needsHumanReason).toBeNull();
  });

  it.each([
    ["changed", { "ci.yml": "older" }],
    ["added", { "ci.yml": "pr", "new.yml": "n" }],
    // The approved commit added a file the head no longer has.
    ["removed", {}],
  ])("holds when a workflow file was %s since the approval", async (title, head) => {
    repo.workflows.head = head as Record<string, string>;
    if (title === "removed") {
      repo.workflows.head = { "ci.yml": "pr" };
      repo.workflows.old = { "ci.yml": "pr", "gone.yml": "g" };
    }

    const row = await sweep("old");

    expect(elevatedMints()).toHaveLength(0);
    expect(merges()).toHaveLength(0);
    expect(row.mergeError).toBe(CONFLICT);
    expect(row.needsHumanReason).toBe("workflow-merge");
  });

  it("holds and names the file when nothing was approved", async () => {
    const row = await sweep(null);

    expect(elevatedMints()).toHaveLength(0);
    expect(row.mergeError).toBe(CONFLICT);
    expect(row.needsHumanReason).toBe("workflow-merge");
  });

  it("says the App lacks the permission, and tries no other credential", async () => {
    repo.appMayWriteWorkflows = false;

    const row = await sweep("head");

    expect(merges()).toHaveLength(0);
    expect(row.mergeError).toContain("has not been granted Workflows: write");
    expect(row.mergeError).toContain("ci.yml");
    expect(row.needsHumanReason).toBe("workflow-merge");
  });

  it("does not merge when the elevated token reads anything but clean", async () => {
    repo.state.elevated = "blocked";

    const row = await sweep("head");

    expect(merges()).toHaveLength(0);
    expect(row.mergeError).toBe(NEUTRAL);
    expect(row.needsHumanReason).toBeNull();
  });

  it("does not merge when the elevated read shows another head", async () => {
    repo.elevatedHead = "pushed-since";

    const row = await sweep("head");

    expect(elevatedMints()).toHaveLength(1);
    expect(merges()).toHaveLength(0);
    expect(row.mergeError).toBe(NEUTRAL);
  });

  it("asks for no elevated token when the credential is a PAT", async () => {
    const row = await sweep("head", "pat");

    expect(elevatedMints()).toHaveLength(0);
    expect(merges()).toHaveLength(0);
    expect(row.mergeError).toBe(NEUTRAL);
    expect(row.needsHumanReason).toBeNull();
  });

  it("asks for no elevated token when not all review comments can be read", async () => {
    // The blocked arm's own read succeeds; the merge gate's is truncated.
    repo.completeThreadReads = 1;

    const row = await sweep("head");

    expect(elevatedMints()).toHaveLength(0);
    expect(merges()).toHaveLength(0);
    expect(row.needsHumanReason).toBe("review-comments-incomplete");
  });

  it("records a head that moved before the merge as a failed attempt", async () => {
    repo.mergeStatus = 409;

    const row = await sweep("head");

    expect(row.mergedAt).toBeNull();
    expect(row.mergeError).toContain("Merge attempt failed");
    expect(row.mergeError).not.toContain(ELEVATED);
  });

  it("keeps today's hold when the base did not change the file", async () => {
    repo.workflows.tip = { "ci.yml": "v1" };

    const row = await sweep("head");

    expect(elevatedMints()).toHaveLength(0);
    expect(merges()).toHaveLength(0);
    expect(row.mergeError).toBe(NEUTRAL);
  });

  it("merges a clean PR with the ordinary token", async () => {
    repo.state.ordinary = "clean";

    await sweep("head");

    expect(elevatedMints()).toHaveLength(0);
    expect(merges()[0]!.token).toBe(ORDINARY);
  });

  it("treats a failed read as unknown, not as this cause", async () => {
    repo.treesFail = true;

    const row = await sweep("head");

    expect(elevatedMints()).toHaveLength(0);
    expect(row.mergeError).toBe(NEUTRAL);
    expect(row.needsHumanReason).toBeNull();
  });

  it.each([
    [
      "a check is pending",
      () => repo.checkRuns.push({ name: "e2e", status: "in_progress", conclusion: null }),
      "Waiting for 1 check: e2e",
    ],
    [
      "checks are red and cancelled",
      () =>
        repo.checkRuns.push(
          { name: "lint", status: "completed", conclusion: "failure" },
          { name: "build", status: "completed", conclusion: "cancelled" },
        ),
      "Waiting for 2 checks: build, lint",
    ],
    [
      "a review is missing",
      () => (repo.reviewDecision = "REVIEW_REQUIRED"),
      "Waiting on a required approving review",
    ],
    [
      "a conversation is open",
      () => (repo.openThreads = 1),
      "Blocked on 1 unresolved review conversation",
    ],
  ])("names that cause when %s", async (_title, arrange, message) => {
    arrange();

    const row = await sweep("head");

    expect(elevatedMints()).toHaveLength(0);
    expect(merges()).toHaveLength(0);
    expect(row.mergeError).toBe(message);
  });
});

describe("merge sweep: a workflow change sent back before its merge call", () => {
  // Held at the elevated token's read, the last one before that merge.
  it("does not merge or archive it", async () => {
    const app = await openApp();
    setGitHubApp(app, "555", privateKey);
    const { taskId } = await createDoneTaskWithPendingMerge(app);
    await setTask(app, taskId, {
      workflowApprovedSha: "head",
      agentCommand: "claude",
      branchName: "mullion/task-x",
    });
    resetMergeBackoff(taskId);
    reconcilerMocks.mockResumeTaskWorktree.mockResolvedValue({
      path: "/tmp",
      branch: "mullion/task-x",
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let reached = false;
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      if (auth.endsWith(ELEVATED) && !reached) {
        reached = true;
        await released;
      }
      return real(input, init);
    });

    const tick = reconcileTasks(app);
    await vi.waitFor(() => expect(reached).toBe(true));
    const res = await app.inject({
      method: "POST",
      url: `/api/tasks/${taskId}/reject`,
      payload: { feedback: "not yet" },
    });
    release();
    await tick;

    expect(res.statusCode).toBe(200);
    expect(merges()).toHaveLength(0);
    const row = await getTask(app, taskId);
    expect(row.archivedAt).toBeNull();
    expect(row.mergedAt).toBeNull();
  });
});
