// POST /internal/git-reattach-task-branch (#4523): the agent's side, on a real
// repository under its PROJECTS_ROOTS.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import {
  createInternalPtyHarness,
  createInternalChildProcessHarness,
  createBundleSyncHarness,
  createInternalAgentEnv,
  agentAuth,
} from "../helpers/internal-routes.js";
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
const { commitFile, git, initTaskWorktree } = await import("../helpers/off-branch-repo.js");

describe("internal route: reattach a task branch", () => {
  const env = createInternalAgentEnv();
  beforeAll(() => env.setup());
  afterAll(() => env.teardown());

  it("reattaches the worktree on the agent, as asked by the primary's client", async () => {
    const app = await buildApp();
    const { worktree, branch } = initTaskWorktree(env.projectsRoot);
    git(worktree, ["checkout", "-q", "--detach"]);
    const fix = commitFile(worktree, "fix.txt");
    const client = createGitClient({
      request: (async (url: string, init?: RequestInit) => {
        const res = await app.inject({
          method: "POST",
          url,
          headers: { ...agentAuth(app), "content-type": "application/json" },
          payload: init?.body as string,
        });
        expect(res.statusCode).toBe(200);
        return res.json();
      }) as never,
    });

    expect(await client.reattachTaskBranch(worktree, branch)).toMatchObject({
      outcome: "reattached",
      newSha: fix,
    });
    expect(git(worktree, ["rev-parse", branch])).toBe(fix);
    await app.close();
  });

  it("rejects a missing branch and a path outside the projects roots", async () => {
    const app = await buildApp();
    const post = (payload: Record<string, string>) =>
      app.inject({
        method: "POST",
        url: "/internal/git-reattach-task-branch",
        headers: agentAuth(app),
        payload,
      });

    expect((await post({ cwd: env.projectsRoot })).statusCode).toBe(400);
    const outside = await post({ cwd: os.homedir(), branch: "mullion/task-7-off-branch" });
    expect(outside.statusCode).toBeGreaterThanOrEqual(400);
    await app.close();
  });
});
