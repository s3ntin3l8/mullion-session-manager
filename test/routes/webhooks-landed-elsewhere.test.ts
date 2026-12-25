// An issue closed by another merged PR than its task's own (#4516), through the
// webhook route and the reconciler tick, with GitHub faked at the HTTP boundary.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { buildTestApp } from "../helpers/app.js";
import { projects, tasks } from "../../src/db/schema.js";
import { reconcileTasks } from "../../src/services/task-reconciler.js";
import { resetRepollLedgerForTests } from "../../src/services/task-merge-repoll.js";
import {
  connectPat,
  createMatchingGitRepo,
  deliver,
  useWebhooksDb,
  waitUntil,
} from "../helpers/webhooks-routes.js";

/** One repo on GitHub: issue 5 and this task's PR 7; PR 9 may have closed the issue. */
const github = {
  issueState: "closed",
  closedBy: 9 as number | null,
  prState: "open",
  heads: ["head1"],
  changed: [] as string[],
  bases: ["base1"],
  failingPost: null as "comment" | "close" | null,
  mergeable: true as boolean | null,
  failing: null as RegExp | null,
  closes: 0,
  comments: [] as string[],
};

function answer(method: string, path: string, body: string | undefined): unknown {
  if (path === "/graphql") {
    const nodes =
      github.closedBy === null
        ? []
        : [{ number: github.closedBy, merged: true, mergedAt: new Date().toISOString() }];
    return { data: { repository: { issue: { closedByPullRequestsReferences: { nodes } } } } };
  }
  if (path.endsWith("/pulls/7") && method === "PATCH") {
    if (github.failingPost === "close") return undefined;
    github.closes++;
    github.prState = "closed";
    return {};
  }
  if (path.endsWith("/pulls/7")) {
    return {
      number: 7,
      // Each read consumes a head while more than one is queued: a push mid-settle.
      head: { sha: github.heads.length > 1 ? github.heads.shift() : github.heads[0], ref: "b" },
      base: { ref: "main" },
      state: github.prState,
      merged: false,
      mergeable: github.mergeable,
      merge_commit_sha: "merge1",
    };
  }
  if (path.endsWith("/issues/7/comments") && method === "GET") {
    return github.comments.map((body) => ({ user: null, body, created_at: null }));
  }
  if (path.endsWith("/issues/7/comments") && method === "POST") {
    if (github.failingPost === "comment") return undefined;
    github.comments.push((JSON.parse(body!) as { body: string }).body);
    return {};
  }
  if (path.endsWith("/issues/5")) return { state: github.issueState, labels: [] };
  if (path.endsWith("/git/ref/heads/main")) {
    return { object: { sha: github.bases.length > 1 ? github.bases.shift() : github.bases[0] } };
  }
  if (path.includes("/compare/"))
    return { files: github.changed.map((filename) => ({ filename })) };
  if (path.includes("/git/trees/")) {
    const sha = path.includes("/base1") ? "old" : "new";
    return {
      truncated: false,
      tree: github.changed.map((p) => ({ path: p, mode: "100644", sha })),
    };
  }
  if (path.endsWith("/commits/merge1")) {
    return { parents: [{ sha: "base1" }, { sha: "head1" }], files: github.changed };
  }
  return {};
}

