import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { createInternalAgentEnv, agentAuth } from "../helpers/internal-routes.js";

vi.mock("node-pty", () => plainNodePtyMock());

const env = createInternalAgentEnv();
const { buildApp } = await import("../../src/app.js");
const { gitEnv } = await import("../../src/services/git-env.js");

describe("GET /internal/git-changed-files (#4317)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cwd: string;
  let base: string;

  const git = (...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { env: gitEnv() })
      .toString()
      .trim();

  beforeAll(async () => {
    env.setup();
    cwd = path.join(env.projectsRoot, "changed");
    fs.mkdirSync(cwd);
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "base");
    base = git("rev-parse", "HEAD");
    fs.writeFileSync(path.join(cwd, "a.ts"), "a");
    git("add", "-A");
    git("commit", "-q", "-m", "a");
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    env.teardown();
  });

  const get = (query: Record<string, string>) =>
    app.inject({ url: "/internal/git-changed-files", query, headers: agentAuth(app) });

  it("lists the worktree's changes, and skips the diff for a known head", async () => {
    const first = await get({ cwd, worktree: cwd, base });
    expect(first.json().changes.files).toEqual(["a.ts"]);
    expect(first.json().changes.changedLines).toEqual({ "a.ts": 1 });
    const { key } = first.json().changes;

    const again = await get({ cwd, worktree: cwd, base, known: key });
    expect(again.json()).toEqual({ changes: { key, files: null } });
  });

  it("reads the branch from the checkout when the worktree is gone", async () => {
    const worktree = path.join(cwd, "gone");
    const res = await get({ cwd, worktree, branch: "main", base });
    expect(res.json().changes.files).toEqual(["a.ts"]);
  });

  it("answers null when the files cannot be read", async () => {
    expect((await get({ cwd, base })).json()).toEqual({ changes: null });
    expect((await get({ cwd, branch: "missing", base })).json()).toEqual({ changes: null });
    expect((await get({ cwd, branch: "main", base: "0".repeat(40) })).json()).toEqual({
      changes: null,
    });
  });

  it("refuses bad input and paths outside the projects roots", async () => {
    for (const query of [
      { base },
      { cwd, base: "HEAD" },
      { cwd, base, branch: "--output=x" },
      { cwd: "/etc", base },
      { cwd, base, worktree: "/etc" },
    ] as Record<string, string>[]) {
      expect((await get(query)).statusCode).toBe(400);
    }
  });
});
