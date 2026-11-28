import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";
import {
  createInternalPtyHarness,
  createInternalChildProcessHarness,
  createBundleSyncHarness,
  createInternalAgentEnv,
  INTERNAL_TEST_TOKEN,
} from "../helpers/internal-routes.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// `.worktreeinclude` on a REMOTE host: the primary asks the agent that owns
// the checkout to cut the worktree (/internal/git-worktree and its
// /checkout sibling), and the copy runs there, from that host's own main
// checkout — not on the primary, which has neither checkout.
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

const TOKEN = INTERNAL_TEST_TOKEN;

describe("internal routes: .worktreeinclude is copied on the agent that cuts the worktree", () => {
  const env = createInternalAgentEnv();
  let repoRoot: string;
  let cwd: string;
  let previousRoots: string | undefined;
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(() => env.setup());
  afterAll(() => env.teardown());
  beforeEach(async () => {
    ptyHarness.reset();
    childProcessHarness.reset();
    bundleSyncHarness.reset();
    const { execFileSync } = await import("node:child_process");
    repoRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "internal-wt-include-")));
    cwd = path.join(repoRoot, "repo");
    fs.mkdirSync(cwd);
    const run = (args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
    run(["init", "-b", "main"]);
    fs.writeFileSync(path.join(cwd, ".gitignore"), ".env\n");
    fs.writeFileSync(path.join(cwd, ".worktreeinclude"), ".env\n");
    run(["add", "-A"]);
    run(["commit", "-m", "initial", "--no-verify"]);
    run(["branch", "feature"]);
    fs.writeFileSync(path.join(cwd, ".env"), "SECRET=1");
    previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = repoRoot;
    app = await buildApp();
    return async () => {
      await app.close();
      process.env.PROJECTS_ROOTS = previousRoots;
      fs.rmSync(repoRoot, { recursive: true, force: true });
    };
  });

  const post = (url: string, payload: object) =>
    app.inject({
      method: "POST",
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      payload,
    });

  it("copies into a new-branch worktree only when the primary asks", async () => {
    const asked = await post("/internal/git-worktree", {
      cwd,
      baseRef: "main",
      seed: "session-1",
      copyWorktreeInclude: true,
    });
    expect(asked.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(asked.json().path, ".env"), "utf8")).toBe("SECRET=1");

    // What the primary sends for a Task Master worktree — and all an older
    // primary ever sends.
    const notAsked = await post("/internal/git-worktree", {
      cwd,
      baseRef: "main",
      seed: "mullion/task-1-x",
    });
    expect(notAsked.statusCode).toBe(200);
    expect(fs.existsSync(path.join(notAsked.json().path, ".env"))).toBe(false);
  });

  it("copies into a Dock branch preview when the primary asks", async () => {
    const res = await post("/internal/git-worktree/checkout", {
      cwd,
      branch: "feature",
      copyWorktreeInclude: true,
    });
    expect(res.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(res.json().path, ".env"), "utf8")).toBe("SECRET=1");
  });
});
