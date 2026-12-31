import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";
import {
  createInternalPtyHarness,
  createInternalChildProcessHarness,
  createBundleSyncHarness,
  createInternalAgentEnv,
  agentAuth,
} from "../helpers/internal-routes.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type * as GitDiffNs from "../../src/services/git-diff.js";
type GitDiffModule = typeof GitDiffNs;

const ptyHarness = createInternalPtyHarness();
const childProcessHarness = createInternalChildProcessHarness();
const bundleSyncHarness = createBundleSyncHarness();

vi.mock("node-pty", () => ptyHarness.mockModule());
vi.mock("node:child_process", async (importOriginal) =>
  childProcessHarness.mockModule(await importOriginal()),
);
vi.mock("../../src/services/bundle-sync.js", () => bundleSyncHarness.mockModule());
// Passes through to the real helper unless a test sets an override: a remote
// that answers the fetch but not the branch lookup cannot be built from a
// real repo.
const branchCheck = vi.hoisted(() => ({ override: undefined as boolean | null | undefined }));
vi.mock("../../src/services/git-diff.js", async (importOriginal) => {
  const actual = await importOriginal<GitDiffModule>();
  return {
    ...actual,
    branchExistsOnOrigin: (cwd: string, branch: string) =>
      branchCheck.override === undefined
        ? actual.branchExistsOnOrigin(cwd, branch)
        : Promise.resolve(branchCheck.override),
  };
});
const { buildApp } = await import("../../src/app.js");
const { clearAgentsCacheForTests } = await import("../../src/services/agent-detect.js");
const { gitEnv } = await import("../../src/services/git-env.js");

