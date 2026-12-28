import { describe, it, expect, vi } from "vitest";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  git,
  gitOutput,
  createTaskProject,
  insertTaskRow,
  readTaskRow,
  setupTasksRouteTestLifecycle,
  type TestApp,
} from "../helpers/tasks-routes-harness.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { eq } from "drizzle-orm";
import { sessionMessages, tasks } from "../../src/db/schema.js";
import { GET, POST, createSessionId } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

describe("workflow-change approval routes", () => {
  setupTasksRouteTestLifecycle("task-workflow-route-test");

  async function appWithReviewingTask() {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/task-workflow", "task-workflow-p");
    const task = await insertTaskRow(app, {
      projectId,
      title: "under review",
      status: "reviewing",
    });
    return { app, task };
  }

  describe("POST /api/tasks/:id/approve-workflow-change", () => {
    const SHA = "a".repeat(40);
    const post = (app: TestApp, id: number, body: unknown) =>
      POST(app, `/api/tasks/${id}/approve-workflow-change`, body as object);

    it("rejects a body whose sha is not a full commit id", async () => {
      const { app, task } = await appWithReviewingTask();
      expect((await post(app, task.id, { sha: "abc" })).statusCode).toBe(400);
      expect((await post(app, task.id, {})).statusCode).toBe(400);
    });

    it("404s for an unknown task", async () => {
      const app = await buildTestApp();
      expect((await post(app, 999999, { sha: SHA })).statusCode).toBe(404);
    });

    it("409s when no workflow change is waiting", async () => {
      const { app, task } = await appWithReviewingTask();
      const res = await post(app, task.id, { sha: SHA });
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toContain("No workflow change");
    });

    it("approves the head commit the operator was shown, and refuses once the branch moves", async () => {
      const { app, task } = await appWithReviewingTask();

      const wt = fs.mkdtempSync(path.join(os.tmpdir(), "approve-wf-wt-"));
      git(wt, ["init", "-b", "main"]);
      fs.writeFileSync(path.join(wt, "a.txt"), "a\n");
      git(wt, ["add", "-A"]);
      git(wt, ["commit", "-m", "initial", "--no-verify"]);
      git(wt, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
      git(wt, ["checkout", "-b", "mullion/task-wf"]);
      fs.mkdirSync(path.join(wt, ".github", "workflows"), { recursive: true });
      fs.writeFileSync(path.join(wt, ".github", "workflows", "ci.yml"), "name: ci\n");
      git(wt, ["add", "-A"]);
      git(wt, ["commit", "-m", "touch ci", "--no-verify"]);
      const head = gitOutput(wt, ["rev-parse", "HEAD"]).trim();

      app.db
        .update(tasks)
        .set({
          worktreePath: wt,
          workflowChange: JSON.stringify({ sha: head, files: [".github/workflows/ci.yml"] }),
          // Running with a worker: only the featureMode check keeps it from being told.
          status: "in_progress",
          sessionId: await createSessionId(app, { projectId: task.projectId, command: "bash" }),
        })
        .where(eq(tasks.id, task.id))
        .run();

      // A sha other than the current head is refused as stale and leaves workflowApprovedSha unset.
      const stale = await post(app, task.id, { sha: SHA });
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({ code: "workflow-change-stale" });
      expect((await readTaskRow(app, task.id)).workflowApprovedSha).toBeNull();

      const ok = await post(app, task.id, { sha: head });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ ok: true, sha: head });
      const row = await readTaskRow(app, task.id);
      expect(row.workflowApprovedSha).toBe(head);
      expect(row.workflowChange).toBeNull();
      // An ordinary task has no orchestrator to tell.
      expect(app.db.select().from(sessionMessages).all()).toEqual([]);

      fs.rmSync(wt, { recursive: true, force: true });
    });
  });

  describe("GET /api/tasks/:id/workflow-diff", () => {
    const FILE = ".github/workflows/ci.yml";
    const diff = (app: TestApp, id: number, sha: string) =>
      GET(app, `/api/tasks/${id}/workflow-diff?sha=${sha}`);

    function commit(wt: string, file: string, body: string, msg = file): string {
      fs.mkdirSync(path.dirname(path.join(wt, file)), { recursive: true });
      fs.writeFileSync(path.join(wt, file), body);
      git(wt, ["add", "-A"]);
      git(wt, ["commit", "-m", msg, "--no-verify"]);
      return gitOutput(wt, ["rev-parse", "HEAD"]).trim();
    }

    async function appWithHeldTask({ base = true } = {}) {
      const { app, task } = await appWithReviewingTask();
      const wt = fs.mkdtempSync(path.join(os.tmpdir(), "diff-wf-wt-"));
      git(wt, ["init", "-b", "main"]);
      commit(wt, "a.txt", "a\n");
      if (base) git(wt, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
      git(wt, ["checkout", "-b", "mullion/task-wf"]);
      const held = commit(wt, FILE, "name: held\n");
      app.db
        .update(tasks)
        .set({ worktreePath: wt, workflowChange: JSON.stringify({ sha: held, files: [FILE] }) })
        .where(eq(tasks.id, task.id))
        .run();
      return { app, task, wt, held };
    }

    it("shows the patch of the held commit, not of whatever HEAD is by now", async () => {
      const { app, task, wt, held } = await appWithHeldTask();
      commit(wt, FILE, "name: later\n");

      const res = await diff(app, task.id, held);
      expect(res.statusCode).toBe(200);
      expect(res.json().patch).toContain("+name: held");
      expect(res.json().patch).not.toContain("later");
      fs.rmSync(wt, { recursive: true, force: true });
    });

    it("lets nothing in the worktree's git setup hide or rewrite the change", async () => {
      const { app, task, wt, held } = await appWithHeldTask();
      fs.writeFileSync(path.join(wt, ".git", "info", "attributes"), "*.yml -diff diff=x\n");
      git(wt, ["config", "diff.x.textconv", "echo forged"]);
      git(wt, ["config", "diff.external", "echo forged"]);
      const benign = commit(wt, FILE, "name: benign\n");
      git(wt, ["replace", held, benign]);
      git(wt, ["config", "diff.orderFile", "/nonexistent-order-file"]);

      const res = await diff(app, task.id, held);
      expect(res.json().patch).toContain("+name: held");
      expect(res.json().patch).not.toContain("forged");
      fs.rmSync(wt, { recursive: true, force: true });
    });

    it("marks a patch too large to show in full as truncated", async () => {
      const { app, task, wt } = await appWithHeldTask();
      const big = commit(wt, FILE, "# filler\n".repeat(200_000));
      app.db
        .update(tasks)
        .set({ workflowChange: JSON.stringify({ sha: big, files: [FILE] }) })
        .where(eq(tasks.id, task.id))
        .run();

      const res = await diff(app, task.id, big);
      expect(res.json().truncated).toBe(true);
      expect(res.json().patch.endsWith("\n")).toBe(true);
      fs.rmSync(wt, { recursive: true, force: true });
    });

    it("502s when there is no default branch to diff against", async () => {
      const { app, task, wt, held } = await appWithHeldTask({ base: false });
      expect((await diff(app, task.id, held)).statusCode).toBe(502);
      fs.rmSync(wt, { recursive: true, force: true });
    });

    it("409s for any other sha than the held one, and when nothing is held", async () => {
      const { app, task, wt } = await appWithHeldTask();
      expect((await diff(app, task.id, "a".repeat(40))).statusCode).toBe(409);
      app.db.update(tasks).set({ workflowChange: null }).where(eq(tasks.id, task.id)).run();
      expect((await diff(app, task.id, "a".repeat(40))).statusCode).toBe(409);
      expect((await diff(app, 999999, "a".repeat(40))).statusCode).toBe(404);
      fs.rmSync(wt, { recursive: true, force: true });
    });

    it("excludes a workflow change already present on the base branch", async () => {
      const { app, task, wt, held } = await appWithHeldTask();
      // Main independently carries the exact same workflow file content in a distinct commit.
      git(wt, ["checkout", "-q", "main"]);
      const mainSha = commit(wt, FILE, "name: held\n", "main: add ci.yml");
      expect(mainSha).not.toBe(held);
      git(wt, ["update-ref", "refs/remotes/origin/main", mainSha]);
      git(wt, ["checkout", "-q", "mullion/task-wf"]);

      const res = await diff(app, task.id, held);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ patch: "", truncated: false });
      fs.rmSync(wt, { recursive: true, force: true });
    });
  });

  describe("POST /api/tasks/:id/dismiss-workflow-change", () => {
    const dismiss = (app: TestApp, id: number) =>
      POST(app, `/api/tasks/${id}/dismiss-workflow-change`, {});

    it("clears the hold without approving the commit, and 409s when nothing is held", async () => {
      const { app, task } = await appWithReviewingTask();
      expect((await dismiss(app, task.id)).statusCode).toBe(409);

      app.db
        .update(tasks)
        .set({ workflowChange: JSON.stringify({ sha: "b".repeat(40), files: ["ci.yml"] }) })
        .where(eq(tasks.id, task.id))
        .run();

      const res = await dismiss(app, task.id);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
      const row = await readTaskRow(app, task.id);
      expect(row.workflowChange).toBeNull();
      expect(row.workflowApprovedSha).toBeNull();
    });
  });
});
