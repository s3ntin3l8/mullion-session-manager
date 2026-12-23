// The poller's per-repo schedule, run against the real github.ts client with a
// counting fetch stub that honours ETags.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import type * as SettingsModule from "../../src/services/settings.js";

const mockResolveToken = vi.hoisted(() => vi.fn());

vi.mock("../../src/services/github-integration.js", () => ({
  resolveGitHubToken: mockResolveToken,
  resolveChecksReadToken: async () => null,
}));
vi.mock("../../src/services/git-remote.js", () => ({
  // "/repos/<name>" -> o/<name>
  parseGitRemote: (cwd: string) => ({ owner: "o", repo: cwd.split("/").pop() }),
}));
vi.mock("../../src/services/github-pr-reviews.js", () => ({
  enrichPrsWithReviewState: async () => undefined,
}));
vi.mock("../../src/services/relay-review-state.js", () => ({
  annotateRelayReviewState: async (_app: unknown, prs: unknown) => prs,
}));
vi.mock("../../src/services/github-ws-broadcast.js", () => ({ broadcastToProject: vi.fn() }));
vi.mock("../../src/services/settings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof SettingsModule>();
  return { ...actual, getStoredSettings: () => actual.DEFAULT_SETTINGS };
});

import { startGitHubPRPoller } from "../../src/services/github-pr-poller.js";
import {
  clearDefaultBranchNameCacheForTests,
  getCachedDefaultBranchCi,
  getPRsStatus,
  refreshDefaultBranchCi,
  setRepoPollInterval,
  setRepoPRsStatus,
} from "../../src/services/github.js";
import {
  clearConditionalStoreForTests,
  conditionalGet,
  getConditionalStoreSizeForTests,
  MAX_CONDITIONAL_ENTRIES,
} from "../../src/services/github-conditional.js";
import { registerGitHubTokenIdentity } from "../../src/services/github-token-identity.js";
import { githubRequest } from "../../src/services/github-request.js";
import { resetGitHubRateLimitForTests } from "../../src/services/github-fetch.js";
import {
  githubRequestStats,
  resetGitHubRequestStatsForTests,
} from "../../src/services/github-request-stats.js";

interface Call {
  path: string;
  ifNoneMatch: string | undefined;
  status: number;
}

let calls: Call[] = [];
// Path → replacement answer; `etag` drives the 304s.
let overrides = new Map<string, { status?: number; etag?: string; body?: unknown }>();
// Repo names with one open PR.
let openPr = new Set<string>();

function answer(path: string): { status?: number; etag?: string; body?: unknown } {
  const override = overrides.get(path);
  if (override) return override;
  const name = path.split("/")[3]!.split("?")[0]!;
  if (path.includes("/pulls?")) {
    const pr = {
      number: 1,
      title: "t",
      html_url: "u",
      user: null,
      head: { sha: "abc", ref: "feat", repo: { full_name: `o/${name}` } },
      base: { ref: "main" },
    };
    return { etag: `"pulls"`, body: openPr.has(name) ? [pr] : [] };
  }
  if (path.includes("/actions/runs?")) {
    const run = { name: "CI", status: "completed", conclusion: "success", html_url: "r" };
    return { etag: `"runs"`, body: { workflow_runs: [{ ...run, head_sha: "abc" }] } };
  }
  return { body: { default_branch: "main" } };
}

const fetchStub = vi.fn(async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const path = `${url.pathname}${url.search}`;
  const ifNoneMatch = (init?.headers as Record<string, string>)["If-None-Match"];
  const { status = 200, etag, body } = answer(path);
  const code = etag && ifNoneMatch === etag ? 304 : status;
  calls.push({ path, ifNoneMatch, status: code });
  return new Response(code === 304 || code === 204 ? null : JSON.stringify(body ?? {}), {
    status: code,
    headers: etag ? { etag } : {},
  });
});

const rows: { id: number; cwd: string; hostId: string }[] = [];
let cleanup: (() => void) | null = null;

function addRepo(name: string): void {
  rows.push({ id: rows.length + 1, cwd: `/repos/${name}`, hostId: "local" });
}

function start(): FastifyInstance {
  const app = {
    db: { select: () => ({ from: () => ({ all: () => rows, where: () => ({ all: () => [] }) }) }) },
    log: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    config: {
      GITHUB_POLL_INTERVAL_ACTIVE: 15,
      GITHUB_POLL_INTERVAL_QUIET: 60,
      GITHUB_POLL_INTERVAL_QUIET_WEBHOOK: 300,
      GITHUB_POLL_STALE_THRESHOLD: 300,
    },
    pty: { projectSessions: () => [], get: () => undefined },
  } as unknown as FastifyInstance;
  cleanup = startGitHubPRPoller(app);
  return app;
}

