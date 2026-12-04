import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  git,
  gitOutput,
  createGitRepo,
  createGitRepoWithRemote,
  connectPat,
  createTaskProject as createProject,
  setupTasksRouteTestLifecycle,
} from "../helpers/tasks-routes-harness.js";
import { tasks } from "../../src/db/schema.js";
import { GET, POST, DELETE } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());

const githubWrite = await import("../../src/services/github-write.js");
type App = Awaited<ReturnType<typeof buildTestApp>>;
type TaskInsert = typeof tasks.$inferInsert;

const insertTask = (app: App, values: TaskInsert) =>
  app.db.insert(tasks).values(values).returning().all()[0];

async function listedTask(app: App, id: number) {
  type Row = { id: number; archivedAt: string | null; mergedAt: string | null };
  return ((await GET(app, "/api/tasks")).json() as Row[]).find((t) => t.id === id);
}

// A project whose cwd is a git repo with a GitHub `origin`, a stubbed PAT,
// and (optionally) a local branch already cut.
async function githubProject(repo: string, pat: string, branch?: string) {
  const cwd = createGitRepoWithRemote("acme", repo);
  if (branch) git(cwd, ["branch", branch]);
  const app = await buildTestApp();
  await connectPat(app, pat);
  return { app, cwd };
}

// A done task on `mullion/task-branch-<branch>` with PR `prNumber`, in a project on `cwd`.
async function doneBranchTask(app: App, cwd: string, branch: string, title: string, pr: number) {
  const projectId = await createProject(app, cwd);
  const branchName = `mullion/task-branch-${branch}`;
  const row = insertTask(app, { projectId, title, status: "done", branchName, prNumber: pr });
  return { projectId, row };
}

const clearDoneDeletingBranches = (app: App, projectId: number) =>
  POST(app, "/api/tasks/clear-done", { projectIds: [projectId], deleteBranches: true });

const mockPr = (merged: boolean) =>
  vi.spyOn(githubWrite, "getPullRequestByNumber").mockResolvedValue({ merged } as never);

