// #4096 — a review run that ended on the provider's rate limit is an outage:
// no verdict, no round, no return to the worker; the opt-in retry fires once
// per reset window. Only the Hermes HTTP client is faked.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import { repoRefMocks } from "../helpers/pr-review-defaults.js";
import {
  closeOpenApps,
  mockChildProcessFactory,
  mockNodePtyFactory,
  openApp,
} from "../helpers/task-reconciler-harness.js";

const { mockHermesUsable, mockPostRun, mockGetRun, mockCreatePrReview } = vi.hoisted(() => ({
  mockHermesUsable: vi.fn().mockReturnValue(true),
  mockPostRun: vi.fn(),
  mockGetRun: vi.fn(),
  mockCreatePrReview: vi.fn(),
}));
vi.mock("../../src/services/hermes-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hermesTaskReviewerUsable: mockHermesUsable,
}));
vi.mock("../../src/services/hermes-client.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveHermesConfig: () => ({ root: "http://hermes.test" }),
  checkHealth: vi.fn().mockResolvedValue(undefined),
  postRun: mockPostRun,
  getRun: mockGetRun,
}));

const { mockResolveRepoRef, mockResolveGitHubToken, mockGetPullRequestByNumber, mockFetchRuns } =
  vi.hoisted(() => ({
    mockResolveRepoRef: vi.fn(),
    mockResolveGitHubToken: vi.fn(),
    mockGetPullRequestByNumber: vi.fn(),
    mockFetchRuns: vi.fn(),
  }));
vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...repoRefMocks(mockResolveRepoRef),
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: mockResolveGitHubToken,
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPullRequestByNumber: mockGetPullRequestByNumber,
  createPullRequestReview: mockCreatePrReview,
}));
vi.mock("../../src/services/github.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchRunsForHead: mockFetchRuns,
}));

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