/** Refreshes of one repo: each reads its open PR list exactly once. */
function refreshes(name: string): number {
  return calls.filter((c) => c.path.startsWith(`/repos/o/${name}/pulls?`)).length;
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchStub);
  calls = [];
  overrides = new Map();
  openPr = new Set();
  rows.length = 0;
  mockResolveToken.mockReset();
  mockResolveToken.mockResolvedValue("tok");
  clearConditionalStoreForTests();
  clearDefaultBranchNameCacheForTests();
  resetGitHubRateLimitForTests();
  resetGitHubRequestStatsForTests();
});

afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("per-repository cadence", () => {
  it("counts every poll request as the pr-poller caller", async () => {
    addRepo("a");
    start();
    await advance(61_000);

    const { requests } = githubRequestStats();
    expect(requests.length).toBeGreaterThan(0);
    expect(new Set(requests.map((r) => r.caller))).toEqual(new Set(["pr-poller"]));
  });

  it("costs under 15% of one shared timer for 1 active and 22 quiet repositories", async () => {
    openPr.add("busy");
    addRepo("busy");
    for (let i = 0; i < 22; i++) addRepo(`quiet${i}`);
    const app = start();
    const tracker = app.githubActivityTracker!;
    for (const row of rows) tracker.recordWebhook(`o/${row.cwd.split("/").pop()}`);

    for (let elapsed = 0; elapsed < 3_600_000; elapsed += 240_000) {
      await advance(240_000);
      tracker.recordWebhook("o/busy");
    }

    // One shared 15s timer: 240 sweeps of 3 requests per quiet repo and 4 for
    // the one with an open PR.
    const before = 240 * (22 * 3 + 4);
    expect(calls.length).toBeGreaterThan(1_000);
    expect(calls.length).toBeLessThan(before * 0.15);
    // The active one kept its 15s, so the saving is not from slowing it down.
    expect(refreshes("busy")).toBeGreaterThan(230);
    expect(refreshes("quiet0")).toBeLessThan(25);
  });

  it("refreshes only the active repository every 15 seconds", async () => {
    openPr.add("busy");
    addRepo("busy");
    addRepo("calm");
    start();
    await advance(10_000);
    calls = [];
    await advance(45_000);
    expect(refreshes("busy")).toBe(3);
    expect(refreshes("calm")).toBe(0);
  });

  it("refreshes only the repository a webhook names, 2 seconds later", async () => {
    addRepo("a");
    addRepo("b");
    const app = start();
    await advance(10_000);
    calls = [];
    app.githubActivityTracker!.markDirty("O/A");
    await advance(1_900);
    expect(calls).toHaveLength(0);
    await advance(200);
    expect(refreshes("a")).toBe(1);
    expect(refreshes("b")).toBe(0);
  });

  it("keeps a quiet repository without webhooks at 60 seconds past the stale threshold", async () => {
    addRepo("calm");
    start();
    await advance(600_000);
    calls = [];
    await advance(600_000);
    expect(refreshes("calm")).toBe(10);
  });

  it("gains and loses timers as projects are added, re-pointed and removed", async () => {
    addRepo("a");
    start();
    await advance(1_000);
    addRepo("b");
    await advance(61_000);
    expect(refreshes("b")).toBeGreaterThan(0);

    rows[1]!.cwd = "/repos/c";
    await advance(61_000);
    expect(refreshes("c")).toBeGreaterThan(0);

    rows.pop();
    await advance(61_000);
    calls = [];
    await advance(180_000);
    expect(refreshes("b") + refreshes("c")).toBe(0);
    expect(refreshes("a")).toBeGreaterThan(0);
  });

  it("reschedules a repository whose refresh failed", async () => {
    addRepo("a");
    mockResolveToken.mockRejectedValueOnce(new Error("boom"));
    overrides.set("/repos/o/a/pulls?state=open&per_page=100", { status: 500 });
    start();
    await advance(180_500);
    expect(refreshes("a")).toBeGreaterThanOrEqual(2);
  });

  it("retunes timers already running when the settings change", async () => {
    addRepo("a");
    const app = start();
    await advance(1_000);
    const tracker = app.githubActivityTracker!;
    tracker.setIntervals({
      activeIntervalMs: 15_000,
      quietIntervalMs: 10_000,
      staleThresholdMs: 300_000,
    });
    calls = [];
    await advance(30_000);
    expect(refreshes("a")).toBe(3);
  });

  it("refreshes a quiet repository at once when Mullion writes to one of its PRs", async () => {
    addRepo("a");
    const app = start();
    app.githubActivityTracker!.recordWebhook("o/a");
    await advance(200_000);
    calls = [];

    overrides.set("/repos/o/a/issues/1/labels", { body: [] });
    await githubRequest("tok", "o", "a", "POST", "/issues/1/labels", {});
    await advance(3_000);
    expect(refreshes("a")).toBe(0);

    overrides.set("/repos/o/a/pulls", { status: 201, body: {} });
    await githubRequest("tok", "o", "a", "POST", "/pulls", {});
    await advance(3_000);
    expect(refreshes("a")).toBe(1);
  });

  it("keeps PRs and CI through a 304 and replaces them on a 200", async () => {
    openPr.add("a");
    addRepo("a");
    start();
    await advance(1_000);
    const first = structuredClone(getPRsStatus("o", "a"));
    expect(first?.prs[0]).toMatchObject({ number: 1, ciStatus: "success" });

    await advance(15_000);
    const second = calls.slice(-2);
    expect(second.map((c) => c.status)).toEqual([304, 304]);
    expect(getPRsStatus("o", "a")).toEqual(first);
    expect(getCachedDefaultBranchCi("o", "a")).toBe("success");

    overrides.set("/repos/o/a/pulls?state=open&per_page=100", { etag: `"pulls2"`, body: [] });
    await advance(15_000);
    expect(getPRsStatus("o", "a")?.prs).toEqual([]);
  });
});

