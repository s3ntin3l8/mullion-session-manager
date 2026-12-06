// Issue #3193 — Abandon (force DELETE of a task) must remove a remote-placed
// task's worktree AND branch on the WORKER's host, using that host's project
// path (projects.hostCwds), never the primary's project.cwd. The original
// incident sent the primary's path to a macbook agent, which rejected it and
// left the worktree behind. The branch half is the same target: removeWorktree
// does not delete the ref, so looking for it on the primary leaks it on the
// worker. Lives in its own file because tasks.test.ts is at its size ceiling.

import { describe, it, expect, vi, onTestFinished } from "vitest";
// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" — see test/helpers/mock-pty.ts's header.
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import type * as ChildProcess from "node:child_process";
import {
  connectPat,
  createTaskProject,
  insertTaskRow,
  stubResolveBackend,
  type TestApp,
} from "../helpers/tasks-routes-harness.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { seedHostResponse } from "../helpers/hosts.js";
import { POST, DELETE } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => plainNodePtyMock());
// Every spawned command (git included) is faked.
vi.mock("node:child_process", async (importOriginal) =>
  mockChildProcessSpawn(await importOriginal<typeof ChildProcess>()),
);

const { sessions, projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const { gitEnv } = await import("../../src/services/git-env.js");

// test/setup.ts gives the file its own database.

// A project, a remote host whose session placed a task, and (when `remoteCwd`
// is given) that host's mapped path for the project — the shared starting
// point of every test below.
async function placedTask(
  app: TestApp,
  projectId: number,
  hostName: string,
  remoteCwd: string | null,
  sessionStatus: "active" | "exited",
  task: Omit<Parameters<typeof insertTaskRow>[1], "projectId" | "sessionId">,
) {
  const hostRes = await seedHostResponse(app, {
    name: hostName,
    baseUrl: "http://127.0.0.1:1",
    token: "t",
  });
  const remoteHostId = hostRes.json().id as string;
  const [session] = app.db
    .insert(sessions)
    .values({ projectId, command: "claude", hostId: remoteHostId, status: sessionStatus })
    .returning()
    .all();
  if (remoteCwd !== null) {
    app.db
      .update(projects)
      .set({ hostCwds: JSON.stringify({ [remoteHostId]: remoteCwd }) })
      .where(eq(projects.id, projectId))
      .run();
  }
  const row = await insertTaskRow(app, { projectId, sessionId: session.id, ...task });
  return { remoteHostId, row };
}

describe("Abandon a remote-placed task (#3193)", () => {
  const abandon = (app: TestApp, id: number) => DELETE(app, `/api/tasks/${id}?force=true`);

  it("force-removes the worktree with the worker host's mapped project path, not the primary's cwd", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp", "abandon-remote-p");
    const remoteCwd = "/Users/bjoern/Projects/branchdam-mobile";
    const worktreePath = `${remoteCwd}/.mullion-worktrees/mullion-task-1`;
    const { remoteHostId, row } = await placedTask(app, projectId, "Remote", remoteCwd, "active", {
      title: "remote task to abandon",
      status: "failed",
      failureReason: "budget exceeded",
      worktreePath,
      branchName: "mullion/task-3193",
    });

    const removeWorktreeMock = vi.fn().mockResolvedValue(true);
    const deleteBranchMock = vi.fn().mockResolvedValue({ deleted: true });
    await stubResolveBackend((hostId) =>
      hostId !== remoteHostId
        ? null
        : {
            removeWorktree: removeWorktreeMock,
            deleteBranch: deleteBranchMock,
            terminate: async () => undefined,
          },
    );

    expect((await abandon(app, row.id)).statusCode).toBe(204);

    // The mapped path as the parent cwd, never the primary's "/tmp".
    expect(removeWorktreeMock).toHaveBeenCalledWith(worktreePath, remoteCwd);
    expect(removeWorktreeMock.mock.calls[0][1]).not.toBe("/tmp");
    // The branch lives in the same clone. removeWorktree does not delete it.
    expect(deleteBranchMock).toHaveBeenCalledWith(remoteCwd, "mullion/task-3193", { force: true });
    expect(deleteBranchMock.mock.calls[0][0]).not.toBe("/tmp");
  });

  it("leaves the worktree and the branch, and still answers 204, when the worker host has no mapped path", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp", "abandon-unmapped-p");
    // Deliberately no hostCwds entry for remoteHostId.
    const { remoteHostId, row } = await placedTask(app, projectId, "Unmapped", null, "active", {
      title: "unmapped task to abandon",
      status: "failed",
      failureReason: "budget exceeded",
      worktreePath: "/Users/bjoern/Projects/unknown/.mullion-worktrees/mullion-task-2",
      branchName: "mullion/task-unmapped",
    });

    const checkoutCalls: { hostId: string; method: string; args: unknown[] }[] = [];
    await stubResolveBackend((hostId) => ({
      removeWorktree: (...args: unknown[]) => {
        checkoutCalls.push({ hostId, method: "removeWorktree", args });
        return Promise.resolve(true);
      },
      deleteBranch: (...args: unknown[]) => {
        checkoutCalls.push({ hostId, method: "deleteBranch", args });
        return Promise.resolve({ deleted: true });
      },
      terminate: async () => undefined,
    }));
    const warnSpy = vi.spyOn(app.log, "warn");

    expect((await abandon(app, row.id)).statusCode).toBe(204);
    // Neither half guessed the primary's "/tmp".
    expect(checkoutCalls).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: remoteHostId }),
      expect.stringContaining("no path for this project on that host"),
    );
  });
});

