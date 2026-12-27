// #4660 — the merge sweep's refresh of a branch whose change the base already
// holds. Driven through the sweep against a real repo with a real `origin`;
// GitHub and the push are mocked.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { gitEnv } from "../../src/services/git-env.js";
import type * as HostGit from "../../src/services/host-git.js";
import { repoRefMocks } from "../helpers/pr-review-defaults.js";

const gh = vi.hoisted(() => ({
  getPr: vi.fn(),
  closePr: vi.fn(),
  comment: vi.fn(),
  closeIssue: vi.fn(),
  pullsForCommit: vi.fn(),
  push: vi.fn(),
  rebase: vi.fn(),
  baseChanges: vi.fn(),
}));

vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveGitHubToken: async () => "ghp_token",
  resolveChecksReadToken: async () => "ghp_checks",
}));
vi.mock("../../src/services/github.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getDefaultBranch: async () => "main",
}));
vi.mock("../../src/services/host-git.js", async (importOriginal) => {
  const actual = await importOriginal<typeof HostGit>();
  gh.rebase.mockImplementation(actual.rebaseRemoteHostBranch);
  return {
    ...actual,
    ...repoRefMocks(async () => ({ owner: "o", repo: "r" })),
    rebaseRemoteHostBranch: gh.rebase,
    pushHostBranch: gh.push,
  };
});
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  addLabels: vi.fn(),
  removeLabel: vi.fn(),
  getIssueState: async () => ({ state: "open", labels: [], isPullRequest: false }),
  closeIssue: gh.closeIssue,
  createComment: gh.comment,
  closePullRequest: gh.closePr,
  getPullRequestByNumber: gh.getPr,
  listPullRequestsForCommit: gh.pullsForCommit,
  fetchPullRequestReviewThreads: async () => ({
    viewerLogin: null,
    threads: [],
    truncated: false,
  }),
  listIssueComments: async () => [],
}));
vi.mock("../../src/services/task-pr-base-changes.js", () => ({
  readBaseChangesSinceChecks: gh.baseChanges,
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks, projects } = await import("../../src/db/schema.js");
const { processMergeRequests } = await import("../../src/services/task-reconciler-merge.js");
const { resetMergeBackoff } = await import("../../src/services/task-merge-backoff.js");
const { readEmptyRebase } = await import("../../src/services/git-rebase-empty.js");

const BRANCH = "mullion/task-1-x";
const tmpDb = path.join(os.tmpdir(), `task-merge-emptied-test-${process.pid}.db`);

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString().trim();
}

describe("merge sweep: a refresh that leaves nothing to merge (#4660)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let project: typeof projects.$inferSelect;
  let root: string;
  let clone: string;

  const commit = (file: string, content: string, message = `write ${file}`) => {
    fs.writeFileSync(path.join(clone, file), content);
    git(clone, ["add", "-A"]);
    git(clone, ["commit", "-q", "-m", message, "--no-verify"]);
    return git(clone, ["rev-parse", "HEAD"]);
  };
  /** Runs `change` on main and pushes both branches; returns the branch head. */
  const advanceMain = (change: () => void): string => {
    const head = git(clone, ["rev-parse", "HEAD"]);
    git(clone, ["push", "-q", "-f", "origin", BRANCH]);
    git(clone, ["checkout", "-q", "main"]);
    change();
    git(clone, ["push", "-q", "origin", "main"]);
    git(clone, ["checkout", "-q", BRANCH]);
    return head;
  };
  /** One task commit whose change main also gets, another way. */
  const landedElsewhere = (): string => {
    commit("b.txt", "b\n", "task commit");
    return advanceMain(() => commit("b.txt", "b\n", "same change (#12)"));
  };
  const insertTask = (over: Partial<typeof tasks.$inferInsert> = {}) =>
    app.db
      .insert(tasks)
      .values({
        projectId: project.id,
        issueNumber: 7,
        title: "approved task",
        status: "done",
        prNumber: 5,
        branchName: BRANCH,
        mergeRequestedAt: new Date(),
        ...over,
      })
      .returning()
      .get();
  const reload = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
  const commentOn = (n: number) =>
    gh.comment.mock.calls.filter((c) => c[3] === n).map((c) => c[4] as string);
  const pr = (mergeableState: string) =>
    gh.getPr.mockImplementation(async () => ({
      number: 5,
      headSha: "sha-head",
      headRef: BRANCH,
      baseRef: "main",
      title: "feat: x",
      state: "open",
      merged: false,
      mergeable: true,
      mergeableState,
    }));

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    app = await buildApp();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "task-emptied-"));
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "emptied", cwd: `${root}/wt` },
    });
    project = app.db.select().from(projects).where(eq(projects.id, res.json().id)).get()!;
    clone = project.cwd;
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  beforeEach(() => {
    for (const mock of Object.values(gh)) if (mock !== gh.rebase) mock.mockReset();
    gh.rebase.mockClear();
    app.db.delete(tasks).run();
    const origin = path.join(root, "origin.git");
    fs.rmSync(clone, { recursive: true, force: true });
    fs.rmSync(origin, { recursive: true, force: true });
    git(root, ["init", "-q", "--bare", "-b", "main", origin]);
    git(root, ["clone", "-q", origin, clone]);
    git(clone, ["checkout", "-q", "-b", "main"]);
    commit("a.txt", "a\n", "initial");
    git(clone, ["push", "-q", "origin", "main"]);
    git(clone, ["checkout", "-q", "-b", BRANCH]);

    pr("behind");
    gh.push.mockResolvedValue({ ok: true, value: { ok: true } });
    // Only commits on main belong to a merged PR, never the task's own.
    gh.pullsForCommit.mockImplementation(async (_t, _o, _r, sha: string) =>
      !sha.startsWith("ffff") &&
      git(clone, ["branch", "-r", "--contains", sha]).includes("origin/main")
        ? [{ number: 12, mergedAt: "2026-01-01T00:00:00Z", baseRef: "main" }]
        : [],
    );
    gh.baseChanges.mockResolvedValue({ state: "stale", files: ["b.txt"] });
  });

  afterEach(() => {
    const rows = app.db.select({ id: tasks.id }).from(tasks).all();
    for (const { id } of rows) resetMergeBackoff(id);
  });

  it.each(["behind", "clean"])(
    "ends the task, closes its PR and issue and pushes nothing (%s)",
    async (state) => {
      pr(state);
      const task = insertTask({ lastReviewedHeadSha: landedElsewhere() });
      const remoteHead = git(clone, ["ls-remote", "origin", BRANCH]);

      await processMergeRequests(app);

      expect(gh.push).not.toHaveBeenCalled();
      expect(git(clone, ["ls-remote", "origin", BRANCH])).toBe(remoteHead);
      const row = reload(task.id);
      expect(row.endedSupersededAt).not.toBeNull();
      expect(row.supersededByPrNumber).toBe(12);
      expect(row.supersededLeftoverFiles).toBe(0);
      expect(row.mergeRequestedAt).toBeNull();
      expect(row.mergeError).toBeNull();
      expect(row.needsHumanReason).toBeNull();
      expect(row.staleBaseRefreshes).toBe(0);
      expect(gh.closePr).toHaveBeenCalledWith("ghp_token", "o", "r", 5);
      expect(commentOn(5)).toEqual([expect.stringContaining("landed through #12")]);
      expect(gh.closeIssue).toHaveBeenCalledWith("ghp_token", "o", "r", 7, "completed");
      expect(commentOn(7)).toEqual([expect.stringContaining("landed via #12")]);
    },
  );

  it("leaves the issue open when the branch head is not the reviewed one", async () => {
    landedElsewhere();
    const task = insertTask({ lastReviewedHeadSha: "f".repeat(40) });

    await processMergeRequests(app);

    expect(reload(task.id).endedSupersededAt).not.toBeNull();
    expect(gh.closePr).toHaveBeenCalled();
    expect(gh.closeIssue).not.toHaveBeenCalled();
    expect(commentOn(7)).toEqual([expect.stringContaining("could not confirm")]);
  });

  it("leaves the issue open after a bad reset emptied the branch", async () => {
    const reviewed = commit("b.txt", "b\n", "task commit");
    git(clone, ["reset", "-q", "--hard", "main"]);
    advanceMain(() => commit("c.txt", "c\n"));
    const task = insertTask({ lastReviewedHeadSha: reviewed });

    await processMergeRequests(app);

    expect(reload(task.id).endedSupersededAt).not.toBeNull();
    expect(gh.closeIssue).not.toHaveBeenCalled();
  });

  it("closes the issue when the head is Mullion's own rebase of the reviewed one", async () => {
    const task = insertTask({
      lastReviewedHeadSha: "f".repeat(40),
      rebasedFromReviewedSha: "f".repeat(40),
      rebasedHeadSha: landedElsewhere(),
    });

    await processMergeRequests(app);

    expect(reload(task.id).endedSupersededAt).not.toBeNull();
    expect(gh.closeIssue).toHaveBeenCalled();
  });

  it("leaves the issue open when the commits net to nothing without being dropped", async () => {
    commit("b.txt", "b\n", "add");
    git(clone, ["rm", "-q", "b.txt"]);
    git(clone, ["commit", "-q", "-m", "remove", "--no-verify"]);
    const head = advanceMain(() => commit("c.txt", "c\n"));
    const task = insertTask({ lastReviewedHeadSha: head });

    await processMergeRequests(app);

    expect(reload(task.id).endedSupersededAt).not.toBeNull();
    expect(gh.closeIssue).not.toHaveBeenCalled();
  });

  it("names no PR when more than one could have brought the change in", async () => {
    gh.pullsForCommit.mockResolvedValue(
      [12, 13].map((number) => ({ number, mergedAt: "2026-01-01T00:00:00Z", baseRef: "main" })),
    );
    const task = insertTask({ lastReviewedHeadSha: landedElsewhere() });

    await processMergeRequests(app);

    expect(reload(task.id).supersededByPrNumber).toBeNull();
    expect(commentOn(5)).toEqual([expect.stringContaining("already on the base branch")]);
    expect(commentOn(7)).toEqual([expect.stringContaining("already on main")]);
  });

  it("still ends the task when the PR lookup and the close fail", async () => {
    gh.pullsForCommit.mockRejectedValue(new Error("down"));
    gh.closePr.mockRejectedValue(new Error("down"));
    const task = insertTask({ lastReviewedHeadSha: landedElsewhere() });

    await processMergeRequests(app);

    const row = reload(task.id);
    expect(row.endedSupersededAt).not.toBeNull();
    // Owed: the leftover-PR sweep tries the close again.
    expect(row.supersededLeftoverFiles).toBe(-1);
    expect(gh.push).not.toHaveBeenCalled();
  });

  it("leaves a task that moved on meanwhile alone, and pushes nothing", async () => {
    const task = insertTask({ lastReviewedHeadSha: landedElsewhere() });
    gh.pullsForCommit.mockImplementation(async () => {
      app.db.update(tasks).set({ status: "reviewing" }).where(eq(tasks.id, task.id)).run();
      return [];
    });

    await processMergeRequests(app);

    expect(reload(task.id).mergeRequestedAt).not.toBeNull();
    expect(gh.closePr).not.toHaveBeenCalled();
    expect(gh.push).not.toHaveBeenCalled();
  });

  it("pushes a rebase that drops one of two commits, and waits", async () => {
    commit("b.txt", "b\n", "landed commit");
    commit("own.txt", "own\n", "own commit");
    const head = advanceMain(() => commit("b.txt", "b\n", "same change"));
    const task = insertTask({ lastReviewedHeadSha: head });

    await processMergeRequests(app);

    expect(gh.push).toHaveBeenCalledTimes(1);
    const row = reload(task.id);
    expect(row.endedSupersededAt).toBeNull();
    expect(row.mergeWaiting).toBe(true);
    expect(row.needsHumanReason).toBeNull();
    expect(row.rebasedFromReviewedSha).toBe(head);
    expect(row.rebasedHeadSha).toBe(row.lastPushedHeadSha);
  });

  it("does not show a failed push as waiting", async () => {
    gh.push.mockResolvedValue({ ok: false, detail: "host offline" });
    commit("own.txt", "own\n");
    const head = advanceMain(() => commit("c.txt", "c\n"));
    const task = insertTask({ lastReviewedHeadSha: head });

    await processMergeRequests(app);

    expect(reload(task.id).mergeWaiting).toBe(false);
    expect(reload(task.id).rebasedHeadSha).toBeNull();
  });

  it("pushes when a dropped merge commit held content the base lacks", async () => {
    commit("b.txt", "b\n", "task commit");
    git(clone, ["checkout", "-q", "-b", "side", "main"]);
    commit("s.txt", "s\n", "side");
    git(clone, ["checkout", "-q", BRANCH]);
    git(clone, ["merge", "-q", "--no-ff", "--no-commit", "side"]);
    commit("only-in-merge.txt", "kept\n", "merge with an extra file");
    const head = advanceMain(() => {
      commit("b.txt", "b\n", "same change");
      commit("s.txt", "s\n", "same side change");
    });
    const task = insertTask({ lastReviewedHeadSha: head });

    await processMergeRequests(app);

    expect(reload(task.id).endedSupersededAt).toBeNull();
    expect(gh.push).toHaveBeenCalledTimes(1);
    // Not recorded as the reviewed work: the rebase lost part of it.
    expect(reload(task.id).rebasedHeadSha).toBeNull();
  });

  it("pushes as before when the host agent does not report an empty rebase", async () => {
    gh.rebase.mockResolvedValueOnce({
      ok: true,
      value: { ok: true, headSha: "sha-new", remoteHeadSha: "sha-head" },
    });
    const task = insertTask();

    await processMergeRequests(app);

    expect(gh.push).toHaveBeenCalledTimes(1);
    expect(reload(task.id).endedSupersededAt).toBeNull();
  });

  it("does not call a branch empty when the comparison fails", async () => {
    const sha = "f".repeat(40);
    expect(await readEmptyRebase(clone, { ontoSha: sha, fromSha: sha, headSha: sha })).toBeNull();
  });
});