describe("local task clear-done & archive (#746, #1015)", () => {
  setupTasksRouteTestLifecycle("tasks-clear-and-archive-route-test");

  describe("POST /api/tasks/clear-done (#746)", () => {
    it("deletes only done tasks scoped to the requested projectIds", async () => {
      const app = await buildTestApp();
      const projectA = await createProject(app, "/tmp/clear-done-scope-a");
      const projectB = await createProject(app, "/tmp/clear-done-scope-b");
      const rowA = insertTask(app, { projectId: projectA, title: "done in A", status: "done" });
      const rowB = insertTask(app, { projectId: projectB, title: "done in B", status: "done" });

      const res = await POST(app, "/api/tasks/clear-done", { projectIds: [projectA] });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ deleted: [rowA.id], failed: [], remaining: 0 });

      const listed = await GET(app, "/api/tasks");
      const ids = (listed.json() as { id: number }[]).map((t) => t.id);
      expect(ids).not.toContain(rowA.id);
      expect(ids).toContain(rowB.id);
    });

    it("deletes every done task across all projects when projectIds is omitted", async () => {
      const app = await buildTestApp();
      const projectId = await createProject(app, "/tmp/clear-done-all");
      const otherProjectId = await createProject(app, "/tmp/clear-done-all-other");
      const row1 = insertTask(app, { projectId, title: "done 1", status: "done" });
      const row2 = insertTask(app, { projectId, title: "done 2", status: "done" });
      const otherDone = insertTask(app, {
        projectId: otherProjectId,
        title: "other project done",
        status: "done",
      });
      const stillOpen = insertTask(app, { projectId, title: "still open", status: "ready" });

      const res = await POST(app, "/api/tasks/clear-done", {});
      expect(res.statusCode).toBe(200);
      const body = res.json();
      // Membership is asserted for every project's done rows, including the
      // second project's row swept when projectIds is omitted.
      expect(body.deleted).toEqual(expect.arrayContaining([row1.id, row2.id, otherDone.id]));
      expect(body.deleted).not.toContain(stillOpen.id);
    });

    it("reports non-deletable rows in `failed`, not silently skipped", async () => {
      const { app, cwd } = await githubProject(
        "widgets-clear-done-failed",
        "ghp_clear_done_failed",
      );
      vi.spyOn(githubWrite, "getIssueState").mockResolvedValue({
        state: "open",
        labels: ["mullion-task"],
        isPullRequest: false,
      });

      const projectId = await createProject(app, cwd);
      const row = insertTask(app, {
        projectId,
        issueNumber: 801,
        title: "still tracked",
        htmlUrl: "https://github.com/acme/widgets-clear-done-failed/issues/801",
        status: "done",
      });

      const res = await POST(app, "/api/tasks/clear-done", { projectIds: [projectId] });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.deleted).toEqual([]);
      expect(body.failed).toEqual([
        {
          id: row.id,
          error: expect.stringContaining("still open and labeled"),
        },
      ]);

      const listed = await GET(app, "/api/tasks");
      expect((listed.json() as { id: number }[]).some((t) => t.id === row.id)).toBe(true);
    });

    it("caps the batch and reports the remainder as un-attempted, not silently dropped", async () => {
      const app = await buildTestApp();
      const projectId = await createProject(app, "/tmp/clear-done-batch-cap");
      const rows = Array.from({ length: 22 }, (_, i) =>
        insertTask(app, { projectId, title: `done ${i}`, status: "done" }),
      );
      expect(rows).toHaveLength(22);

      const res = await POST(app, "/api/tasks/clear-done", { projectIds: [projectId] });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.deleted).toHaveLength(20);
      expect(body.remaining).toBe(2);
    });

    it("fails GitHub-linked candidates with a rate-limit reason, and leaves local ones unaffected, when the install-wide budget is in effect", async () => {
      const projectId1Cwd = createGitRepoWithRemote("acme", "widgets-clear-done-ratelimit");
      const app = await buildTestApp();
      const { resetGitHubRateLimitForTests, recordGitHubRateLimit } =
        await import("../../src/services/github-fetch.js");
      resetGitHubRateLimitForTests();

      const projectId = await createProject(app, projectId1Cwd);
      const linkedRow = insertTask(app, {
        projectId,
        issueNumber: 802,
        title: "linked, rate limited",
        htmlUrl: "https://github.com/acme/widgets-clear-done-ratelimit/issues/802",
        status: "done",
      });
      const localRow = insertTask(app, { projectId, title: "local, unaffected", status: "done" });

      // A 429 response header (Retry-After) is what actually arms the
      // module-level budget in production; this test file has no live
      // GitHub call to trigger that naturally, so it's armed directly via
      // the same test helper github-write.test.ts uses.
      recordGitHubRateLimit(Date.now() + 60_000);

      const res = await POST(app, "/api/tasks/clear-done", { projectIds: [projectId] });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.deleted).toEqual([localRow.id]);
      expect(body.failed).toEqual([
        { id: linkedRow.id, error: expect.stringContaining("rate limit") },
      ]);

      resetGitHubRateLimitForTests();
    });

    it("leaves the branch untouched when deleteBranches is off", async () => {
      const cwd = createGitRepo();
      git(cwd, ["branch", "mullion/task-branch-off"]);
      const app = await buildTestApp();
      const { projectId, row } = await doneBranchTask(
        app,
        cwd,
        "off",
        "done, branch preserved by default",
        1,
      );

      const res = await POST(app, "/api/tasks/clear-done", { projectIds: [projectId] });
      expect(res.statusCode).toBe(200);
      expect(res.json().deleted).toEqual([row.id]);
      expect(res.json().branches).toEqual([]);

      const branches = gitOutput(cwd, ["branch", "--list", "mullion/task-branch-off"]);
      expect(branches).toContain("mullion/task-branch-off");
    });

    it("force-deletes the branch when deleteBranches is on and the PR is confirmed merged", async () => {
      const { app, cwd } = await githubProject(
        "widgets-clear-done-merged",
        "ghp_clear_done_merged_branch",
        "mullion/task-branch-merged",
      );
      mockPr(true);

      const { projectId, row } = await doneBranchTask(app, cwd, "merged", "done, PR merged", 5);

      const res = await clearDoneDeletingBranches(app, projectId);
      expect(res.statusCode).toBe(200);
      expect(res.json().deleted).toEqual([row.id]);
      expect(res.json().branches).toEqual([
        { id: row.id, branch: "mullion/task-branch-merged", deleted: true },
      ]);

      const branches = gitOutput(cwd, ["branch", "--list", "mullion/task-branch-merged"]);
      expect(branches).not.toContain("mullion/task-branch-merged");
    });

    it("reports the branch skipped (not deleted, row still gone) when the PR is not merged", async () => {
      const { app, cwd } = await githubProject(
        "widgets-clear-done-unmerged",
        "ghp_clear_done_unmerged_branch",
        "mullion/task-branch-unmerged",
      );
      mockPr(false);

      const { projectId, row } = await doneBranchTask(
        app,
        cwd,
        "unmerged",
        "done, PR still open",
        6,
      );

      const res = await clearDoneDeletingBranches(app, projectId);
      expect(res.statusCode).toBe(200);
      // The row deletion is not blocked by the branch outcome.
      expect(res.json().deleted).toEqual([row.id]);
      expect(res.json().branches).toEqual([
        {
          id: row.id,
          branch: "mullion/task-branch-unmerged",
          deleted: false,
          reason: "not-merged",
        },
      ]);

      const branches = gitOutput(cwd, ["branch", "--list", "mullion/task-branch-unmerged"]);
      expect(branches).toContain("mullion/task-branch-unmerged");
    });

    it("a branch-delete failure (merge-check throws) still leaves the row deleted", async () => {
      const { app, cwd } = await githubProject(
        "widgets-clear-done-checkfail",
        "ghp_clear_done_checkfail",
        "mullion/task-branch-checkfail",
      );
      vi.spyOn(githubWrite, "getPullRequestByNumber").mockRejectedValue(new Error("HTTP 500"));

      const { projectId, row } = await doneBranchTask(
        app,
        cwd,
        "checkfail",
        "done, merge-check fails",
        7,
      );

      const res = await clearDoneDeletingBranches(app, projectId);
      expect(res.statusCode).toBe(200);
      expect(res.json().deleted).toEqual([row.id]);
      expect(res.json().branches).toEqual([
        {
          id: row.id,
          branch: "mullion/task-branch-checkfail",
          deleted: false,
          reason: "merge-check-failed",
        },
      ]);
    });
  });

  describe("archive (#1015)", () => {
    it("archives a done task and returns the updated row", async () => {
      const app = await buildTestApp();
      const projectId = await createProject(app, "/tmp/archive-done");
      const row = insertTask(app, { projectId, title: "shipped", status: "done" });

      const res = await POST(app, `/api/tasks/${row.id}/archive`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id: row.id, archivedAt: expect.any(String) });

      // Review-worthy: a GET-path assertion, not just the POST's own
      // .returning() — TASK_ROW_COLUMNS has twice silently dropped a new
      // column before (#816/#818), typechecking clean while the GET
      // response quietly omitted it.
      expect((await listedTask(app, row.id))?.archivedAt).not.toBeNull();
    });

    it("archives a failed task", async () => {
      const app = await buildTestApp();
      const projectId = await createProject(app, "/tmp/archive-failed");
      const row = insertTask(app, { projectId, title: "gave up on this one", status: "failed" });

      const res = await POST(app, `/api/tasks/${row.id}/archive`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ archivedAt: expect.any(String) });
    });

    it("refuses to archive a task that hasn't finished", async () => {
      const app = await buildTestApp();
      const projectId = await createProject(app, "/tmp/archive-in-progress");
      const row = insertTask(app, { projectId, title: "still working", status: "in_progress" });

      const res = await POST(app, `/api/tasks/${row.id}/archive`);
      expect(res.statusCode).toBe(409);

      expect((await listedTask(app, row.id))?.archivedAt).toBeNull();
    });

    it("unarchives, clearing archivedAt but leaving mergedAt alone", async () => {
      const app = await buildTestApp();
      const projectId = await createProject(app, "/tmp/unarchive");
      const row = insertTask(app, {
        projectId,
        title: "merged and archived",
        status: "done",
        mergedAt: new Date(),
        archivedAt: new Date(),
      });

      const res = await DELETE(app, `/api/tasks/${row.id}/archive`);
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.archivedAt).toBeNull();
      expect(body.mergedAt).not.toBeNull();
    });

    it("404s archiving/unarchiving an unknown task", async () => {
      const app = await buildTestApp();
      const archiveRes = await POST(app, "/api/tasks/999999/archive");
      expect(archiveRes.statusCode).toBe(404);
      const unarchiveRes = await DELETE(app, "/api/tasks/999999/archive");
      expect(unarchiveRes.statusCode).toBe(404);
    });
  });

  describe("POST /api/tasks/archive-merged (#1015)", () => {
    it("archives a done task once its PR is confirmed merged", async () => {
      const { app, cwd } = await githubProject("widgets-archive-merged", "ghp_archive_merged_ok");
      mockPr(true);

      const projectId = await createProject(app, cwd);
      const row = insertTask(app, {
        projectId,
        title: "backfill me",
        status: "done",
        prNumber: 55,
      });

      const res = await POST(app, "/api/tasks/archive-merged", { projectIds: [projectId] });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ archived: [row.id], failed: [], remaining: 0 });

      expect((await listedTask(app, row.id))?.mergedAt).not.toBeNull();
    });

    it("reports (not archives) a done task whose PR isn't actually merged", async () => {
      const { app, cwd } = await githubProject(
        "widgets-archive-not-merged",
        "ghp_archive_not_merged",
      );
      mockPr(false);

      const projectId = await createProject(app, cwd);
      const row = insertTask(app, {
        projectId,
        title: "not merged yet",
        status: "done",
        prNumber: 56,
      });

      const res = await POST(app, "/api/tasks/archive-merged", { projectIds: [projectId] });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        archived: [],
        failed: [{ id: row.id, error: "PR is not merged" }],
      });
    });

    // Review fix — the candidate filter must gate on mergedAt, not
    // archivedAt. Unarchive (DELETE /api/tasks/:id/archive) deliberately
    // clears only archivedAt, leaving mergedAt set; without this the
    // route (meant to be re-run periodically) would re-confirm the same
    // already-known merge and silently re-archive a task the user just
    // asked to bring back.
    it("does not re-archive a task the user manually unarchived", async () => {
      const app = await buildTestApp();
      const projectId = await createProject(app, "/tmp/archive-merged-no-reunarchive");
      const row = insertTask(app, {
        projectId,
        title: "merged, then manually unarchived",
        status: "done",
        prNumber: 57,
        mergedAt: new Date(),
        archivedAt: new Date(),
      });

      const unarchiveRes = await DELETE(app, `/api/tasks/${row.id}/archive`);
      expect(unarchiveRes.statusCode).toBe(200);
      expect(unarchiveRes.json().archivedAt).toBeNull();

      const getPrSpy = vi.spyOn(githubWrite, "getPullRequestByNumber");

      const res = await POST(app, "/api/tasks/archive-merged", { projectIds: [projectId] });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ archived: [], failed: [], remaining: 0 });
      // The task never matched the candidate query at all — no GitHub
      // round-trip should have happened.
      expect(getPrSpy).not.toHaveBeenCalled();

      expect((await listedTask(app, row.id))?.archivedAt).toBeNull();
    });

    // Review fix — was registered with no body schema at all, unlike its
    // sibling /api/tasks/clear-done; a malformed body fell through to
    // drizzle's inArray and would 500 instead of 400.
    it("400s a malformed body instead of 500ing", async () => {
      const app = await buildTestApp();
      const res = await POST(app, "/api/tasks/archive-merged", { projectIds: "not-an-array" });
      expect(res.statusCode).toBe(400);
    });

    it("reports (not archives) when the PR lookup throws", async () => {
      const { app, cwd } = await githubProject("widgets-archive-pr-error", "ghp_archive_pr_error");
      vi.spyOn(githubWrite, "getPullRequestByNumber").mockRejectedValue(
        new Error(" network timeout"),
      );

      const projectId = await createProject(app, cwd);
      const row = insertTask(app, { projectId, title: "will fail", status: "done", prNumber: 99 });

      const res = await POST(app, "/api/tasks/archive-merged", { projectIds: [projectId] });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        archived: [],
        failed: [{ id: row.id, error: "Could not confirm PR merge state" }],
      });
    });
  });
});
