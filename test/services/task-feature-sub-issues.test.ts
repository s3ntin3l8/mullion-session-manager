// #4854 — what a feature build shows on its sub-issues before it ends: through
// the `pull_request` webhook, the sweep and the issue poll. GitHub stubbed.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type * as Github from "../../src/services/github.js";
import type * as GithubIntegration from "../../src/services/github-integration.js";
import type * as GithubWrite from "../../src/services/github-write.js";

const github = vi.hoisted(() => ({
  request: vi.fn(),
  graphql: vi.fn(),
  createComment: vi.fn(),
  listIssueComments: vi.fn(),
}));
vi.mock("../../src/services/github.js", async (io) => ({
  ...(await io<typeof Github>()),
  listIssueComments: github.listIssueComments,
}));
vi.mock("../../src/services/github-request.js", () => ({ githubRequest: github.request }));
vi.mock("../../src/services/github-integration.js", async (io) => ({
  ...(await io<typeof GithubIntegration>()),
  resolveGitHubToken: vi.fn(async () => "tok"),
}));
vi.mock("../../src/services/github-write.js", async (io) => ({
  ...(await io<typeof GithubWrite>()),
  githubGraphQL: github.graphql,
  createComment: github.createComment,
  getPullRequestByNumber: vi.fn(async () => ({ merged: false, state: "open" })),
}));

const { buildTestApp } = await import("../helpers/app.js");
const { projects, sessions, tasks, taskParts } = await import("../../src/db/schema.js");
const { createMatchingGitRepo, deliver, useWebhooksDb } =
  await import("../helpers/webhooks-routes.js");
const { setTaskParts } = await import("../../src/services/task-parts.js");
const { settleMergedParts } = await import("../../src/services/task-part-push.js");
const { syncUnlabeledIssueToLocal, FAILURE_REASON_LABEL_LOST } =
  await import("../../src/services/task-github-sync.js");
const { reconcileIssueStatus, resetIssueStatusStateForTests } =
  await import("../../src/services/task-issue-status.js");

const STATUSES = [
  { id: "backlog", name: "Backlog", category: { key: "backlog" } },
  { id: "planned", name: "Todo", category: { key: "planned" } },
  { id: "started", name: "In review", category: { key: "started" } },
];