describe("internal routes: git status, diff, branch, and repo", () => {
  const env = createInternalAgentEnv();
  let projectsRoot: string;
  beforeAll(() => {
    env.setup();
    projectsRoot = env.projectsRoot;
  });
  afterAll(() => {
    env.teardown();
  });
  beforeEach(() => {
    ptyHarness.reset();
    childProcessHarness.reset();
    bundleSyncHarness.reset();
    clearAgentsCacheForTests();
    branchCheck.override = undefined;
  });

  it("resolves a github.com owner/repo from this host's own .git/config (issue #27)", async () => {
    const app = await buildApp();
    const cwd = path.join(projectsRoot, "git-repo");
    const res = await app.inject({
      method: "GET",
      url: `/internal/github-repo?cwd=${encodeURIComponent(cwd)}`,
      headers: agentAuth(app),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ owner: "s3ntin3l8", repo: "mullion-session-manager" });
    await app.close();
  });

  it("drops this agent's saved status after a write, not after a POST that reads", async () => {
    const { execFileSync } = await import("node:child_process");
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(projectsRoot, "saved-status-"));
    execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "pipe", env: gitEnv() });
    const post = (route: string, payload: object) =>
      app.inject({
        method: "POST",
        url: `/internal/project-files/${route}`,
        headers: agentAuth(app),
        payload: { cwd, ...payload },
      });
    const files = async () => {
      const res = await app.inject({
        method: "GET",
        url: `/internal/git-status?cwd=${encodeURIComponent(cwd)}`,
        headers: agentAuth(app),
      });
      return res.json().status.files.length;
    };
    expect(await files()).toBe(0);

    fs.writeFileSync(path.join(cwd, "outside.txt"), "x");
    expect((await post("read", { path: "outside.txt" })).statusCode).toBe(200);
    expect(await files()).toBe(0);

    const written = await post("write", { path: "b.txt", content: "b", create: true });
    expect(written.statusCode).toBe(200);
    expect(await files()).toBe(2);
    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("resolves null for a repo with no github.com origin remote", async () => {
    // A separate root (not projectsRoot) so this bare repo never shows up
    // as an extra candidate in the "discovers candidates" test's exact
    // single-entry assertion above.
    const bareRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-bare-root-"));
    fs.mkdirSync(path.join(bareRoot, "bare-repo", ".git"), { recursive: true });
    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = bareRoot;

    const app = await buildApp();
    const res = await app.inject({
      method: "GET",
      url: `/internal/github-repo?cwd=${encodeURIComponent(path.join(bareRoot, "bare-repo"))}`,
      headers: agentAuth(app),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toBeNull();

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(bareRoot, { recursive: true, force: true });
    await app.close();
  });

  it("requires a cwd query param for github-repo, and rejects one outside PROJECTS_ROOTS", async () => {
    const app = await buildApp();
    const missing = await app.inject({
      method: "GET",
      url: "/internal/github-repo",
      headers: agentAuth(app),
    });
    expect(missing.statusCode).toBe(400);

    const outsideRoots = fs.mkdtempSync(path.join(os.tmpdir(), "internal-github-outside-"));
    const outside = await app.inject({
      method: "GET",
      url: `/internal/github-repo?cwd=${encodeURIComponent(outsideRoots)}`,
      headers: agentAuth(app),
    });
    expect(outside.statusCode).toBe(400);

    fs.rmSync(outsideRoots, { recursive: true, force: true });
    await app.close();
  });

  it("resolves the current branch from this host's own HEAD (issue #96)", async () => {
    const app = await buildApp();
    const cwd = path.join(projectsRoot, "git-repo");
    fs.writeFileSync(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");

    const res = await app.inject({
      method: "GET",
      url: `/internal/git-branch?cwd=${encodeURIComponent(cwd)}`,
      headers: agentAuth(app),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toBe("main");
    await app.close();
  });

  it("requires a cwd query param for git-branch, and rejects one outside PROJECTS_ROOTS", async () => {
    const app = await buildApp();
    const missing = await app.inject({
      method: "GET",
      url: "/internal/git-branch",
      headers: agentAuth(app),
    });
    expect(missing.statusCode).toBe(400);

    const outsideRoots = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-branch-outside-"));
    const outside = await app.inject({
      method: "GET",
      url: `/internal/git-branch?cwd=${encodeURIComponent(outsideRoots)}`,
      headers: agentAuth(app),
    });
    expect(outside.statusCode).toBe(400);

    fs.rmSync(outsideRoots, { recursive: true, force: true });
    await app.close();
  });

  it("resolves git status from this host's own filesystem (issue #76)", async () => {
    const { execFileSync } = await import("node:child_process");
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-status-root-"));
    const cwd = path.join(repoRoot, "real-repo");
    fs.mkdirSync(cwd, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "pipe", env: gitEnv() });
    fs.writeFileSync(path.join(cwd, "a.txt"), "a");
    execFileSync("git", ["add", "-A"], { cwd, stdio: "pipe", env: gitEnv() });
    execFileSync("git", ["commit", "-m", "initial", "--no-verify"], {
      cwd,
      stdio: "pipe",
      env: gitEnv(),
    });

    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = repoRoot;

    const app = await buildApp();
    const res = await app.inject({
      method: "GET",
      url: `/internal/git-status?cwd=${encodeURIComponent(cwd)}`,
      headers: agentAuth(app),
    });
    expect(res.statusCode).toBe(200);
    // { isRepo, status } — not a bare GitStatus — so the primary can tell
    // "not a repo" apart from "repo exists but git status failed
    // transiently" for a remote host the same way it already can locally
    // (isGitRepo/getGitStatus).
    expect(res.json()).toMatchObject({
      isRepo: true,
      status: { branch: "main", isClean: true },
    });

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(repoRoot, { recursive: true, force: true });
    await app.close();
  });

  it("includes a problem when git status fails in a repo, and omits it otherwise (issue #1612)", async () => {
    const { execFileSync } = await import("node:child_process");
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-status-problem-"));
    const cwd = path.join(repoRoot, "bare-flagged");
    fs.mkdirSync(cwd, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "pipe", env: gitEnv() });
    execFileSync("git", ["config", "core.bare", "true"], { cwd, stdio: "pipe", env: gitEnv() });

    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = repoRoot;
    const app = await buildApp();
    const get = () =>
      app.inject({
        method: "GET",
        url: `/internal/git-status?cwd=${encodeURIComponent(cwd)}&fresh=1`,
        headers: agentAuth(app),
      });

    const broken = (await get()).json();
    expect(broken).toMatchObject({ isRepo: true, status: null, problem: { reason: "bare-repo" } });

    execFileSync("git", ["config", "core.bare", "false"], { cwd, stdio: "pipe", env: gitEnv() });
    const healthy = (await get()).json();
    expect(healthy.status).not.toBeNull();
    expect(healthy).not.toHaveProperty("problem");

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(repoRoot, { recursive: true, force: true });
    await app.close();
  });

  it("reports isRepo: false for a directory that isn't a git repo (issue #76)", async () => {
    const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-status-not-a-repo-"));
    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = notARepo;

    const app = await buildApp();
    const res = await app.inject({
      method: "GET",
      url: `/internal/git-status?cwd=${encodeURIComponent(notARepo)}`,
      headers: agentAuth(app),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ isRepo: false, status: null });

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(notARepo, { recursive: true, force: true });
    await app.close();
  });

  it("requires a cwd query param for git-status, and rejects one outside PROJECTS_ROOTS", async () => {
    const app = await buildApp();
    const missing = await app.inject({
      method: "GET",
      url: "/internal/git-status",
      headers: agentAuth(app),
    });
    expect(missing.statusCode).toBe(400);

    const outsideRoots = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-status-outside-"));
    const outside = await app.inject({
      method: "GET",
      url: `/internal/git-status?cwd=${encodeURIComponent(outsideRoots)}`,
      headers: agentAuth(app),
    });
    expect(outside.statusCode).toBe(400);

    fs.rmSync(outsideRoots, { recursive: true, force: true });
    await app.close();
  });

  it("resolves diff stats from this host's own filesystem (issue #202)", async () => {
    const { execFileSync } = await import("node:child_process");
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-diff-root-"));
    const cwd = path.join(repoRoot, "real-repo");
    fs.mkdirSync(cwd, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "pipe", env: gitEnv() });
    fs.writeFileSync(path.join(cwd, "a.txt"), "one\n");
    execFileSync("git", ["add", "-A"], { cwd, stdio: "pipe", env: gitEnv() });
    execFileSync("git", ["commit", "-m", "initial", "--no-verify"], {
      cwd,
      stdio: "pipe",
      env: gitEnv(),
    });
    fs.writeFileSync(path.join(cwd, "a.txt"), "one\ntwo\n");

    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = repoRoot;

    const app = await buildApp();
    const res = await app.inject({
      method: "GET",
      url: `/internal/git-diff?cwd=${encodeURIComponent(cwd)}`,
      headers: agentAuth(app),
    });
    expect(res.statusCode).toBe(200);
    // { isRepo, stats } — same shape as /internal/git-status's own
    // { isRepo, status }, for the same "durable vs. transient" reason.
    expect(res.json()).toEqual({
      isRepo: true,
      stats: { filesChanged: 1, insertions: 1, deletions: 0, workflowFiles: [] },
    });

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(repoRoot, { recursive: true, force: true });
    await app.close();
  });

  it("fresh=1 bypasses the diff-stat cache so the workflow-change gate sees a just-made edit", async () => {
    const { execFileSync } = await import("node:child_process");
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-diff-fresh-root-"));
    const cwd = path.join(repoRoot, "real-repo");
    fs.mkdirSync(cwd, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
    git("init", "-b", "main");
    fs.writeFileSync(path.join(cwd, "a.txt"), "one\n");
    git("add", "-A");
    git("commit", "-m", "initial", "--no-verify");

    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = repoRoot;
    const app = await buildApp();
    const get = (qs = "") =>
      app.inject({
        method: "GET",
        url: `/internal/git-diff?cwd=${encodeURIComponent(cwd)}${qs}`,
        headers: agentAuth(app),
      });

    expect((await get()).json().stats.workflowFiles).toEqual([]);
    fs.mkdirSync(path.join(cwd, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".github", "workflows", "ci.yml"), "name: ci\n");
    git("add", "-A");
    // Cached: the stale, workflow-free answer is still served.
    expect((await get()).json().stats.workflowFiles).toEqual([]);
    expect((await get("&fresh=1")).json().stats.workflowFiles).toEqual([
      ".github/workflows/ci.yml",
    ]);

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(repoRoot, { recursive: true, force: true });
    await app.close();
  });

  it("base=AUTO reports baseResolved so a caller can tell 'no base ref' from 'no changes'", async () => {
    const { execFileSync } = await import("node:child_process");
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-diff-auto-root-"));
    const cwd = path.join(repoRoot, "real-repo");
    fs.mkdirSync(cwd, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
    git("init", "-b", "main");
    fs.writeFileSync(path.join(cwd, "a.txt"), "one\n");
    git("add", "-A");
    git("commit", "-m", "initial", "--no-verify");

    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = repoRoot;
    const app = await buildApp();
    const get = (qs: string) =>
      app.inject({
        method: "GET",
        url: `/internal/git-diff?cwd=${encodeURIComponent(cwd)}${qs}`,
        headers: agentAuth(app),
      });

    // No origin/* ref yet: AUTO resolves to nothing.
    expect((await get("&base=AUTO&fresh=1")).json().baseResolved).toBe(false);
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    expect((await get("&base=AUTO&fresh=1")).json().baseResolved).toBe(true);
    // An explicit base carries no flag: there was nothing to resolve.
    expect((await get("&base=main&fresh=1")).json()).not.toHaveProperty("baseResolved");
    // #3717: only a fresh (strict) read claims strictHistory.
    expect((await get("&base=AUTO&fresh=1")).json().strictHistory).toBe(true);
    expect((await get("&base=AUTO")).json()).not.toHaveProperty("strictHistory");

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(repoRoot, { recursive: true, force: true });
    await app.close();
  });

  it("base=AUTO&fetch=1 fetches origin and reports the workflow files the base changed since the merge-base", async () => {
    const { execFileSync } = await import("node:child_process");
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-diff-fetch-root-"));
    const run = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString().trim();
    const remote = path.join(repoRoot, "remote.git");
    const seed = path.join(repoRoot, "seed");
    const cwd = path.join(repoRoot, "real-repo");
    fs.mkdirSync(remote);
    run(remote, "init", "--bare", "-b", "main");
    fs.mkdirSync(seed);
    run(seed, "init", "-b", "main");
    fs.writeFileSync(path.join(seed, "a.txt"), "one\n");
    run(seed, "add", "-A");
    run(seed, "commit", "-m", "initial", "--no-verify");
    run(seed, "remote", "add", "origin", remote);
    run(seed, "push", "origin", "main");
    run(repoRoot, "clone", remote, cwd);
    // Main moves on after the worktree's clone: a workflow edit lands.
    fs.mkdirSync(path.join(seed, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(seed, ".github", "workflows", "ci.yml"), "name: ci\n");
    run(seed, "add", "-A");
    run(seed, "commit", "-m", "ci", "--no-verify");
    run(seed, "push", "origin", "main");

    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = repoRoot;
    const app = await buildApp();
    const get = (qs: string) =>
      app.inject({
        method: "GET",
        url: `/internal/git-diff?cwd=${encodeURIComponent(cwd)}${qs}`,
        headers: agentAuth(app),
      });

    // Without `fetch` the agent answers as it always did: nothing about upstream.
    const plain = (await get("&base=AUTO&fresh=1")).json();
    expect(plain).not.toHaveProperty("fetched");
    expect(plain).not.toHaveProperty("upstreamWorkflowFiles");
    const fetched = (await get("&base=AUTO&fresh=1&fetch=1")).json();
    expect(fetched).toMatchObject({
      fetched: true,
      baseRef: "origin/main",
      upstreamWorkflowFiles: [".github/workflows/ci.yml"],
    });
    // A `branch` not on origin keeps the delta; one that is on origin reports
    // it and drops the delta (GitHub's refusal is the new-branch check).
    const notPushed = (await get("&base=AUTO&fresh=1&fetch=1&branch=mullion%2Ftask-1")).json();
    expect(notPushed).toMatchObject({
      branchOnOrigin: false,
      upstreamWorkflowFiles: [".github/workflows/ci.yml"],
    });
    run(cwd, "push", "origin", "HEAD:refs/heads/mullion/task-1");
    const pushed = (await get("&base=AUTO&fresh=1&fetch=1&branch=mullion%2Ftask-1")).json();
    expect(pushed).toMatchObject({ branchOnOrigin: true });
    expect(pushed).not.toHaveProperty("upstreamWorkflowFiles");
    // `fetch` needs a fresh AUTO read; anything else ignores it.
    expect((await get("&base=AUTO&fetch=1")).json()).not.toHaveProperty("fetched");
    expect((await get("&base=AUTO&fetch=1")).json()).not.toHaveProperty("workflowFilesAgainstBase");
    expect(fetched.workflowFilesAgainstBase).toBe(true);

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(repoRoot, { recursive: true, force: true });
    await app.close();
  });

  it("base=AUTO&fetch=1 excludes workflow files identical to the freshly fetched default branch", async () => {
    const { execFileSync } = await import("node:child_process");
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-diff-filter-root-"));
    const run = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString().trim();
    const remote = path.join(repoRoot, "remote.git");
    const seed = path.join(repoRoot, "seed");
    const cwd = path.join(repoRoot, "real-repo");
    fs.mkdirSync(remote);
    run(remote, "init", "--bare", "-b", "main");
    fs.mkdirSync(seed);
    run(seed, "init", "-b", "main");
    fs.writeFileSync(path.join(seed, "a.txt"), "one\n");
    run(seed, "add", "-A");
    run(seed, "commit", "-m", "initial", "--no-verify");
    run(seed, "remote", "add", "origin", remote);
    run(seed, "push", "origin", "main");
    run(repoRoot, "clone", remote, cwd);
    run(cwd, "checkout", "-b", "mullion/task-1");
    fs.mkdirSync(path.join(cwd, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".github", "workflows", "ci.yml"), "# same\n");
    run(cwd, "add", "-A");
    const branchSha = (() => {
      run(cwd, "commit", "-m", "branch: same workflow", "--no-verify");
      return run(cwd, "rev-parse", "HEAD");
    })();

    // Main independently carries the exact same workflow file content.
    fs.mkdirSync(path.join(seed, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(seed, ".github", "workflows", "ci.yml"), "# same\n");
    run(seed, "add", "-A");
    run(seed, "commit", "-m", "main: same workflow", "--no-verify");
    const mainSha = run(seed, "rev-parse", "HEAD");
    expect(mainSha).not.toBe(branchSha);
    run(seed, "push", "origin", "main");

    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = repoRoot;
    const app = await buildApp();
    const get = (qs: string) =>
      app.inject({
        method: "GET",
        url: `/internal/git-diff?cwd=${encodeURIComponent(cwd)}${qs}`,
        headers: agentAuth(app),
      });

    const body = (await get("&base=AUTO&fresh=1&fetch=1")).json();
    expect(body).toMatchObject({
      fetched: true,
      strictHistory: true,
      workflowFilesAgainstBase: true,
      stats: { workflowFiles: [] },
    });

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(repoRoot, { recursive: true, force: true });
    await app.close();
  });

  it("base=AUTO&fetch=1 keeps the unfiltered workflowFiles list when fetch fails", async () => {
    const { execFileSync } = await import("node:child_process");
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-diff-fetch-fail-root-"));
    const run = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString().trim();
    const remote = path.join(repoRoot, "remote.git");
    const seed = path.join(repoRoot, "seed");
    const cwd = path.join(repoRoot, "real-repo");
    fs.mkdirSync(remote);
    run(remote, "init", "--bare", "-b", "main");
    fs.mkdirSync(seed);
    run(seed, "init", "-b", "main");
    fs.writeFileSync(path.join(seed, "a.txt"), "one\n");
    run(seed, "add", "-A");
    run(seed, "commit", "-m", "initial", "--no-verify");
    run(seed, "remote", "add", "origin", remote);
    run(seed, "push", "origin", "main");
    run(repoRoot, "clone", remote, cwd);
    run(cwd, "checkout", "-b", "mullion/task-1");
    fs.mkdirSync(path.join(cwd, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".github", "workflows", "ci.yml"), "# same\n");
    run(cwd, "add", "-A");
    run(cwd, "commit", "-m", "branch: same workflow", "--no-verify");

    // Seed caches the identical workflow on origin/main, then origin disappears
    // so fetch fails and the cached ref must not be allowed to clear the hold.
    fs.mkdirSync(path.join(seed, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(seed, ".github", "workflows", "ci.yml"), "# same\n");
    run(seed, "add", "-A");
    run(seed, "commit", "-m", "main: same workflow", "--no-verify");
    run(seed, "push", "origin", "main");
    run(cwd, "fetch", "origin");
    fs.rmSync(remote, { recursive: true, force: true });

    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = repoRoot;
    const app = await buildApp();
    const res = await app.inject({
      method: "GET",
      url: `/internal/git-diff?cwd=${encodeURIComponent(cwd)}&base=AUTO&fresh=1&fetch=1`,
      headers: agentAuth(app),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      fetched: false,
      baseResolved: true,
      strictHistory: true,
      stats: { workflowFiles: [".github/workflows/ci.yml"] },
    });

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(repoRoot, { recursive: true, force: true });
    await app.close();
  });

  it("base=AUTO&fetch=1&branch= omits branchOnOrigin and the delta when the branch lookup fails, and skips it for a branch with its own workflow edits", async () => {
    const { execFileSync } = await import("node:child_process");
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-diff-null-root-"));
    const run = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString().trim();
    const remote = path.join(repoRoot, "remote.git");
    const seed = path.join(repoRoot, "seed");
    const cwd = path.join(repoRoot, "real-repo");
    fs.mkdirSync(remote);
    run(remote, "init", "--bare", "-b", "main");
    fs.mkdirSync(seed);
    run(seed, "init", "-b", "main");
    fs.writeFileSync(path.join(seed, "a.txt"), "one\n");
    run(seed, "add", "-A");
    run(seed, "commit", "-m", "initial", "--no-verify");
    run(seed, "remote", "add", "origin", remote);
    run(seed, "push", "origin", "main");
    run(repoRoot, "clone", remote, cwd);
    fs.mkdirSync(path.join(seed, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(seed, ".github", "workflows", "ci.yml"), "name: ci\n");
    run(seed, "add", "-A");
    run(seed, "commit", "-m", "ci", "--no-verify");
    run(seed, "push", "origin", "main");

    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = repoRoot;
    const app = await buildApp();
    const get = (qs: string) =>
      app.inject({
        method: "GET",
        url: `/internal/git-diff?cwd=${encodeURIComponent(cwd)}&base=AUTO&fresh=1&fetch=1${qs}`,
        headers: agentAuth(app),
      });
    const q = "&branch=mullion%2Ftask-1";

    // The lookup could not be asked: nothing is proposed and the key is omitted.
    branchCheck.override = null;
    const unanswerable = (await get(q)).json();
    expect(unanswerable).toMatchObject({ fetched: true });
    expect(unanswerable).not.toHaveProperty("branchOnOrigin");
    expect(unanswerable).not.toHaveProperty("upstreamWorkflowFiles");

    // A branch with its own workflow edit never asks the remote about itself.
    branchCheck.override = false;
    fs.mkdirSync(path.join(cwd, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".github", "workflows", "own.yml"), "name: own\n");
    run(cwd, "add", "-A");
    run(cwd, "commit", "-m", "own workflow", "--no-verify");
    const own = (await get(q)).json();
    expect(own).not.toHaveProperty("branchOnOrigin");
    expect(own).not.toHaveProperty("upstreamWorkflowFiles");

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(repoRoot, { recursive: true, force: true });
    await app.close();
  });

  it("git-workflow-covers answers whether an approval still covers a later head (#3717)", async () => {
    const { execFileSync } = await import("node:child_process");
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-covers-root-"));
    const cwd = path.join(repoRoot, "real-repo");
    fs.mkdirSync(cwd, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString().trim();
    const commit = (file: string, body: string) => {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      fs.writeFileSync(path.join(cwd, file), body);
      git("add", "-A");
      git("commit", "-m", file, "--no-verify");
      return git("rev-parse", "HEAD");
    };
    git("init", "-b", "main");
    commit("a.txt", "one\n");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const approved = commit(".github/workflows/ci.yml", "name: ci\n");
    const fix = commit("a.txt", "two\n");
    const edit = commit(".github/workflows/ci.yml", "name: changed\n");

    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = repoRoot;
    const app = await buildApp();
    const get = (qs: string) =>
      app.inject({
        method: "GET",
        url: `/internal/git-workflow-covers?cwd=${encodeURIComponent(cwd)}${qs}`,
        headers: agentAuth(app),
      });

    expect((await get(`&approved=${approved}&head=${fix}`)).json()).toEqual({ covers: true });
    expect((await get(`&approved=${approved}&head=${edit}`)).json()).toEqual({ covers: false });
    expect((await get(`&approved=${approved}&head=--all`)).statusCode).toBe(400);
    expect((await get(`&head=${fix}`)).statusCode).toBe(400);

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(repoRoot, { recursive: true, force: true });
    await app.close();
  });

  it("git-workflow-diff returns the workflow patch at the asked commit", async () => {
    const { execFileSync } = await import("node:child_process");
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-wfdiff-root-"));
    const cwd = path.join(repoRoot, "real-repo");
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-wfdiff-outside-"));
    fs.mkdirSync(path.join(cwd, ".github", "workflows"), { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString().trim();
    git("init", "-b", "main");
    git("commit", "--allow-empty", "-m", "initial", "--no-verify");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    fs.writeFileSync(path.join(cwd, ".github", "workflows", "ci.yml"), "name: ci\n");
    git("add", "-A");
    git("commit", "-m", "ci", "--no-verify");
    const head = git("rev-parse", "HEAD");

    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = repoRoot;
    const app = await buildApp();
    const get = (qs: string) =>
      app.inject({
        method: "GET",
        url: `/internal/git-workflow-diff${qs}`,
        headers: agentAuth(app),
      });
    const at = (dir: string) => `?cwd=${encodeURIComponent(dir)}&head=`;

    expect((await get(`${at(cwd)}${head}`)).json().patch).toContain("+name: ci");
    expect((await get(`${at(repoRoot)}${head}`)).json()).toEqual({ patch: null });
    expect((await get(`${at(cwd)}--all`)).statusCode).toBe(400);
    expect((await get(`?head=${head}`)).statusCode).toBe(400);
    expect((await get(`${at(outside)}${head}`)).statusCode).toBe(400);

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(repoRoot, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    await app.close();
  });

  it("git-workflow-covers needs a cwd, and answers false outside a git repo (#3717)", async () => {
    const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-covers-not-a-repo-"));
    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = notARepo;
    const app = await buildApp();
    const sha = "a".repeat(40);
    const missing = await app.inject({
      method: "GET",
      url: `/internal/git-workflow-covers?approved=${sha}&head=${sha}`,
      headers: agentAuth(app),
    });
    expect(missing.statusCode).toBe(400);
    const res = await app.inject({
      method: "GET",
      url: `/internal/git-workflow-covers?cwd=${encodeURIComponent(notARepo)}&approved=${sha}&head=${sha}`,
      headers: agentAuth(app),
    });
    expect(res.json()).toEqual({ covers: false });
    // The cwd guard: a path outside PROJECTS_ROOTS is refused, not answered.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-covers-outside-"));
    const refused = await app.inject({
      method: "GET",
      url: `/internal/git-workflow-covers?cwd=${encodeURIComponent(outside)}&approved=${sha}&head=${sha}`,
      headers: agentAuth(app),
    });
    expect(refused.statusCode).toBe(400);
    fs.rmSync(outside, { recursive: true, force: true });

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(notARepo, { recursive: true, force: true });
    await app.close();
  });

  it("reports isRepo: false for a git-diff cwd that isn't a git repo (issue #202)", async () => {
    const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-diff-not-a-repo-"));
    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = notARepo;

    const app = await buildApp();
    const res = await app.inject({
      method: "GET",
      url: `/internal/git-diff?cwd=${encodeURIComponent(notARepo)}`,
      headers: agentAuth(app),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ isRepo: false, stats: null });

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(notARepo, { recursive: true, force: true });
    await app.close();
  });

  it("requires a cwd query param for git-diff, and rejects one outside PROJECTS_ROOTS", async () => {
    const app = await buildApp();
    const missing = await app.inject({
      method: "GET",
      url: "/internal/git-diff",
      headers: agentAuth(app),
    });
    expect(missing.statusCode).toBe(400);

    const outsideRoots = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-diff-outside-"));
    const outside = await app.inject({
      method: "GET",
      url: `/internal/git-diff?cwd=${encodeURIComponent(outsideRoots)}`,
      headers: agentAuth(app),
    });
    expect(outside.statusCode).toBe(400);

    fs.rmSync(outsideRoots, { recursive: true, force: true });
    await app.close();
  });

  it("resolves branches and worktrees from this host's own filesystem (issue #162)", async () => {
    const { execFileSync } = await import("node:child_process");
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-branches-root-"));
    const cwd = path.join(repoRoot, "real-repo");
    fs.mkdirSync(cwd, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "pipe", env: gitEnv() });
    fs.writeFileSync(path.join(cwd, "a.txt"), "a");
    execFileSync("git", ["add", "-A"], { cwd, stdio: "pipe", env: gitEnv() });
    execFileSync("git", ["commit", "-m", "initial", "--no-verify"], {
      cwd,
      stdio: "pipe",
      env: gitEnv(),
    });
    execFileSync("git", ["branch", "feature/foo"], { cwd, stdio: "pipe", env: gitEnv() });

    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = repoRoot;

    const app = await buildApp();
    const res = await app.inject({
      method: "GET",
      url: `/internal/git-branches?cwd=${encodeURIComponent(cwd)}`,
      headers: agentAuth(app),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // objectContaining, not exact equality — issue #442 adds unconditional
    // enrichment fields (lastCommitRelative etc.) to every branch entry.
    expect(body.branches).toContainEqual(
      expect.objectContaining({ name: "main", isCurrent: true }),
    );
    expect(body.branches).toContainEqual(
      expect.objectContaining({ name: "feature/foo", isCurrent: false }),
    );
    expect(body.branches.every((b: { isMerged?: boolean }) => b.isMerged === undefined)).toBe(true);
    expect(body.worktrees).toEqual([{ path: cwd, branch: "main", isMain: true }]);

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(repoRoot, { recursive: true, force: true });
    await app.close();
  });

  it("serves history, commit detail and a commit file diff from this host (issue #1969)", async () => {
    const { execFileSync } = await import("node:child_process");
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-history-root-"));
    const cwd = path.join(repoRoot, "real-repo");
    fs.mkdirSync(cwd, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() }).toString().trim();
    git("init", "-b", "main");
    fs.writeFileSync(path.join(cwd, "a.txt"), "one\n");
    git("add", "-A");
    git("commit", "-m", "first", "--no-verify");
    const head = git("rev-parse", "HEAD");
    git("worktree", "add", "-b", "wt-branch", path.join(repoRoot, "wt"));

    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = repoRoot;
    const app = await buildApp();
    const get = (url: string) => app.inject({ method: "GET", url, headers: agentAuth(app) });
    const q = encodeURIComponent(cwd);

    const log = await get(`/internal/git-log?cwd=${q}&limit=5&scope=head`);
    expect(log.statusCode).toBe(200);
    expect(log.json().commits[0]).toEqual(expect.objectContaining({ sha: head, subject: "first" }));

    const wtPath = git("worktree", "list", "--porcelain")
      .split("\n")
      .find((l) => l.endsWith("/wt"))!
      .replace("worktree ", "");
    const inWt = await get(`/internal/git-log?cwd=${q}&worktree=${encodeURIComponent(wtPath)}`);
    expect(inWt.json().commits).toHaveLength(1);

    const forbidden = await get(
      `/internal/git-log?cwd=${q}&worktree=${encodeURIComponent("/tmp")}`,
    );
    expect(forbidden.statusCode).toBe(200);
    expect(forbidden.json()).toEqual({ commits: null, forbidden: true });

    expect((await get(`/internal/git-log?cwd=${q}&skip=-1`)).statusCode).toBe(400);
    expect((await get(`/internal/git-log?cwd=${q}&scope=nope`)).statusCode).toBe(400);
    expect((await get("/internal/git-log")).statusCode).toBe(400);

    const commit = await get(`/internal/git-commit?cwd=${q}&sha=${head}`);
    expect(commit.json().detail).toEqual(
      expect.objectContaining({
        sha: head,
        files: [expect.objectContaining({ path: "a.txt" })],
      }),
    );
    expect((await get(`/internal/git-commit?cwd=${q}&sha=zz`)).statusCode).toBe(400);
    expect((await get(`/internal/git-commit?sha=${head}`)).statusCode).toBe(400);
    const forbiddenCommit = await get(
      `/internal/git-commit?cwd=${q}&sha=${head}&worktree=${encodeURIComponent("/tmp")}`,
    );
    expect(forbiddenCommit.json()).toEqual({ detail: null, forbidden: true });

    const file = await get(`/internal/git-commit-file?cwd=${q}&sha=${head}&path=a.txt`);
    expect(file.json().patch).toContain("+one");
    expect(
      (await get(`/internal/git-commit-file?cwd=${q}&sha=${head}&path=..%2Fx`)).statusCode,
    ).toBe(400);
    expect((await get(`/internal/git-commit-file?sha=${head}&path=a.txt`)).statusCode).toBe(400);
    const forbiddenFile = await get(
      `/internal/git-commit-file?cwd=${q}&sha=${head}&path=a.txt&worktree=${encodeURIComponent("/tmp")}`,
    );
    expect(forbiddenFile.json()).toEqual({ patch: null, forbidden: true });

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(repoRoot, { recursive: true, force: true });
    await app.close();
  });

  it("resolves isMerged when ?detail=1 is set (issue #442)", async () => {
    const { execFileSync } = await import("node:child_process");
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-branches-detail-root-"));
    const cwd = path.join(repoRoot, "real-repo");
    fs.mkdirSync(cwd, { recursive: true });
    const run = (args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
    run(["init", "-b", "main"]);
    fs.writeFileSync(path.join(cwd, "a.txt"), "a");
    run(["add", "-A"]);
    run(["commit", "-m", "initial", "--no-verify"]);
    run(["checkout", "-b", "merged-branch"]);
    run(["checkout", "main"]);
    run(["merge", "merged-branch", "--no-edit"]);

    const remoteDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "internal-git-branches-detail-origin-"),
    );
    run(["remote", "add", "origin", remoteDir]);
    execFileSync("git", ["init", "--bare", "-b", "main"], {
      cwd: remoteDir,
      stdio: "pipe",
      env: gitEnv(),
    });
    run(["push", "-u", "origin", "main"]);

    const previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = repoRoot;
    const app = await buildApp();

    const res = await app.inject({
      method: "GET",
      url: `/internal/git-branches?cwd=${encodeURIComponent(cwd)}&detail=1`,
      headers: agentAuth(app),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.branches.find((b: { name: string }) => b.name === "merged-branch").isMerged).toBe(
      true,
    );

    process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(repoRoot, { recursive: true, force: true });
    fs.rmSync(remoteDir, { recursive: true, force: true });
    await app.close();
  });

  it("requires a cwd query param for git-branches, and rejects one outside PROJECTS_ROOTS", async () => {
    const app = await buildApp();
    const missing = await app.inject({
      method: "GET",
      url: "/internal/git-branches",
      headers: agentAuth(app),
    });
    expect(missing.statusCode).toBe(400);

    const outsideRoots = fs.mkdtempSync(path.join(os.tmpdir(), "internal-git-branches-outside-"));
    const outside = await app.inject({
      method: "GET",
      url: `/internal/git-branches?cwd=${encodeURIComponent(outsideRoots)}`,
      headers: agentAuth(app),
    });
    expect(outside.statusCode).toBe(400);

    fs.rmSync(outsideRoots, { recursive: true, force: true });
    await app.close();
  });
});
