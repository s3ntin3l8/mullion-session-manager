import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { gitEnv } from "../../src/services/git-env.js";
import { clearGitDiffStatsCacheForTests } from "../../src/services/git-diff.js";

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks, projects } = await import("../../src/db/schema.js");
const {
  branchHasNothingToMerge,
  endIfRebaseEmptied,
  endReviewingTask,
  endReviewingOnPrState,
  CLOSED_PR_GRACE_MS,
  MAX_CLOSED_PR_ENTRIES,
  clearClosedPrGraceForTests,
  closedPrFirstSeenAtForTests,
  pruneClosedPrGrace,
} = await import("../../src/services/task-review-end.js");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString().trim();
}

const tmpDb = path.join(os.tmpdir(), `task-review-end-test-${process.pid}.db`);

describe("task-review-end (#2103)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let project: typeof projects.$inferSelect;
  let worktree: string;

  const insertTask = (over: Partial<typeof tasks.$inferInsert> = {}) =>
    app.db
      .insert(tasks)
      .values({
        projectId: project.id,
        title: "reviewing task",
        status: "reviewing",
        prNumber: 5,
        worktreePath: worktree,
        branchName: "mullion/task-1-x",
        rebaseStartedAt: new Date(),
        mergeError: "Conflicts with main — an auto-rebase attempt is in progress",
        ...over,
      })
      .returning()
      .get();
  const reload = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-review-end-project-"));
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "review-end-project", cwd },
    });
    project = app.db.select().from(projects).where(eq(projects.id, res.json().id)).get()!;
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  beforeEach(() => {
    worktree = fs.mkdtempSync(path.join(os.tmpdir(), "task-review-end-wt-"));
    git(worktree, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(worktree, "a.txt"), "a\n");
    git(worktree, ["add", "-A"]);
    git(worktree, ["commit", "-m", "initial", "--no-verify"]);
    git(worktree, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(worktree, ["checkout", "-b", "mullion/task-1-x"]);
    clearGitDiffStatsCacheForTests();
    clearClosedPrGraceForTests();
  });

  describe("branchHasNothingToMerge", () => {
    it("is true when the branch is identical to the base (a rebase dropped every patch)", async () => {
      expect(await branchHasNothingToMerge(app, insertTask())).toBe(true);
    });

    it("is false while the branch still changes something", async () => {
      fs.writeFileSync(path.join(worktree, "b.txt"), "b\n");
      git(worktree, ["add", "-A"]);
      git(worktree, ["commit", "-m", "more", "--no-verify"]);
      clearGitDiffStatsCacheForTests();
      expect(await branchHasNothingToMerge(app, insertTask())).toBe(false);
    });

    it("is false for a worktree stopped mid-rebase: detached HEAD at the base reads empty but the commits live only on the branch", async () => {
      fs.writeFileSync(path.join(worktree, "b.txt"), "b\n");
      git(worktree, ["add", "-A"]);
      git(worktree, ["commit", "-m", "worker commit", "--no-verify"]);
      git(worktree, ["checkout", "--detach", "refs/remotes/origin/main"]);
      clearGitDiffStatsCacheForTests();
      expect(await branchHasNothingToMerge(app, insertTask())).toBe(false);
    });

    it("is false, never true, when it cannot tell (no worktree, no base ref)", async () => {
      expect(await branchHasNothingToMerge(app, insertTask({ worktreePath: null }))).toBe(false);
      git(worktree, ["update-ref", "-d", "refs/remotes/origin/main"]);
      clearGitDiffStatsCacheForTests();
      expect(await branchHasNothingToMerge(app, insertTask())).toBe(false);
    });
  });

  describe("endIfRebaseEmptied", () => {
    const STALE = 30 * 60_000;

    it("does nothing while the rebase attempt is still inside its window", async () => {
      const task = insertTask({ rebaseStartedAt: new Date() });
      expect(await endIfRebaseEmptied(app, task, project, Date.now(), STALE)).toBe(false);
      expect(reload(task.id).status).toBe("reviewing");
    });

    it("does nothing for a task with no rebase attempt", async () => {
      const task = insertTask({ rebaseStartedAt: null });
      expect(await endIfRebaseEmptied(app, task, project, Date.now(), STALE)).toBe(false);
    });

    it("ends done (superseded) once the window ended and the branch holds nothing", async () => {
      const task = insertTask({ rebaseStartedAt: new Date(Date.now() - 2 * STALE) });
      expect(await endIfRebaseEmptied(app, task, project, Date.now(), STALE)).toBe(true);
      const row = reload(task.id);
      expect(row.status).toBe("done");
      expect(row.rebaseStartedAt).toBeNull();
    });

    it("leaves a stale attempt alone while the branch still has changes", async () => {
      fs.writeFileSync(path.join(worktree, "b.txt"), "b\n");
      git(worktree, ["add", "-A"]);
      git(worktree, ["commit", "-m", "more", "--no-verify"]);
      clearGitDiffStatsCacheForTests();
      const task = insertTask({ rebaseStartedAt: new Date(Date.now() - 2 * STALE) });
      expect(await endIfRebaseEmptied(app, task, project, Date.now(), STALE)).toBe(false);
      expect(reload(task.id).status).toBe("reviewing");
    });
  });

  describe("endReviewingTask", () => {
    it("merged: done, merged and archived, bookkeeping cleared", async () => {
      const task = insertTask();
      expect(await endReviewingTask(app, task, project, "merged")).toBe(true);
      const row = reload(task.id);
      expect(row.status).toBe("done");
      expect(row.mergedAt).not.toBeNull();
      expect(row.archivedAt).not.toBeNull();
      expect(row.endedSupersededAt).toBeNull();
      expect(row.rebaseStartedAt).toBeNull();
      expect(row.mergeError).toBeNull();
    });

    it("closed: failed with the reason", async () => {
      const task = insertTask();
      await endReviewingTask(app, task, project, "closed");
      const row = reload(task.id);
      expect(row.status).toBe("failed");
      expect(row.failureReason).toBe("PR closed without merging");
      expect(row.endedSupersededAt).toBeNull();
    });

    it("superseded: done without claiming a merge", async () => {
      const task = insertTask();
      await endReviewingTask(app, task, project, "superseded");
      const row = reload(task.id);
      expect(row.status).toBe("done");
      expect(row.mergedAt).toBeNull();
      expect(row.endedSupersededAt).not.toBeNull();
    });

    it("loses to a concurrent change of status (CAS on reviewing)", async () => {
      const task = insertTask({ status: "in_progress" });
      expect(await endReviewingTask(app, task, project, "closed")).toBe(false);
      expect(reload(task.id).status).toBe("in_progress");
    });
  });

  describe("endReviewingOnPrState", () => {
    it("ignores an open PR", async () => {
      const task = insertTask();
      expect(
        await endReviewingOnPrState(app, task, project, { state: "open", merged: false }),
      ).toBe(false);
      expect(reload(task.id).status).toBe("reviewing");
    });

    it("a closed PR whose branch holds nothing beyond base ends done (superseded), not failed", async () => {
      const task = insertTask();
      await endReviewingOnPrState(app, task, project, { state: "closed", merged: false });
      expect(reload(task.id).status).toBe("done");
    });

    describe("closed without merging: the grace window (#2140)", () => {
      const CLOSED = { state: "closed", merged: false } as const;
      const OPEN = { state: "open", merged: false } as const;
      const T0 = 1_000_000;
      type Pr = Parameters<typeof endReviewingOnPrState>[3];
      const see = (t: typeof tasks.$inferSelect, pr: Pr, now: number, closeEvent = false) =>
        endReviewingOnPrState(app, t, project, pr, { now, closeEvent });
      const withChanges = () => {
        fs.writeFileSync(path.join(worktree, "b.txt"), "b\n");
        git(worktree, ["add", "-A"]);
        git(worktree, ["commit", "-m", "more", "--no-verify"]);
        clearGitDiffStatsCacheForTests();
        return insertTask();
      };

      it("the first sighting only starts the window; still closed after it ends failed", async () => {
        const task = withChanges();
        expect(await see(task, CLOSED, T0)).toBe(false);
        expect(await see(task, CLOSED, T0 + CLOSED_PR_GRACE_MS - 1)).toBe(false);
        expect(reload(task.id).status).toBe("reviewing");
        expect(await see(task, CLOSED, T0 + CLOSED_PR_GRACE_MS)).toBe(true);
        const row = reload(task.id);
        expect(row.status).toBe("failed");
        expect(row.failureReason).toBe("PR closed without merging");
        expect(closedPrFirstSeenAtForTests(task.id)).toBeUndefined();
      });

      it("closed then reopened inside the window leaves the task reviewing and restarts the window", async () => {
        const task = withChanges();
        await see(task, CLOSED, T0);
        await see(task, OPEN, T0 + 1);
        expect(closedPrFirstSeenAtForTests(task.id)).toBeUndefined();
        const later = T0 + CLOSED_PR_GRACE_MS;
        expect(await see(task, CLOSED, later)).toBe(false);
        expect(reload(task.id).status).toBe("reviewing");
        expect(closedPrFirstSeenAtForTests(task.id)).toBe(later);
      });

      it("a closed webhook always restarts the window, so it never ends the task by itself", async () => {
        const task = withChanges();
        await see(task, CLOSED, T0, true);
        // Reopened and closed again unseen by any poll: the new close event
        // must not inherit the old window.
        const later = T0 + 2 * CLOSED_PR_GRACE_MS;
        expect(await see(task, CLOSED, later, true)).toBe(false);
        expect(reload(task.id).status).toBe("reviewing");
        expect(closedPrFirstSeenAtForTests(task.id)).toBe(later);
      });

      it("a redelivered closed webhook (closed_at before the window) neither restarts nor ends it", async () => {
        const task = withChanges();
        const closedAt = new Date(T0 - 1000).toISOString();
        const event = (now: number) =>
          endReviewingOnPrState(
            app,
            task,
            project,
            { ...CLOSED, closedAt },
            { now, closeEvent: true },
          );
        await event(T0);
        expect(await event(T0 + 2 * CLOSED_PR_GRACE_MS)).toBe(false);
        expect(closedPrFirstSeenAtForTests(task.id)).toBe(T0);
        expect(reload(task.id).status).toBe("reviewing");
      });

      it("reads the diff only when the window opens or expires: a branch emptied mid-window ends done at expiry", async () => {
        const task = withChanges();
        await see(task, CLOSED, T0);
        git(worktree, ["reset", "--hard", "main"]);
        clearGitDiffStatsCacheForTests();
        expect(await see(task, CLOSED, T0 + 1)).toBe(false);
        expect(reload(task.id).status).toBe("reviewing");
        expect(await see(task, CLOSED, T0 + CLOSED_PR_GRACE_MS)).toBe(true);
        expect(reload(task.id).status).toBe("done");
      });

      it("pruning drops the window of a task that left reviewing, so a return starts fresh", async () => {
        const task = withChanges();
        await see(task, CLOSED, T0);
        app.db.update(tasks).set({ status: "in_progress" }).where(eq(tasks.id, task.id)).run();
        pruneClosedPrGrace(app);
        expect(closedPrFirstSeenAtForTests(task.id)).toBeUndefined();
        app.db.update(tasks).set({ status: "reviewing" }).where(eq(tasks.id, task.id)).run();
        expect(await see(task, CLOSED, T0 + 2 * CLOSED_PR_GRACE_MS)).toBe(false);
      });

      it("is bounded: past the cap the oldest window is evicted (restarted), never ended", async () => {
        const many = Array.from({ length: MAX_CLOSED_PR_ENTRIES + 1 }, () =>
          insertTask({ worktreePath: null }),
        );
        for (const t of many) await see(t, CLOSED, T0);
        expect(closedPrFirstSeenAtForTests(many[0].id)).toBeUndefined();
        expect(closedPrFirstSeenAtForTests(many[1].id)).toBe(T0);
        expect(closedPrFirstSeenAtForTests(many[MAX_CLOSED_PR_ENTRIES].id)).toBe(T0);
        expect(reload(many[0].id).status).toBe("reviewing");
      });

      it("merged ends immediately, even mid-window", async () => {
        const task = withChanges();
        await see(task, CLOSED, T0);
        expect(await see(task, { state: "closed", merged: true }, T0 + 1)).toBe(true);
        expect(reload(task.id).status).toBe("done");
        expect(closedPrFirstSeenAtForTests(task.id)).toBeUndefined();
      });
    });

    it("a merged PR ends done and merged without consulting the diff", async () => {
      const task = insertTask({ worktreePath: null });
      await endReviewingOnPrState(app, task, project, { state: "closed", merged: true });
      const row = reload(task.id);
      expect(row.status).toBe("done");
      expect(row.mergedAt).not.toBeNull();
    });
  });
});