const { closeDb } = await import("../../src/db/client.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { projects, tasks } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const LIMIT_ERROR =
  "HTTP 429: The usage limit has been reached (weekly, resets in 10h 47m). Limit resets at 01:00";

await import("../../src/app.js");

describe("Hermes review provider rate limit", () => {
  beforeAll(() => vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true"));
  afterAll(() => {
    closeDb();
    vi.unstubAllEnvs();
  });
  afterEach(closeOpenApps);
  beforeEach(() => {
    mockGetRun.mockReset();
    mockPostRun.mockReset().mockResolvedValue({ runId: "run_2", replayed: false });
    mockCreatePrReview.mockReset().mockResolvedValue({ id: 1 });
    mockResolveRepoRef.mockReset().mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockReset().mockResolvedValue("tok");
    mockGetPullRequestByNumber.mockReset().mockResolvedValue({
      number: 9,
      htmlUrl: "https://x/pull/9",
      nodeId: "n",
      draft: true,
      headSha: "sha1",
    });
    mockFetchRuns.mockReset().mockResolvedValue([]);
  });

  async function setup(name: string, autoRetry = false) {
    const app = await openApp();
    // Settings live in the file's one database: set it explicitly every time.
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      // These cases step through the CI wait, so keep it on.
      payload: { taskMaster: { reviewProviderAutoRetry: autoRetry, reviewDuringCi: false } },
    });
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name, cwd: "/tmp" },
    });
    const projectId = project.json().id as number;
    app.db
      .update(projects)
      .set({ defaultReviewAgent: "hermes" })
      .where(eq(projects.id, projectId))
      .run();
    const id = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "hermes reviewed",
        body: "some spec",
        status: "reviewing",
        reviewingAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
        prNumber: 9,
        worktreePath: "/tmp",
        agentCommand: "codex",
        reviewRunId: "run_1",
        reviewRunDispatchedAt: new Date(),
        reviewRunHeadSha: "sha1",
      })
      .returning()
      .get().id;
    const set = (values: Partial<typeof tasks.$inferInsert>) =>
      app.db.update(tasks).set(values).where(eq(tasks.id, id)).run();
    const get = () => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
    // A retry stamps a fresh `reviewingAt`, and the dispatch then waits for CI
    // from it; this lapses that wait.
    const lapseCiWait = () => set({ reviewingAt: new Date(Date.now() - 3 * 60 * 60 * 1000) });
    return { app, id, get, set, lapseCiWait };
  }

  it("holds a 429 run without a verdict, a round, a comment or a worker return", async () => {
    const { app, id, get } = await setup("p-limit");
    mockGetRun.mockResolvedValue({ runId: "run_1", status: "failed", error: LIMIT_ERROR });

    const before = Date.now();
    await reconcileTasks(app);
    const row = get();
    expect(row.status).toBe("reviewing");
    expect(row.reviewProviderLimitedRunId).toBe("run_1");
    // "resets in 10h 47m" wins over the clock time: no timezone to guess.
    const waitMs = row.reviewProviderResetAt!.getTime() - before;
    expect(waitMs).toBeGreaterThan((10 * 60 + 46) * 60_000);
    expect(waitMs).toBeLessThan((10 * 60 + 48) * 60_000);
    expect(row.lastReviewVerdict).toBeNull();
    expect(row.reviewFindings).toBeNull();
    expect(row.reviewRunIngestedId).toBeNull();
    expect(row.autoReturnRounds).toBe(0);
    expect(row.inconclusiveReviewRearmCount).toBe(0);
    expect(mockCreatePrReview).not.toHaveBeenCalled();

    // The next ticks neither re-poll the held run nor dispatch another.
    mockGetRun.mockClear();
    await reconcileTasks(app);
    expect(mockGetRun).not.toHaveBeenCalled();
    expect(mockPostRun).not.toHaveBeenCalled();

    const listed = (await app.inject({ method: "GET", url: "/api/tasks" }))
      .json()
      .find((t: { id: number }) => t.id === id);
    expect(listed.reviewProviderLimit).toEqual({
      resetAt: row.reviewProviderResetAt!.toISOString(),
    });
    expect(listed).not.toHaveProperty("reviewProviderLimitedRunId");
  });

  it("holds a limit with no reset time, and never retries it on its own", async () => {
    const { app, get, set } = await setup("p-no-reset", true);
    mockGetRun.mockResolvedValue({
      runId: "run_1",
      status: "failed",
      error: "HTTP 429: Too Many Requests",
    });
    await reconcileTasks(app);
    expect(get().reviewProviderLimitedRunId).toBe("run_1");
    expect(get().reviewProviderResetAt).toBeNull();
    set({ reviewingAt: new Date(Date.now() - 48 * 60 * 60 * 1000) });
    await reconcileTasks(app);
    expect(mockPostRun).not.toHaveBeenCalled();
    expect(get().reviewRunId).toBe("run_1");
  });

  it("treats other failures, and a 429 quoted in the reply, as inconclusive reviews", async () => {
    const { app, get } = await setup("p-genuine");
    mockGetRun.mockResolvedValue({
      runId: "run_1",
      status: "failed",
      error: "gateway crashed",
      output: "the fix handles HTTP 429 and usage limit reached",
    });
    await reconcileTasks(app);
    expect(get().reviewProviderLimitedRunId).toBeNull();
    expect(get().lastReviewVerdict).toBe("inconclusive");
  });

  it("does not retry on its own while the setting is off", async () => {
    const { app, get, set } = await setup("p-off");
    mockGetRun.mockResolvedValue({ runId: "run_1", status: "failed", error: LIMIT_ERROR });
    await reconcileTasks(app);
    set({ reviewProviderResetAt: new Date(Date.now() - 60 * 60 * 1000) });
    await reconcileTasks(app);
    await reconcileTasks(app);
    expect(mockPostRun).not.toHaveBeenCalled();
    expect(get().reviewRunId).toBe("run_1");
  });

  it("retries once at the reset, and not again for a window it already retried", async () => {
    const { app, get, set, lapseCiWait } = await setup("p-retry", true);
    mockGetRun.mockResolvedValue({ runId: "run_1", status: "failed", error: LIMIT_ERROR });
    await reconcileTasks(app);
    expect(get().reviewProviderLimitedRunId).toBe("run_1");

    // Not yet: the reset (plus margin) is still ahead.
    await reconcileTasks(app);
    expect(mockPostRun).not.toHaveBeenCalled();

    const reset = new Date(Date.now() - 10 * 60_000);
    set({ reviewProviderResetAt: reset });
    await reconcileTasks(app); // clears the held run
    expect(get().reviewRunId).toBeNull();
    lapseCiWait();
    await reconcileTasks(app);
    expect(mockPostRun).toHaveBeenCalledTimes(1);
    expect(get().reviewRunId).toBe("run_2");
    expect(get().reviewProviderLimitedRunId).toBeNull();
    expect(get().reviewProviderRetriedResetAt?.getTime()).toBe(
      Math.floor(reset.getTime() / 1000) * 1000,
    );
    expect(get().autoReturnRounds).toBe(0);
    expect(get().inconclusiveReviewRearmCount).toBe(0);

    // The retry meets the same limit, whose message names no later reset.
    mockGetRun.mockResolvedValue({ runId: "run_2", status: "failed", error: LIMIT_ERROR });
    await reconcileTasks(app);
    expect(get().reviewProviderLimitedRunId).toBe("run_2");
    set({ reviewProviderResetAt: reset });
    await reconcileTasks(app);
    await reconcileTasks(app);
    expect(mockPostRun).toHaveBeenCalledTimes(1);
    expect(get().reviewRunId).toBe("run_2");

    // A genuinely later window gets its own attempt.
    set({ reviewProviderResetAt: new Date(Date.now() - 5 * 60_000) });
    set({ reviewProviderRetriedResetAt: new Date(Date.now() - 24 * 60 * 60 * 1000) });
    mockPostRun.mockResolvedValue({ runId: "run_3", replayed: false });
    await reconcileTasks(app);
    lapseCiWait();
    await reconcileTasks(app);
    expect(mockPostRun).toHaveBeenCalledTimes(2);
  });

  it("does not touch a review whose limited run is no longer the task's own", async () => {
    const { app, get, set } = await setup("p-inflight", true);
    mockGetRun.mockResolvedValue({ runId: "run_2", status: "running", output: "" });
    set({
      reviewRunId: "run_2",
      reviewProviderLimitedRunId: "run_1",
      reviewProviderResetAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    await reconcileTasks(app);
    expect(mockPostRun).not.toHaveBeenCalled();
    expect(get().reviewRunId).toBe("run_2");
  });

  it("lets a human retry a held review, costing no round", async () => {
    const { app, id, get, lapseCiWait } = await setup("p-manual");
    mockGetRun.mockResolvedValue({ runId: "run_1", status: "failed", error: LIMIT_ERROR });
    await reconcileTasks(app);

    const res = await app.inject({ method: "POST", url: `/api/tasks/${id}/re-review` });
    expect(res.statusCode).toBe(200);
    expect(get().reviewRunId).toBeNull();
    expect(get().reviewProviderLimitedRunId).toBeNull();
    lapseCiWait();
    await reconcileTasks(app);
    expect(mockPostRun).toHaveBeenCalledTimes(1);
    expect(get().reviewRunId).toBe("run_2");
    expect(get().autoReturnRounds).toBe(0);
  });
});
