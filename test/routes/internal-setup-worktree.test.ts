import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { gitEnv } from "../../src/services/git-env.js";
import { seedAgentIdentity, clearAgentIdentity } from "../helpers/internal-routes.js";
import { agentAuth } from "../helpers/agent-identity.js";

// The agent-side /internal/git-setup-worktree/retire (#4422), over a real repo.
const { buildApp } = await import("../../src/app.js");

const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString();

describe("POST /internal/git-setup-worktree/retire (agent role)", () => {
  let root: string;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "internal-setup-retire-"));
    process.env.MULLION_ROLE = "agent";
    seedAgentIdentity();
    process.env.PROJECTS_ROOTS = root;
  });
  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.MULLION_ROLE;
    clearAgentIdentity();
    delete process.env.PROJECTS_ROOTS;
  });

  it("renames an unpushed branch, and refuses a worktree outside the roots", async () => {
    const cwd = path.join(root, "repo");
    fs.mkdirSync(cwd);
    git(cwd, ["init", "-b", "main"]);
    git(cwd, ["commit", "--allow-empty", "-m", "initial", "--no-verify"]);
    const worktreePath = path.join(root, "wt");
    git(cwd, ["worktree", "add", "-b", "mullion/setup-demo", worktreePath, "main"]);
    git(worktreePath, ["commit", "--allow-empty", "-m", "work", "--no-verify"]);

    const app = await buildApp();
    const retire = (payload: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: "/internal/git-setup-worktree/retire",
        headers: agentAuth(app),
        payload: { cwd, worktreePath, branch: "mullion/setup-demo", keep: true, ...payload },
      });
    const res = await retire({});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      outcome: "replaceable",
      keptBranch: "mullion/setup-demo-previous-1",
    });

    const outside = os.tmpdir();
    expect((await retire({ worktreePath: outside })).statusCode).toBe(400);
    expect((await retire({ cwd: outside })).statusCode).toBe(400);
    await app.close();
  });
});
