// #4379 — auto-rebase cuts the worktree again. A removal that leaves files
// behind is named for what it is, and the leftovers are renamed aside. Real
// git; GitHub and the session spawn are faked.
import { describe, it, expect, vi, onTestFinished } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  createTaskProject,
} from "../helpers/tasks-routes-harness.js";
import { createTaskGitRepo } from "../helpers/task-retry-fixture.js";
import { buildTestApp } from "../helpers/app.js";
import { sessions, tasks } from "../../src/db/schema.js";
import { gitEnv } from "../../src/services/git-env.js";
import { execFileSync } from "node:child_process";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveRepoRef: async () => ({ owner: "o", repo: "r" }),
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: async () => "tok",
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPullRequestByNumber: async () => ({
    number: 9,
    htmlUrl: "https://github.com/o/r/pull/9",
    nodeId: "PR_node9",
    draft: false,
    headSha: "sha-head",
    headRef: "mullion/task-1-left",
    baseRef: "main",
    title: "feat: do the thing",
    state: "open",
    merged: false,
    mergeable: true,
    mergeableState: "dirty",
  }),
}));

process.env.MULLION_TASK_MASTER_ENABLED = "true";

const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const lifecycle = await import("../../src/services/session-lifecycle.js");
const { deriveWorktreePath } = await import("../../src/services/git-worktree.js");

const BRANCH = "mullion/task-1-left";

// Root can delete from a read-only directory, so nothing would be left behind.
describe.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
  "auto-rebase with a removal that leaves a file behind",
  () => {
    it("records why, renames the leftovers aside and starts in a fresh worktree", async () => {
      const cwd = fs.realpathSync(createTaskGitRepo("auto-rebase-left-"));
      fs.appendFileSync(path.join(cwd, ".git", "info", "exclude"), "/.mullion-worktrees/\n");
      const worktree = deriveWorktreePath(cwd, BRANCH);
      execFileSync("git", ["worktree", "add", "-b", BRANCH, worktree], {
        cwd,
        env: gitEnv(),
        stdio: "pipe",
      });
      fs.mkdirSync(path.join(worktree, "held"));
      fs.writeFileSync(path.join(worktree, "held", "file"), "x");
      fs.chmodSync(path.join(worktree, "held"), 0o555);
      onTestFinished(() => {
        for (const dir of fs.readdirSync(path.dirname(worktree))) {
          const held = path.join(path.dirname(worktree), dir, "held");
          if (fs.existsSync(held)) fs.chmodSync(held, 0o755);
        }
        fs.rmSync(cwd, { recursive: true, force: true });
      });

      const app = await buildTestApp();
      const projectId = await createTaskProject(app, cwd, "left");
      await app.inject({
        method: "PATCH",
        url: `/api/projects/${projectId}`,
        payload: { autoApprove: true },
      });
      const [task] = app.db
        .insert(tasks)
        .values({
          projectId,
          title: "conflicted",
          status: "done",
          claimedAt: new Date(),
          completedAt: new Date(),
          prNumber: 9,
          prUrl: "https://github.com/o/r/pull/9",
          mergeRequestedAt: new Date(),
          branchName: BRANCH,
          agentCommand: "claude",
        })
        .returning()
        .all();
      const create = vi.spyOn(lifecycle, "createSessionRecord").mockImplementation(async () => {
        const [row] = app.db
          .insert(sessions)
          .values({ projectId, command: "claude", cwd: worktree, status: "active" })
          .returning()
          .all();
        return { ok: true, row, initialPromptApplied: true } as never;
      });
      onTestFinished(() => create.mockRestore());

      await reconcileTasks(app);

      expect(create).toHaveBeenCalledTimes(1);
      const [row] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(row.mergeError).toContain("could not remove the old worktree: ");
      expect(fs.existsSync(path.join(worktree, ".git"))).toBe(true);
      expect(
        fs.readdirSync(path.dirname(worktree)).filter((n) => n.startsWith("broken-")),
      ).toHaveLength(1);
    });
  },
);
