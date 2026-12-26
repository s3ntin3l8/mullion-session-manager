// GET /internal/git-task-worktree/check and POST .../repair (#4379): the
// agent's side, on a real repository under its PROJECTS_ROOTS, as asked by the
// primary's client.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import {
  createInternalPtyHarness,
  createInternalChildProcessHarness,
  createBundleSyncHarness,
  createInternalAgentEnv,
  agentAuth,
} from "../helpers/internal-routes.js";
import fs from "node:fs";
import os from "node:os";

const ptyHarness = createInternalPtyHarness();
const childProcessHarness = createInternalChildProcessHarness();
const bundleSyncHarness = createBundleSyncHarness();

vi.mock("node-pty", () => ptyHarness.mockModule());
vi.mock("node:child_process", async (importOriginal) =>
  childProcessHarness.mockModule(await importOriginal()),
);
vi.mock("../../src/services/bundle-sync.js", () => bundleSyncHarness.mockModule());
const { buildApp } = await import("../../src/app.js");
const { createGitClient } = await import("../../src/services/remote-host-git.js");
// Imported after the mocks: it pulls in node:child_process.
const { git, initTaskWorktree } = await import("../helpers/off-branch-repo.js");

describe("internal routes: check and repair a task worktree", () => {
  const env = createInternalAgentEnv();
  beforeAll(() => env.setup());
  afterAll(() => env.teardown());

  it("reports a broken worktree and repairs it", async () => {
    const app = await buildApp();
    const { repo, worktree, branch } = initTaskWorktree(env.projectsRoot);
    const client = createGitClient({
      request: (async (url: string, init?: RequestInit) => {
        const res = await app.inject({
          method: init?.method === "POST" ? "POST" : "GET",
          url,
          headers: { ...agentAuth(app), "content-type": "application/json" },
          payload: init?.body as string | undefined,
        });
        expect(res.statusCode).toBe(200);
        return res.json();
      }) as never,
    });

    expect(await client.checkTaskWorktree(worktree, repo)).toEqual({ state: "usable" });
    fs.rmSync(worktree, { recursive: true, force: true });
    expect(await client.checkTaskWorktree(worktree, repo)).toEqual({
      state: "broken",
      content: "missing",
    });
    expect(
      await client.repairTaskWorktree({
        cwd: repo,
        worktreePath: worktree,
        branchName: branch,
      }),
    ).toMatchObject({ outcome: "ready", branch });
    expect(git(worktree, ["branch", "--show-current"])).toBe(branch);
    await app.close();
  });

  it("rejects missing fields and paths outside the projects roots", async () => {
    const app = await buildApp();
    const headers = agentAuth(app);
    const statuses = await Promise.all(
      [
        "/internal/git-task-worktree/check",
        `/internal/git-task-worktree/check?worktreePath=${encodeURIComponent(os.homedir())}`,
      ].map(async (url) => (await app.inject({ method: "GET", url, headers })).statusCode),
    );
    for (const status of statuses) expect(status).toBeGreaterThanOrEqual(400);
    const repair = await app.inject({
      method: "POST",
      url: "/internal/git-task-worktree/repair",
      headers,
      payload: { cwd: env.projectsRoot },
    });
    expect(repair.statusCode).toBe(400);
    await app.close();
  });
});
