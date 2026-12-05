import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import {
  createInternalPtyHarness,
  createInternalChildProcessHarness,
  createBundleSyncHarness,
  createInternalAgentEnv,
  agentAuth,
} from "../helpers/internal-routes.js";
import path from "node:path";
import fs from "node:fs";

// Issue #2135 — /internal/git-worktree/tip-state, against a real temp repo.
const ptyHarness = createInternalPtyHarness();
const childProcessHarness = createInternalChildProcessHarness();
const bundleSyncHarness = createBundleSyncHarness();

vi.mock("node-pty", () => ptyHarness.mockModule());
vi.mock("node:child_process", async (importOriginal) =>
  childProcessHarness.mockModule(await importOriginal()),
);
vi.mock("../../src/services/bundle-sync.js", () => bundleSyncHarness.mockModule());
const { buildApp } = await import("../../src/app.js");
const { gitEnv } = await import("../../src/services/git-env.js");
const { execFileSync } = await import("node:child_process");

describe("GET /internal/git-worktree/tip-state (#2135)", () => {
  const env = createInternalAgentEnv();
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cwd: string;
  const branch = "mullion/task-1-x";

  const git = (args: string[]) =>
    execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString().trim();
  const commit = (file: string, content: string, message: string) => {
    fs.writeFileSync(path.join(cwd, file), content);
    git(["add", "-A"]);
    git(["commit", "-m", message, "--no-verify"]);
  };
  const tipState = (query: string) =>
    app.inject({ url: `/internal/git-worktree/tip-state?${query}`, headers: agentAuth(app) });
  const forRepo = (extra = "") =>
    tipState(`cwd=${encodeURIComponent(cwd)}&branch=${encodeURIComponent(branch)}${extra}`);

  beforeAll(async () => {
    env.setup();
    app = await buildApp();
  });
  afterAll(async () => {
    await app.close();
    env.teardown();
  });
  beforeEach(() => {
    childProcessHarness.reset();
    cwd = fs.mkdtempSync(path.join(env.projectsRoot, "tip-state-"));
    git(["init", "-b", "main"]);
    commit("a.txt", "a\n", "initial");
    git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(["checkout", "-b", branch]);
  });

  it("reports a clean tip identical to the base", async () => {
    const res = await forRepo();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      headSha: git(["rev-parse", "HEAD"]),
      branchSha: git(["rev-parse", "HEAD"]),
      operationInProgress: false,
      baseRef: "origin/main",
      filesChanged: 0,
    });
  });

  it("counts the files a branch changes, against the default or a given base", async () => {
    commit("b.txt", "b\n", "worker commit");
    expect((await forRepo()).json()).toMatchObject({ filesChanged: 1, baseRef: "origin/main" });
    expect((await forRepo("&base=main")).json()).toMatchObject({
      filesChanged: 1,
      baseRef: "main",
    });
    expect((await forRepo(`&base=${branch}`)).json()).toMatchObject({ filesChanged: 0 });
  });

  it("reports a detached HEAD mid-rebase: HEAD is not the branch tip and a rebase is in progress", async () => {
    commit("a.txt", "branch\n", "worker commit");
    const tip = git(["rev-parse", "HEAD"]);
    git(["checkout", "main"]);
    commit("a.txt", "main\n", "conflicting base commit");
    git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(["checkout", branch]);
    expect(() => git(["rebase", "main"])).toThrow();

    const body = (await forRepo()).json();
    expect(body.branchSha).toBe(tip);
    expect(body.headSha).toBe(git(["rev-parse", "main"]));
    expect(body.operationInProgress).toBe(true);
  });

  it("answers nulls, never a zero, when the base or the branch does not resolve", async () => {
    git(["update-ref", "-d", "refs/remotes/origin/main"]);
    expect((await forRepo("&base=origin/nope")).json()).toMatchObject({
      baseRef: null,
      filesChanged: null,
    });
    const res = await tipState(`cwd=${encodeURIComponent(cwd)}&branch=gone`);
    expect(res.json()).toMatchObject({ branchSha: null });
    const plain = fs.mkdtempSync(path.join(env.projectsRoot, "not-a-repo-"));
    expect((await tipState(`cwd=${encodeURIComponent(plain)}&branch=main`)).json()).toEqual({
      headSha: null,
      branchSha: null,
      operationInProgress: false,
      baseRef: null,
      filesChanged: null,
    });
  });

  it.each([
    ["no cwd", () => `branch=${encodeURIComponent(branch)}`],
    ["an option-shaped branch", () => `cwd=${encodeURIComponent(cwd)}&branch=--output%3Dx`],
    ["an option-shaped base", () => `cwd=${encodeURIComponent(cwd)}&branch=main&base=--output%3Dx`],
    ["revision syntax in the base", () => `cwd=${encodeURIComponent(cwd)}&branch=main&base=HEAD~1`],
    ["HEAD as the base", () => `cwd=${encodeURIComponent(cwd)}&branch=main&base=HEAD`],
    ["@ as the base", () => `cwd=${encodeURIComponent(cwd)}&branch=main&base=%40`],
    [
      "a reflog position as the base",
      () => `cwd=${encodeURIComponent(cwd)}&branch=main&base=%40%7B0%7D`,
    ],
  ])("rejects %s with a 400", async (_label, query) => {
    expect((await tipState(query())).statusCode).toBe(400);
  });

  it("rejects a cwd outside this agent's roots, including a traversal out of one", async () => {
    for (const outside of ["/etc", `${env.projectsRoot}/../..`]) {
      const res = await tipState(`cwd=${encodeURIComponent(outside)}&branch=main`);
      expect(res.statusCode).toBe(400);
    }
  });
});
