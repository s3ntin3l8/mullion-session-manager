// #2752/#2776 — a re-armed inconclusive review, and a human re-review of a
// concluded one, are numbered distinctly in the stored `review_findings`, for a
// Hermes run and for a CLI reviewer session (ingest → re-arm → ingest), with a
// small harness: the Hermes poll and the GitHub edges are the only ones faked.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import { repoRefMocks } from "../helpers/pr-review-defaults.js";
import type * as HermesTaskReview from "../../src/services/hermes-task-review.js";
import {
  closeOpenApps,
  fakeInfo,
  mockChildProcessFactory,
  mockNodePtyFactory,
  openApp,
} from "../helpers/task-reconciler-harness.js";

const {
  mockHermesUsable,
  mockDispatchTaskReview,
  mockPollTaskReview,
  mockStopHermesRun,
  mockCreatePrReview,
} = vi.hoisted(() => ({
  mockHermesUsable: vi.fn().mockReturnValue(true),
  mockDispatchTaskReview: vi.fn(),
  mockPollTaskReview: vi.fn(),
  mockStopHermesRun: vi.fn(),
  mockCreatePrReview: vi.fn(),
}));
vi.mock("../../src/services/hermes-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hermesTaskReviewerUsable: mockHermesUsable,
}));
vi.mock("../../src/services/hermes-task-review.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  dispatchTaskReview: mockDispatchTaskReview,
  pollTaskReview: mockPollTaskReview,
  stopHermesRunQuietly: mockStopHermesRun,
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
  resolveReviewerToken: vi.fn().mockResolvedValue(null),
  resolveMullionReviewLogins: vi.fn().mockResolvedValue(new Set()),
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPullRequestByNumber: mockGetPullRequestByNumber,
  // The PR review post is the network edge this test must not reach.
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
const { reannounceInconclusiveReviewsAfterGrace } =
  await import("../../src/services/task-late-findings.js");
const { taskReviewFindingsPath } = await import("../../src/services/task-prompt.js");
const { projects, tasks, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

// Load the app up front: openApp() imports it lazily, and the first test
// would otherwise pay that import inside its own timeout.
await import("../../src/app.js");

// test/setup.ts gives every test file its own temp DATABASE_URL.
beforeAll(() => vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true"));
afterAll(() => {
  closeDb();
  vi.unstubAllEnvs();
});
afterEach(closeOpenApps);
beforeEach(() => {
  mockPollTaskReview.mockReset();
  mockStopHermesRun.mockReset();
  mockCreatePrReview.mockReset().mockResolvedValue({ id: 1, htmlUrl: "https://x/pr/9#r1" });
  mockResolveRepoRef.mockReset().mockResolvedValue({ owner: "o", repo: "r" });
  mockResolveGitHubToken.mockReset().mockResolvedValue("tok");
  mockFetchRuns.mockReset().mockResolvedValue([]);
});

describe("re-armed review round heading (#2752)", () => {
  beforeEach(() => {
    mockGetPullRequestByNumber.mockReset().mockResolvedValue({
      number: 9,
      htmlUrl: "https://x/pull/9",
      nodeId: "n",
      draft: true,
      headSha: "sha1",
    });
  });

  // An app with a Hermes-reviewed project, whose run poll errors this tick,
  // and a maker for reviewing tasks with a run (on sha1) in it.
  async function hermesProject(name: string) {
    const app = await openApp();
    mockPollTaskReview.mockResolvedValue({ status: "error", terminal: true, gone: false });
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
    const make = (overrides: Partial<typeof tasks.$inferInsert>) =>
      app.db
        .insert(tasks)
        .values({
          projectId,
          title: "hermes reviewed",
          body: "some spec",
          status: "reviewing",
          reviewingAt: new Date(),
          prNumber: 9,
          worktreePath: "/tmp",
          agentCommand: "codex",
          reviewRunId: "run_1",
          reviewRunDispatchedAt: new Date(),
          reviewRunHeadSha: "sha1",
          ...overrides,
        })
        .returning()
        .get().id;
    const get = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).get();
    return { app, make, get };
  }

  it("stores two different headings for an inconclusive review and its re-armed retry", async () => {
    const { app, make, get } = await hermesProject("p-rearm");
    const first = make({});
    const retry = make({
      reviewRunId: "run_2",
      lastReviewVerdict: "inconclusive",
      inconclusiveReviewRearmCount: 1,
      reviewFindings: "## Round 1\n\nfirst attempt",
    });

    await reconcileTasks(app);

    expect(get(first)?.reviewFindings).toMatch(/^## Round 1\n\n/);
    const stored = get(retry)?.reviewFindings ?? "";
    expect(stored).toContain("## Round 1\n\nfirst attempt");
    expect(stored).toContain("## Round 1 (retry 2)");
    // The posted PR review body carries the same distinct heading, after the
    // hidden dedupe marker the review post adds (#2749).
    // The exhausted re-arm also posts a "review-inconclusive" notice after the
    // review post in the same tick, so look the review post up by its heading.
    const postedBodies = mockCreatePrReview.mock.calls.map((c) => c[4].body as string);
    expect(postedBodies).toContainEqual(
      expect.stringMatching(/^<!-- mullion-review-post:\d+-\d+ -->\n## Round 1 \(retry 2\)\n\n/),
    );
  });

  it("gives a human re-review of an approved round a distinct heading (#2776)", async () => {
    const { app, make, get } = await hermesProject("p-rereview");
    const id = make({
      title: "hermes re-reviewed",
      reviewRunId: "run_3",
      lastReviewVerdict: "approved",
      inconclusiveReviewRearmCount: 0,
      reviewFindings: "## Round 1\n\nfirst verdict",
    });

    await reconcileTasks(app);

    const stored = get(id)?.reviewFindings ?? "";
    const headings = stored.split("\n").filter((l) => l.startsWith("## Round "));
    expect(headings).toEqual(["## Round 1", "## Round 1 (re-review 2)"]);
  });
});

/**
 * A reviewing task with a worker and two reviewer sessions, the first one
 * reviewing; every session reports a finished turn.
 */
async function reviewingTask(name: string, title: string) {
  const app = await openApp();
  const project = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { allowDuplicate: true, createDir: true, name, cwd: "/tmp" },
  });
  const mk = async () =>
    (
      await app.inject({
        method: "POST",
        url: "/api/sessions",
        payload: { projectId: project.json().id, command: "bash" },
      })
    ).json().id as number;
  const workerId = await mk();
  const firstReviewer = await mk();
  const secondReviewer = await mk();
  const task = app.db
    .insert(tasks)
    .values({
      projectId: project.json().id,
      title,
      status: "reviewing",
      sessionId: workerId,
      reviewSessionId: firstReviewer,
      worktreePath: "/tmp",
      agentCommand: "claude",
      prNumber: 9,
      claimedAt: new Date(),
    })
    .returning()
    .get();
  const finished = () => fakeInfo({ lastTurnEndedAt: Date.now(), workFinishedAt: Date.now() });
  vi.spyOn(app.pty, "get").mockImplementation(() => ({ toInfo: finished }) as never);
  const get = () => app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()!;
  const set = (values: Partial<typeof tasks.$inferInsert>) =>
    app.db.update(tasks).set(values).where(eq(tasks.id, task.id)).run();
  const headings = () =>
    (get().reviewFindings ?? "").split("\n").filter((l) => l.startsWith("## Round "));
  const findingsFile = () =>
    taskReviewFindingsPath(path.dirname(app.pty.hookSocketPath), task.id, 0);
  return { app, firstReviewer, secondReviewer, get, set, headings, findingsFile };
}

describe("CLI reviewer re-armed round heading", () => {
  beforeEach(async () => {
    // A CLI review has no run: the real stop ignores its null run id.
    const real = await vi.importActual<typeof HermesTaskReview>(
      "../../src/services/hermes-task-review.js",
    );
    mockStopHermesRun.mockImplementation(real.stopHermesRunQuietly);
    mockGetPullRequestByNumber.mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/o/r/pull/9",
      nodeId: "PR_node9",
      draft: false,
      headSha: "sha-head",
    });
  });

  it("stores distinct headings across inconclusive ingest, sweep re-arm and the next ingest", async () => {
    const { app, firstReviewer, secondReviewer, get, set, headings, findingsFile } =
      await reviewingTask("p-cli-rearm", "cli reviewer, re-armed");

    app.db
      .update(sessions)
      .set({ createdAt: new Date(Date.now() - 3 * 60 * 60_000) })
      .where(eq(sessions.id, firstReviewer))
      .run();
    // 1. The reviewer exits without a findings file: inconclusive ingest.
    await reconcileTasks(app);
    expect(get().lastReviewVerdict).toBe("inconclusive");
    expect(headings()).toEqual(["## Round 1"]);

    // 2. The grace window passes and the sweep re-arms.
    set({ lastReviewVerdictAt: new Date(Date.now() - 2 * 60 * 60_000) });
    await reannounceInconclusiveReviewsAfterGrace(app);
    expect(get().inconclusiveReviewRearmCount).toBe(1);
    expect(get().reviewSessionId).toBeNull();

    // 3. A fresh reviewer answers: the second ingest gets a distinct heading.
    set({ reviewSessionId: secondReviewer });
    fs.writeFileSync(
      findingsFile(),
      JSON.stringify({ verdict: "approved", summary: "Second attempt." }),
    );
    await reconcileTasks(app);
    expect(get().lastReviewVerdict).toBe("approved");
    expect(headings()).toEqual(["## Round 1", "## Round 1 (retry 2)"]);
  });

  it("gives a human re-review of a concluded round a distinct heading (#2776)", async () => {
    const { app, secondReviewer, get, set, headings, findingsFile } = await reviewingTask(
      "p-cli-rereview",
      "cli reviewer, human re-review",
    );

    fs.writeFileSync(findingsFile(), JSON.stringify({ verdict: "approved", summary: "First." }));
    await reconcileTasks(app);
    expect(get().lastReviewVerdict).toBe("approved");
    expect(headings()).toEqual(["## Round 1"]);

    // A human re-reviews the concluded round: a fresh CLI reviewer answers.
    set({
      status: "reviewing",
      reviewSessionId: secondReviewer,
      reviewFindingsIngestedSessionId: null,
      lastReviewVerdict: null,
      lastReviewVerdictAt: null,
    });
    fs.writeFileSync(findingsFile(), JSON.stringify({ verdict: "approved", summary: "Second." }));
    await reconcileTasks(app);
    expect(get().reviewFindings).toContain("Second.");
    expect(headings()).toEqual(["## Round 1", "## Round 1 (re-review 2)"]);
  });
});