describe("sub-issues of a feature build", () => {
  useWebhooksDb();
  // The plan update route refuses a host with Task Master off.
  beforeAll(() => void vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true"));
  afterAll(() => vi.unstubAllEnvs());

  /** Status id of each issue on the fake GitHub. */
  let shown: Map<number, string>;
  let comments: [number, string][];
  /** Every comment ever written; `comments` is emptied between steps. */
  let thread: [number, string][];

  beforeEach(() => {
    resetIssueStatusStateForTests();
    shown = new Map();
    comments = [];
    thread = [];
    github.createComment.mockReset().mockImplementation(async (_t, _o, _r, n, body) => {
      comments.push([n, body]);
      thread.push([n, body]);
    });
    github.listIssueComments
      .mockReset()
      .mockImplementation(async (_t, _o, _r, n) =>
        thread.filter(([on]) => on === n).map(([, body]) => ({ body })),
      );
    github.graphql.mockReset().mockImplementation(async (_t, query: string, vars) => {
      if (query.startsWith("mutation")) return shown.set(Number(vars.issueId), vars.statusId);
      const status = { id: shown.get(vars.number) ?? "backlog" };
      const issue = { id: String(vars.number), state: "OPEN", status };
      return { repository: { planningStatuses: { nodes: STATUSES }, issue } };
    });
  });

  /** Epic #7 with sub-issues #8 (held task, `ready`) and #9 (no task). */
  async function setup(repo: string, parts: [key: string, issue: number][]) {
    const url = (n: number) => `https://github.com/acme/${repo}/issues/${n}`;
    github.request
      .mockReset()
      .mockResolvedValue([8, 9].map((n) => ({ number: n, html_url: url(n) })));
    const app = await buildTestApp();
    app.db.delete(tasks).run();
    const cwd = createMatchingGitRepo("acme", repo);
    const project = app.db.insert(projects).values({ name: repo, cwd }).returning().get();
    const insert = (values: Partial<typeof tasks.$inferInsert> & { issueNumber: number }) =>
      app.db
        .insert(tasks)
        .values({ projectId: project.id, title: "t", htmlUrl: url(values.issueNumber), ...values })
        .returning()
        .get();
    const epic = insert({ issueNumber: 7, status: "ready", featureMode: true });
    const sub = insert({ issueNumber: 8, status: "ready" });
    app.db
      .insert(taskParts)
      .values(
        parts.map(([key, issueNumber], i) => ({
          taskId: epic.id,
          key,
          title: key,
          issueNumber,
          state: "review" as const,
          prNumber: 41 + i,
          prUrl: `https://github.com/acme/${repo}/pull/${41 + i}`,
        })),
      )
      .run();
    const merge = (number: number) =>
      deliver(app, "pull_request", {
        action: "closed",
        pull_request: { number, merged: true },
        repository: { full_name: `acme/${repo}` },
      });
    const poll = () => {
      const ref = { owner: "acme", repo };
      const status = STATUSES.find((s) => s.id === shown.get(8))!;
      const seen = { category: status.category.key, name: status.name };
      // Past the lag grace, so that only the recorded status can tell.
      reconcileIssueStatus(app, project.id, ref, 8, seen, true, Date.now() + 10 * 60_000);
      return app.db.select().from(tasks).where(eq(tasks.id, sub.id)).get()!;
    };
    /** The plan update, as the build's orchestrator session sends it. */
    const plan = (parts: [key: string, issue: number, dropped?: boolean][]) => {
      const session = app.db
        .insert(sessions)
        .values({ projectId: project.id, command: "claude" })
        .returning()
        .get();
      app.db
        .update(tasks)
        .set({ status: "in_progress", sessionId: session.id })
        .where(eq(tasks.id, epic.id))
        .run();
      return app.inject({
        method: "PUT",
        url: `/api/sessions/${session.id}/task-parts`,
        payload: {
          parts: parts.map(([key, issueNumber, dropped]) => ({
            key,
            title: key,
            issueNumber,
            dropped,
          })),
        },
      });
    };
    return { app, epic, merge, plan, poll, repo: `acme/${repo}`, projectId: project.id };
  }

  /** The epic's unstarted task loses its label: the build ends. */
  async function cancel(t: Awaited<ReturnType<typeof setup>>) {
    t.app.db
      .update(tasks)
      .set({ status: "ready", sessionId: null })
      .where(eq(tasks.id, t.epic.id))
      .run();
    const epic = t.app.db.select().from(tasks).where(eq(tasks.id, t.epic.id)).get()!;
    const project = t.app.db.select().from(projects).where(eq(projects.id, t.projectId)).get()!;
    await syncUnlabeledIssueToLocal(t.app, epic, project, FAILURE_REASON_LABEL_LOST);
  }

  const settled = () => new Promise((resolve) => setTimeout(resolve, 50));

  it("marks the sub-issue In review once, and takes it back when the build stops", async () => {
    const t = await setup("feature-stop", [
      ["a", 8],
      ["b", 9],
    ]);
    expect((await t.merge(41)).statusCode).toBe(200);
    await vi.waitFor(() => expect(shown.get(8)).toBe("started"));
    await t.merge(41);
    await settleMergedParts(t.app, { minAgeMs: 0 });
    await settled();
    expect(comments).toEqual([
      [
        8,
        "Merged into the feature branch of #7 in https://github.com/acme/feature-stop/pull/41. This issue closes when the feature is merged.",
      ],
    ]);
    expect(t.poll()).toMatchObject({ status: "ready", githubStatusSeen: "in_review" });

    comments.length = 0;
    await cancel(t);
    await vi.waitFor(() => expect(shown.get(8)).toBe("planned"));
    await settled();
    expect(comments.filter(([n]) => n !== 7)).toEqual([
      [8, "The feature build of #7 was stopped. This part is not on the default branch."],
    ]);
    expect(t.poll()).toMatchObject({ status: "ready", githubStatusSeen: "todo" });
  });

  it("waits for every part of a sub-issue, and moves one without a task to Backlog", async () => {
    const t = await setup("feature-cancel", [
      ["a", 9],
      ["b", 9],
      ["c", 999],
    ]);
    await t.merge(41);
    await t.merge(43);
    await settled();
    expect(github.graphql).not.toHaveBeenCalled();
    expect(comments).toEqual([]);

    await t.merge(42);
    await vi.waitFor(() => expect(shown.get(9)).toBe("started"));
    await settled();
    expect(comments.map(([n]) => n)).toEqual([9]);

    comments.length = 0;
    await cancel(t);
    await vi.waitFor(() => expect(shown.get(9)).toBe("backlog"));
    await settled();
    // The withdrawal also comments on the epic itself.
    expect(comments.map(([n]) => n).filter((n) => n !== 7)).toEqual([9]);
  });

  it("marks once across plan edits, takes it back, and marks nothing after a stop", async () => {
    const t = await setup("feature-replan", [
      ["a", 8],
      ["c", 9],
    ]);
    await t.merge(41);
    await vi.waitFor(() => expect(shown.get(8)).toBe("started"));
    await settled();
    const added = setTaskParts(t.app, t.epic.id, [
      { key: "a", title: "a", issueNumber: 8 },
      { key: "b", title: "b", issueNumber: 8 },
      { key: "c", title: "c", issueNumber: 9 },
    ]);
    expect(added.ok).toBe(true);

    // Part `b` merging completes #8 again: no second comment, no second write.
    comments.length = 0;
    github.graphql.mockClear();
    t.app.db
      .update(taskParts)
      .set({ state: "review", prNumber: 43 })
      .where(eq(taskParts.key, "b"))
      .run();
    await t.merge(43);
    await settled();
    expect(comments).toEqual([]);
    expect(github.graphql).not.toHaveBeenCalled();

    // No part names #8 any more; the stop finds its mark all the same.
    const cleared = setTaskParts(t.app, t.epic.id, [
      { key: "a", title: "a" },
      { key: "b", title: "b" },
      { key: "c", title: "c", issueNumber: 9 },
    ]);
    expect(cleared.ok).toBe(true);
    await cancel(t);
    await vi.waitFor(() => expect(shown.get(8)).toBe("planned"));
    await settled();
    expect(comments.map(([n]) => n).filter((n) => n !== 7)).toEqual([8]);

    comments.length = 0;
    await t.merge(42);
    await settled();
    expect(comments).toEqual([]);
    expect(shown.has(9)).toBe(false);
  });

  it("sets no status when the merge comment fails, as a stop could not take it back", async () => {
    const t = await setup("feature-no-comment", [["a", 8]]);
    github.createComment.mockRejectedValueOnce(new Error("boom"));
    await t.merge(41);
    await settled();
    expect(github.createComment).toHaveBeenCalledTimes(1);
    expect(shown.has(8)).toBe(false);
  });

  it("marks on a plan update that drops the last open part, also without issue statuses", async () => {
    const t = await setup("feature-drop", [
      ["a", 9],
      ["b", 9],
    ]);
    github.graphql.mockReset().mockResolvedValue({
      repository: { planningStatuses: { nodes: [] }, issue: null },
    });
    await t.merge(42);
    await settled();
    expect(comments).toEqual([]);

    // `b` stays the last planned part.
    const res = await t.plan([
      ["a", 9, true],
      ["b", 9],
    ]);
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(comments.map(([n]) => n)).toEqual([9]));
  });
});