describe("a task whose work landed through another PR", () => {
  useWebhooksDb();
  let repos = 0;

  beforeAll(() => {
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
  });
  afterAll(() => {
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });
  beforeEach(() => {
    Object.assign(github, {
      issueState: "closed",
      closedBy: 9,
      prState: "open",
      heads: ["head1"],
      changed: [],
      bases: ["base1"],
      failingPost: null,
      mergeable: true,
      failing: null,
      closes: 0,
      comments: [],
    });
    resetRepollLedgerForTests();
  });
  afterEach(() => vi.unstubAllGlobals());

  async function setup(row: Partial<typeof tasks.$inferInsert> = {}) {
    const name = `widgets-landed-${++repos}`;
    const cwd = createMatchingGitRepo("acme", name);
    const app = await buildTestApp();
    await connectPat(app, "ghp_token");
    // Projects and tasks outlive a test; only this one's task may be swept.
    app.db.delete(tasks).run();
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (github.failing?.test(path)) return new Response("{}", { status: 422 });
      const result = answer(init?.method ?? "GET", path, init?.body as string | undefined);
      return new Response(JSON.stringify(result ?? {}), {
        status: result === undefined ? 422 : 200,
        headers: { "content-type": "application/json" },
      });
    });
    const [project] = app.db.insert(projects).values({ name, cwd }).returning().all();
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId: project.id,
        title: "t",
        status: "reviewing",
        issueNumber: 5,
        prNumber: 7,
        ...row,
      })
      .returning()
      .all();
    const read = () => app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()!;
    const closeIssue = () =>
      deliver(app, "issues", {
        action: "closed",
        repository: { full_name: `acme/${name}`, open_issues_count: 0 },
        issue: { number: 5, title: "t", state: "closed", labels: [] },
      });
    return { app, read, closeIssue };
  }

  const approved = () => ({ status: "done" as const, completedAt: new Date(0) });

  it("closes the leftover draft once, however often the close is seen", async () => {
    const { app, read, closeIssue } = await setup();
    await closeIssue();
    await waitUntil(() => github.comments.length === 1);
    await closeIssue();
    await reconcileTasks(app);

    expect(read()).toMatchObject({
      status: "done",
      supersededByPrNumber: 9,
      supersededLeftoverFiles: 0,
    });
    expect(read().endedSupersededAt).not.toBeNull();
    expect(github.closes).toBe(1);
    expect(github.comments).toEqual([expect.stringContaining("landed through #9")]);
    const res = await app.inject({ method: "GET", url: `/api/tasks/${read().id}` });
    expect(res.json()).toMatchObject({ supersededByPrNumber: 9, supersededLeftoverFiles: 0 });
  });

  it("leaves a PR that still changes files open and counts them", async () => {
    github.changed = ["extra.test.ts"];
    const { read, closeIssue } = await setup();
    await closeIssue();
    await waitUntil(() => read().supersededLeftoverFiles === 1);
    expect(read().supersededByPrNumber).toBe(9);
    expect(github.closes).toBe(0);
  });

  it("closes nothing while the comparison fails, and retries on a sweep", async () => {
    github.failing = /compare/;
    const { app, read, closeIssue } = await setup();
    await closeIssue();
    await waitUntil(() => read().endedSupersededAt !== null);
    await reconcileTasks(app);
    expect(github.closes).toBe(0);
    expect(read().supersededLeftoverFiles).toBeNull();

    github.failing = null;
    resetRepollLedgerForTests();
    await reconcileTasks(app);
    expect(github.closes).toBe(1);
  });

  it("does not close a head that was pushed to after the comparison", async () => {
    github.heads = ["head1", "head2"];
    const { app, read } = await setup({
      ...approved(),
      endedSupersededAt: new Date(),
      supersededByPrNumber: 9,
    });
    await reconcileTasks(app);
    expect(github.closes).toBe(0);
    expect(read().supersededLeftoverFiles).toBeNull();
  });

  it("does not close when the base branch moved after the comparison", async () => {
    github.bases = ["base1", "base2"];
    const { app, read } = await setup({ ...approved(), endedSupersededAt: new Date() });
    await reconcileTasks(app);
    expect(github.closes).toBe(0);
    expect(read().supersededLeftoverFiles).toBeNull();
  });

  it.each(["comment", "close"] as const)(
    "posts the one comment on a later sweep when the %s request failed",
    async (failingPost) => {
      github.failingPost = failingPost;
      const { app, read } = await setup({
        ...approved(),
        endedSupersededAt: new Date(),
        supersededByPrNumber: 9,
      });
      await reconcileTasks(app);
      expect(read().supersededLeftoverFiles).toBe(-1);
      expect(github.comments).toEqual([]);

      github.failingPost = null;
      resetRepollLedgerForTests();
      await reconcileTasks(app);
      expect(read().supersededLeftoverFiles).toBe(0);
      expect(github.closes).toBe(1);
      expect(github.comments).toEqual([expect.stringContaining("landed through #9")]);
    },
  );

  it("does not repeat a comment whose answer was lost", async () => {
    Object.assign(github, {
      prState: "closed",
      comments: [
        "Closing without merging: the work landed through #9, and merging this pull request would change no file. The branch is kept.",
      ],
    });
    const { app, read } = await setup({
      ...approved(),
      endedSupersededAt: new Date(),
      supersededByPrNumber: 9,
      supersededLeftoverFiles: -1,
    });
    await reconcileTasks(app);
    expect(read().supersededLeftoverFiles).toBe(0);
    expect(github.comments).toHaveLength(1);
  });

  it("settles an approved, merge-requested task on the webhook", async () => {
    const { read, closeIssue } = await setup({
      ...approved(),
      mergeRequestedAt: new Date(),
      mergeError: "conflict",
    });
    await closeIssue();
    await waitUntil(() => github.closes === 1);
    expect(read()).toMatchObject({ mergeRequestedAt: null, mergeError: null });
  });

  it.each([
    ["closed by hand", () => (github.closedBy = null)],
    ["the closing-PR lookup fails", () => (github.failing = /graphql/)],
  ])("supersedes nothing when the issue is %s", async (_name, arrange) => {
    arrange();
    const { app, read } = await setup(approved());
    await reconcileTasks(app);
    expect(read().endedSupersededAt).toBeNull();
    expect(github.closes).toBe(0);
  });

  it.each([
    { changed: [], flag: null, superseded: true },
    { changed: ["a.ts"], flag: "pr-closed", superseded: false },
  ])("judges its own closed PR by what it holds: $changed", async (c) => {
    Object.assign(github, { prState: "closed", changed: c.changed, issueState: "open" });
    github.closedBy = null;
    const { app, read } = await setup(approved());
    await reconcileTasks(app);
    expect(read().needsHumanReason).toBe(c.flag);
    expect(read().endedSupersededAt !== null).toBe(c.superseded);
  });

  it("stops counting a leftover PR once a person closes it", async () => {
    const { app, read } = await setup({
      ...approved(),
      endedSupersededAt: new Date(),
      supersededLeftoverFiles: 2,
    });
    const name = app.db.select().from(projects).where(eq(projects.id, read().projectId)).get()!
      .name;
    await deliver(app, "pull_request", {
      action: "closed",
      pull_request: { number: 7, merged: false },
      repository: { full_name: `acme/${name}` },
    });
    expect(read().supersededLeftoverFiles).toBe(0);
  });
});
