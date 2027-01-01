// #4622 — after the feature's pull request has merged. GitHub stubbed, real DB.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { eq } from "drizzle-orm";
import type * as GitHubIntegrationModule from "../../src/services/github-integration.js";

const github = vi.hoisted(() => ({
  request: vi.fn(),
  getIssueState: vi.fn(),
  listIssueComments: vi.fn(),
  createComment: vi.fn(),
  closeIssue: vi.fn(),
  getPullRequestByNumber: vi.fn(),
}));

vi.mock("../../src/services/github-request.js", () => ({ githubRequest: github.request }));
vi.mock("../../src/services/github-write.js", async (io) => ({
  ...(await io<object>()),
  getIssueState: github.getIssueState,
  listIssueComments: github.listIssueComments,
  createComment: github.createComment,
  closeIssue: github.closeIssue,
  getPullRequestByNumber: github.getPullRequestByNumber,
}));
vi.mock("../../src/services/host-git.js", async (io) => ({
  ...(await io<object>()),
  resolveRepoRef: vi.fn(async () => ({ owner: "o", repo: "r" })),
}));
vi.mock("../../src/services/github-integration.js", async (io) => ({
  ...(await io<typeof GitHubIntegrationModule>()),
  resolveGitHubToken: vi.fn(async () => "tok"),
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { projects, tasks, taskParts } = await import("../../src/db/schema.js");
const { processFeatureFinishes } = await import("../../src/services/task-feature-finish.js");
const { planFeatureFinish } = await import("../../src/services/task-feature-sub-issues.js");
const { featureBuildHold } = await import("../../src/services/task-feature-hold.js");
const { closeIssueOnMerge } = await import("../../src/services/task-github-sync.js");

const tmpDb = path.join(os.tmpdir(), `task-feature-finish-test-${process.pid}.db`);
const url = (n: number) => `https://github.com/o/r/issues/${n}`;

describe("planFeatureFinish", () => {
  const open = [8, 9].map((number) => ({ number, open: true }));
  const part = (issueNumber: number | null, state: string) =>
    ({ issueNumber, state }) as Parameters<typeof planFeatureFinish>[0][number];

  it("counts a part dropped and planned again under a new key once", () => {
    const parts = [part(8, "dropped"), part(8, "merged"), part(9, "merged")];
    expect(planFeatureFinish(parts, open)).toEqual({ close: [8, 9], closeEpic: true });
  });

  it("keeps a sub-issue open when a later part of it was dropped", () => {
    const parts = [part(8, "merged"), part(8, "dropped"), part(9, "merged")];
    expect(planFeatureFinish(parts, open)).toEqual({ close: [9], closeEpic: false });
  });

  it("keeps the epic open while something of it is missing", () => {
    const parts = [part(8, "merged"), part(null, "merged")];
    expect(planFeatureFinish(parts, open)).toEqual({ close: [8], closeEpic: false });
    expect(planFeatureFinish([part(null, "dropped")], []).closeEpic).toBe(false);
  });

  it("never names a number that is not a sub-issue of the epic", () => {
    expect(planFeatureFinish([part(999, "merged")], open).close).toEqual([]);
  });
});

describe("processFeatureFinishes", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let projectId: number;
  let closed: Set<number>;
  let comments: Map<number, { body: string; updatedAt: number }[]>;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    app.db.delete(tasks).run();
    projectId = app.db.insert(projects).values({ name: "p", cwd: "/srv/p" }).returning().get().id;
    closed = new Set();
    comments = new Map();
    for (const mock of Object.values(github)) mock.mockReset();
    github.request.mockImplementation(async () =>
      [8, 9].map((number) => ({
        number,
        title: `s${number}`,
        state: closed.has(number) ? "closed" : "open",
        html_url: url(number),
      })),
    );
    github.getIssueState.mockImplementation(async (_t, _o, _r, n: number) => ({
      state: closed.has(n) ? "closed" : "open",
    }));
    // As GitHub does it: `since` filters, and its clock, in whole seconds, is
    // behind this host's.
    github.listIssueComments.mockImplementation(
      async (_t, _o, _r, n: number, opts?: { since?: string }) =>
        (comments.get(n) ?? []).filter(
          (c) => !opts?.since || c.updatedAt >= Date.parse(opts.since),
        ),
    );
    github.createComment.mockImplementation(async (_t, _o, _r, n: number, body: string) => {
      const updatedAt = Math.floor((Date.now() - 30_000) / 1000) * 1000;
      comments.set(n, [...(comments.get(n) ?? []), { body, updatedAt }]);
    });
    github.closeIssue.mockImplementation(async (_t, _o, _r, n: number) => {
      closed.add(n);
    });
  });

  function setup(secondState: "merged" | "dropped" | "review") {
    const insert = (issueNumber: number, extra: Partial<typeof tasks.$inferInsert>) =>
      app.db
        .insert(tasks)
        .values({
          projectId,
          issueNumber,
          title: `t${issueNumber}`,
          htmlUrl: url(issueNumber),
          ...extra,
        })
        .returning()
        .get();
    const epic = insert(7, {
      status: "done",
      featureMode: true,
      prNumber: 40,
      prUrl: "https://github.com/o/r/pull/40",
      mergedAt: new Date(),
    });
    const sub = { parentIssueRepo: "o/r", parentIssueNumber: 7 };
    const first = insert(8, { status: "ready", ...sub });
    const second = insert(9, { status: "backlog", ...sub });
    app.db
      .insert(taskParts)
      .values([
        { taskId: epic.id, key: "a", title: "A", issueNumber: 8, state: "merged" },
        {
          taskId: epic.id,
          key: "b",
          title: "B",
          issueNumber: 9,
          state: secondState,
          prNumber: secondState === "review" ? 41 : null,
        },
      ])
      .run();
    const row = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
    return { epic: () => row(epic.id), first: () => row(first.id), second: () => row(second.id) };
  }

  it("closes every sub-issue and the epic when all parts merged", async () => {
    const t = setup("merged");
    expect(featureBuildHold(app.db, t.first())).not.toBeNull();
    await processFeatureFinishes(app);

    expect([...closed].sort()).toEqual([7, 8, 9]);
    expect(comments.get(8)![0].body).toContain("https://github.com/o/r/pull/40");
    expect(t.first().status).toBe("done");
    expect(t.second().status).toBe("done");
    expect(t.first().archivedAt).not.toBeNull();
    expect(t.second().archivedAt).not.toBeNull();
    expect(t.epic().featureFinishedAt).not.toBeNull();
    expect(featureBuildHold(app.db, t.first())).toBeNull();
  });

  it("leaves a dropped part's sub-issue and the epic open, to be claimed again", async () => {
    const t = setup("dropped");
    await processFeatureFinishes(app);

    expect([...closed]).toEqual([8]);
    expect(t.first().status).toBe("done");
    expect(t.second().status).toBe("backlog");
    expect(t.second().archivedAt).toBeNull();
    expect(featureBuildHold(app.db, t.second())).toBeNull();
    await closeIssueOnMerge(app, t.epic(), { cwd: "/srv/p", hostId: "local" });
    expect(closed.has(7)).toBe(false);
  });

  it("asks GitHub about a part merged just before the feature was", async () => {
    setup("review");
    github.getPullRequestByNumber.mockResolvedValue({ merged: true });
    await processFeatureFinishes(app);
    expect([...closed].sort()).toEqual([7, 8, 9]);
  });

  it("repeats after a failed close without a second comment", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = setup("merged");
    github.closeIssue.mockRejectedValueOnce(new Error("502"));
    await processFeatureFinishes(app);
    expect(t.epic().featureFinishedAt).toBeNull();
    expect(t.epic().githubSyncError).toContain("502");
    expect(featureBuildHold(app.db, t.first())).not.toBeNull();

    vi.advanceTimersByTime(2 * 60_000);
    await processFeatureFinishes(app);
    expect([...closed].sort()).toEqual([7, 8, 9]);
    expect(comments.get(8)).toHaveLength(1);
    expect(t.epic().featureFinishedAt).not.toBeNull();
    expect(t.epic().githubSyncError).toBeNull();

    github.closeIssue.mockClear();
    await processFeatureFinishes(app);
    expect(github.closeIssue).not.toHaveBeenCalled();
  });
});
