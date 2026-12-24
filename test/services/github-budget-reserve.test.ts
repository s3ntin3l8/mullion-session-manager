// The reserve (#4238) through the PR poller and the task reconciler: background
// polling gives way while a task still opens its draft pull request.

import { describe, it, expect, vi } from "vitest";
import * as h from "../helpers/task-reconciler-harness.js";
import {
  reconcilerMocks,
  setupReconcilerTestLifecycle,
  openApp,
  getTask,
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
vi.mock("../../src/services/git-remote.js", () => ({
  parseGitRemote: () => ({ owner: "o", repo: "r" }),
}));

// The app's own poller would run a second schedule next to the one under test.
vi.mock("../../src/plugins/github-pr-poller.js", () => ({
  githubPRPollerPlugin: async () => {},
}));

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { startGitHubPRPoller } = await import("../../src/services/github-pr-poller.js");
const { githubRequest } = await import("../../src/services/github-request.js");
const { resetGitHubRateLimitForTests } = await import("../../src/services/github-fetch.js");
const { setGitHubBudgetLogger } = await import("../../src/services/github-budget.js");
const { setGitHubRequestStatsLogger } = await import("../../src/services/github-request-stats.js");
const { tasks } = await import("../../src/db/schema.js");

describe("the request reserve through the poller and the reconciler", () => {
  setupReconcilerTestLifecycle("github-budget-reserve-test");

  it("slows at 20%, stops at 5% while a draft PR still opens, and recovers", async () => {
    const app = await openApp();
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "reserve", cwd: "/tmp" },
    });
    reconcilerMocks.mockResolveGitHubToken.mockResolvedValue("tok");
    reconcilerMocks.mockResolveChecksReadToken.mockResolvedValue(null);

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    resetGitHubRateLimitForTests();
    const info = vi.fn();
    setGitHubBudgetLogger({ info });
    let remaining = 80;
    let resetAt = Date.now() + 20 * 60_000;
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
        let body: unknown = { default_branch: "main", workflow_runs: [] };
        if (url.pathname === "/graphql") body = { data: {} };
        else if (url.pathname.endsWith("/pulls")) {
          // An open PR keeps the repository on the active, 15 second interval.
          const head = { sha: "abc", ref: "feat", repo: { full_name: "o/r" } };
          const pr = { number: 1, title: "t", html_url: "u", user: null, head };
          body = init?.method === "POST" ? {} : [{ ...pr, base: { ref: "main" } }];
        }
        return new Response(JSON.stringify(body), {
          headers: {
            "x-ratelimit-limit": "100",
            "x-ratelimit-remaining": String(remaining),
            "x-ratelimit-reset": String(Math.floor(resetAt / 1000)),
            "x-ratelimit-resource": url.pathname === "/graphql" ? "graphql" : "core",
          },
        });
      }),
    );
    const refreshes = () => calls.filter((c) => c === "GET /repos/o/r/pulls").length;
    const during = async (ms: number) => {
      calls.length = 0;
      await vi.advanceTimersByTimeAsync(ms);
      return refreshes();
    };
    const warn = vi.spyOn(app.log, "warn");
    const stop = startGitHubPRPoller(app);
    try {
      await during(20_000);
      expect(await during(120_000)).toBe(8);

      remaining = 20;
      await during(20_000);
      expect(await during(120_000)).toBe(2);

      remaining = 5;
      await during(61_000);
      expect(await during(300_000)).toBe(0);

      reconcilerMocks.mockOpenDraftPRForTask.mockImplementation(async () => {
        await githubRequest("tok", "o", "r", "POST", "/pulls", { draft: true });
        return { ok: true, prUrl: "https://github.com/o/r/pull/42", prNumber: 42 };
      });
      const [task] = app.db
        .insert(tasks)
        .values({
          projectId: project.json().id,
          title: "stranded",
          status: "reviewing",
          claimedAt: new Date(),
          reviewingAt: new Date(),
        })
        .returning()
        .all();
      calls.length = 0;
      await reconcileTasks(app);
      expect(calls).toContain("POST /repos/o/r/pulls");
      expect((await getTask(app, task!.id)).prNumber).toBe(42);
      expect(warn.mock.calls.filter(([, msg]) => String(msg).includes("github"))).toEqual([]);

      remaining = 80;
      const oldReset = resetAt;
      resetAt = oldReset + 60 * 60_000;
      await vi.advanceTimersByTimeAsync(oldReset - Date.now() + 70_000);
      // Back to the interval without the reserve. It is 30s by now rather than
      // 15s: the tracker slows a repository that has had no webhook for 5 min.
      expect(await during(120_000)).toBe(4);
      expect(info.mock.calls.map(([, msg]) => msg)).toEqual([
        "[github] the request budget is low; background requests are paused",
        "[github] GitHub requests are back to normal",
      ]);
    } finally {
      stop();
      setGitHubBudgetLogger(undefined);
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("logs one warning for one refusal over many sweeps", async () => {
    const app = await openApp();
    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "refused", cwd: "/tmp" },
    });
    reconcilerMocks.mockResolveGitHubToken.mockResolvedValue("tok");

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    resetGitHubRateLimitForTests();
    const budgetLog = { info: vi.fn() };
    const refusalLog = { warn: vi.fn() };
    setGitHubBudgetLogger(budgetLog);
    setGitHubRequestStatsLogger(refusalLog);
    const fetchStub = vi.fn(
      async () => new Response("{}", { status: 429, headers: { "retry-after": "780" } }),
    );
    vi.stubGlobal("fetch", fetchStub);
    const warn = vi.spyOn(app.log, "warn");
    const stop = startGitHubPRPoller(app);
    try {
      await vi.advanceTimersByTimeAsync(770_000);
      expect(fetchStub).toHaveBeenCalledTimes(1);
      expect(refusalLog.warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls.filter(([, msg]) => String(msg).includes("github"))).toEqual([]);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(budgetLog.info).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      setGitHubBudgetLogger(undefined);
      setGitHubRequestStatsLogger(undefined);
      resetGitHubRateLimitForTests();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
