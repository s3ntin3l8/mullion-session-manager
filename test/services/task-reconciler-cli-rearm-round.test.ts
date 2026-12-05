// #2752/#2776 — a CLI reviewer's inconclusive ingest, the grace sweep's re-arm and the
// next ingest store distinct `## Round` headings. Its own file: the reconciler's
// test file is at its size ceiling.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach, beforeEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import { repoRefMocks } from "../helpers/pr-review-defaults.js";
import {
  closeOpenApps,
  fakeInfo,
  mockChildProcessFactory,
  mockNodePtyFactory,
  openApp,
} from "../helpers/task-reconciler-harness.js";

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockCreatePullRequestReview,
} = vi.hoisted(() => ({
  mockResolveRepoRef: vi.fn(),
  mockResolveGitHubToken: vi.fn(),
  mockGetPullRequestByNumber: vi.fn(),
  mockCreatePullRequestReview: vi.fn(),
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
  createPullRequestReview: mockCreatePullRequestReview,
}));
vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

// Loaded here, not inside the first test: openApp() imports it lazily.
await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { reannounceInconclusiveReviewsAfterGrace } =
  await import("../../src/services/task-late-findings.js");
const { taskReviewFindingsPath } = await import("../../src/services/task-prompt.js");
const { tasks, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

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
  // test/setup.ts gives this file its own temp database.
  beforeAll(() => {
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
  });

  afterAll(() => {
    closeDb();
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  afterEach(closeOpenApps);

  beforeEach(() => {
    mockCreatePullRequestReview.mockReset();
    mockCreatePullRequestReview.mockResolvedValue({ id: 1, htmlUrl: "https://x/pr/9#r1" });
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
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