describe("clear-done branch delete on the worker host (#3193)", () => {
  function git(cwd: string, args: string[]) {
    execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
  }

  function createGitRepoWithRemote(owner: string, repo: string): string {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "tasks-clear-done-host-"));
    git(cwd, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(cwd, "a.txt"), "a");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "initial", "--no-verify"]);
    git(cwd, ["remote", "add", "origin", `https://github.com/${owner}/${repo}.git`]);
    return cwd;
  }

  it.each([
    { branch: "mullion/task-3195", open: false, deletes: true },
    { branch: "mullion/task-3195", open: true, deletes: false },
    { branch: "feature/keep", open: false, deletes: false },
  ])("Abandon checks origin for $branch with open PR $open", async ({ branch, open, deletes }) => {
    const cwd = createGitRepoWithRemote("acme", "widgets");
    onTestFinished(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, cwd, "abandon-origin");
    const row = await insertTaskRow(app, {
      projectId,
      title: "Discard",
      status: "failed",
      branchName: branch,
    });
    await connectPat(app, "test-token");
    await stubResolveBackend({ deleteBranch: async () => ({ deleted: true }) });
    const github = await import("../../src/services/github-write.js");
    const find = vi
      .spyOn(github, "findPullRequestByHead")
      .mockResolvedValue(
        open ? { number: 9, htmlUrl: "", nodeId: "", draft: true, title: "" } : null,
      );
    const remove = vi.spyOn(github, "deleteRemoteBranch").mockResolvedValue(undefined);
    onTestFinished(() => {
      find.mockRestore();
      remove.mockRestore();
    });

    expect((await DELETE(app, `/api/tasks/${row.id}?force=true`)).statusCode).toBe(204);
    if (branch.startsWith("mullion/task-")) {
      expect(find).toHaveBeenCalledWith("test-token", "acme", "widgets", `acme:${branch}`);
    } else {
      expect(find).not.toHaveBeenCalled();
    }
    if (deletes) {
      expect(remove).toHaveBeenCalledWith("test-token", "acme", "widgets", branch);
    } else {
      expect(remove).not.toHaveBeenCalled();
    }
  });

  // A merged done task placed on a remote host, in a GitHub-linked project,
  // and a deleteBranch mock for the caller to install.
  async function mergedPlacedTask(
    repo: string,
    token: string,
    name: string,
    hostName: string,
    remoteCwd: string | null,
    task: { title: string; branchName: string; prNumber: number },
  ) {
    const cwd = createGitRepoWithRemote("acme", repo);
    onTestFinished(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const app = await buildTestApp();
    await connectPat(app, token);
    const merged = await import("../../src/services/github-merged-prs.js");
    const mergedSpy = vi
      .spyOn(merged, "isPullRequestMerged")
      .mockResolvedValue({ merged: true, mergedAt: "2026-11-16T00:00:00Z" });
    onTestFinished(() => mergedSpy.mockRestore());

    const projectRes = await POST(app, "/api/projects", { allowDuplicate: true, name, cwd });
    const projectId = projectRes.json().id as number;
    const { remoteHostId, row } = await placedTask(app, projectId, hostName, remoteCwd, "exited", {
      status: "done",
      ...task,
    });
    const github = await import("../../src/services/github-write.js");
    const find = vi.spyOn(github, "findPullRequestByHead").mockResolvedValue(null);
    const remove = vi.spyOn(github, "deleteRemoteBranch").mockResolvedValue(undefined);
    onTestFinished(() => {
      find.mockRestore();
      remove.mockRestore();
    });
    const deleteBranchMock = vi.fn().mockResolvedValue({ deleted: true });
    return { app, cwd, projectId, remoteHostId, row, deleteBranchMock, remove };
  }

  const clearDone = (app: TestApp, projectId: number) =>
    POST(app, "/api/tasks/clear-done", { projectIds: [projectId], deleteBranches: true });

  it("deletes a placed task's branch in the worker's clone, not the primary's", async () => {
    const remoteCwd = "/Users/bjoern/Projects/branchdam-mobile";
    const { app, cwd, projectId, remoteHostId, row, deleteBranchMock } = await mergedPlacedTask(
      "widgets-clear-done-worker",
      "ghp_clear_done_worker_host",
      "clear-done-worker-p",
      "ClearDoneRemote",
      remoteCwd,
      { title: "done on the worker", branchName: "mullion/task-clear-done-worker", prNumber: 9 },
    );
    await stubResolveBackend((hostId) =>
      hostId !== remoteHostId ? null : { deleteBranch: deleteBranchMock },
    );

    const res = await clearDone(app, projectId);
    expect(res.statusCode).toBe(200);
    expect(res.json().deleted).toEqual([row.id]);
    expect(res.json().branches).toEqual([
      { id: row.id, branch: "mullion/task-clear-done-worker", deleted: true },
    ]);
    expect(deleteBranchMock).toHaveBeenCalledWith(remoteCwd, "mullion/task-clear-done-worker", {
      force: true,
    });
    expect(deleteBranchMock.mock.calls[0][0]).not.toBe(cwd);
  });

  it("reports no-host-path and does not delete when the worker host has no mapped path", async () => {
    const { app, projectId, row, deleteBranchMock, remove } = await mergedPlacedTask(
      "widgets-clear-done-unmapped",
      "ghp_clear_done_unmapped_host",
      "clear-done-unmapped-p",
      "ClearDoneUnmapped",
      null,
      {
        title: "done, host unmapped",
        branchName: "mullion/task-clear-done-unmapped",
        prNumber: 10,
      },
    );
    await stubResolveBackend({ deleteBranch: deleteBranchMock });

    const res = await clearDone(app, projectId);
    expect(res.statusCode).toBe(200);
    expect(res.json().deleted).toEqual([row.id]);
    expect(res.json().branches).toEqual([
      {
        id: row.id,
        branch: "mullion/task-clear-done-unmapped",
        deleted: false,
        reason: "no-host-path",
      },
    ]);
    expect(deleteBranchMock).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith(
      "ghp_clear_done_unmapped_host",
      "acme",
      "widgets-clear-done-unmapped",
      row.branchName,
    );
  });
});
