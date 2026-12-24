import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import {
  createInternalPtyHarness,
  createInternalChildProcessHarness,
  createBundleSyncHarness,
  createInternalAgentEnv,
  agentAuth,
} from "../helpers/internal-routes.js";
import path from "node:path";
import fs from "node:fs";

// #4338 — /internal/git-contained, against a real clone of a real origin.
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

describe("GET /internal/git-contained (#4338)", () => {
  const env = createInternalAgentEnv();
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cwd: string;

  const git = (args: string[], dir = cwd) =>
    execFileSync("git", args, { cwd: dir, stdio: "pipe", env: gitEnv() }).toString().trim();
  const commit = (file: string) => {
    fs.writeFileSync(path.join(cwd, file), `${file}\n`);
    git(["add", "-A"]);
    git(["commit", "-m", file, "--no-verify"]);
    return git(["rev-parse", "HEAD"]);
  };
  const contained = (query: string) =>
    app.inject({ url: `/internal/git-contained?${query}`, headers: agentAuth(app) });

  beforeAll(async () => {
    env.setup();
    app = await buildApp();
    const root = fs.mkdtempSync(path.join(env.projectsRoot, "contained-"));
    const origin = path.join(root, "origin.git");
    cwd = path.join(root, "wt");
    git(["init", "-q", "--bare", "-b", "main", origin], root);
    git(["clone", "-q", origin, cwd], root);
    git(["checkout", "-q", "-b", "main"]);
    commit("a.txt");
    git(["push", "-q", "origin", "main"]);
    git(["remote", "set-head", "origin", "main"]);
  });
  afterAll(async () => {
    await app.close();
    env.teardown();
  });

  it("tells a commit that is on the default branch from one that is not", async () => {
    const landed = git(["rev-parse", "HEAD"]);
    git(["checkout", "-q", "-b", "side"]);
    const unlanded = commit("b.txt");
    const query = (sha: string) => `cwd=${encodeURIComponent(cwd)}&sha=${sha}`;
    expect((await contained(query(landed))).json()).toEqual({ contained: true, branch: "main" });
    expect((await contained(query(unlanded))).json()).toEqual({
      contained: false,
      branch: "main",
    });
  });

  it("refuses anything but a full SHA inside the projects roots", async () => {
    expect((await contained(`cwd=${encodeURIComponent(cwd)}&sha=HEAD`)).statusCode).toBe(400);
    expect((await contained(`cwd=%2Fetc&sha=${"a".repeat(40)}`)).statusCode).toBeGreaterThanOrEqual(
      400,
    );
  });
});