describe("conditional requests", () => {
  const path = "/repos/o/a/pulls?state=open";
  const get = (token: string) => conditionalGet(token, path, (body) => body);

  it("sends the stored ETag for a renewed token, never for another identity", async () => {
    registerGitHubTokenIdentity("ghs_old", "app:1:read:o/a");
    registerGitHubTokenIdentity("ghs_new", "app:1:read:o/a");
    await get("ghs_old");
    await get("ghs_new");
    await get("ghp_someone_else");
    expect(calls.map((c) => c.ifNoneMatch)).toEqual([undefined, `"pulls"`, undefined]);
  });

  it("stores nothing without an ETag and stays bounded", async () => {
    overrides.set(path, { body: [] });
    await get("tok");
    expect(getConditionalStoreSizeForTests()).toBe(0);
    overrides.set(path, { etag: `"x"`, body: [] });
    for (let i = 0; i <= MAX_CONDITIONAL_ENTRIES; i++) await get(`tok${i}`);
    expect(getConditionalStoreSizeForTests()).toBe(MAX_CONDITIONAL_ENTRIES);
  });
});

describe("the default branch name", () => {
  const repoInfo = () => calls.filter((c) => c.path === "/repos/o/d").length;

  it("is cached for an hour", async () => {
    await refreshDefaultBranchCi("tok", "o", "d");
    await advance(59 * 60_000);
    await refreshDefaultBranchCi("tok", "o", "d");
    expect(repoInfo()).toBe(1);
    await advance(2 * 60_000);
    await refreshDefaultBranchCi("tok", "o", "d");
    expect(repoInfo()).toBe(2);
  });

  it("is read again early when the runs lookup answers 404", async () => {
    await refreshDefaultBranchCi("tok", "o", "d");
    overrides.set("/repos/o/d/actions/runs?branch=main&per_page=100", { status: 404 });
    await refreshDefaultBranchCi("tok", "o", "d");
    expect(repoInfo()).toBe(2);
  });

  it("is not read on every lookup while the runs lookup keeps answering 404", async () => {
    overrides.set("/repos/o/d/actions/runs?branch=main&per_page=100", { status: 404 });
    for (let i = 0; i < 3; i++) await refreshDefaultBranchCi("tok", "o", "d");
    expect(repoInfo()).toBe(1);
  });
});

describe("staleness", () => {
  it("is judged against the repository's own interval", async () => {
    const data = { prs: [], prSummary: { total: 0, pass: 0, fail: 0, pending: 0, unknown: 0 } };
    setRepoPollInterval("o", "slow", 3_600_000);
    setRepoPRsStatus("o", "slow", data);
    await advance(3_600_000);
    expect(getPRsStatus("o", "slow")?.stale).toBeUndefined();
    await advance(20_000);
    expect(getPRsStatus("o", "slow")?.stale).toBe(true);
  });
});
