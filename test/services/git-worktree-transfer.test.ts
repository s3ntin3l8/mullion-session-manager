import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitEnv } from "../../src/services/git-env.js";
import { GIT_FETCH_TIMEOUT_MS } from "../../src/services/git-run.js";
import { WORKTREE_ADD_ATTEMPT_MS } from "../../src/services/git-worktree-timeouts.js";
import {
  bundleTooLargeError,
  exportWorktreeState,
  importWorktreeState,
  WORKTREE_EXPORT_GIT_COMMAND_COUNT,
  WORKTREE_EXPORT_TIMEOUT_MS,
  WORKTREE_GIT_COMMAND_TIMEOUT_MS,
  WORKTREE_IMPORT_GIT_COMMAND_COUNT,
  WORKTREE_IMPORT_TIMEOUT_MS,
} from "../../src/services/git-worktree-transfer.js";
import * as tunnel from "../../src/services/agent-channel-tunnel.js";
import {
  exportWorktreeStateOverChannel,
  importWorktreeStateOverChannel,
  WORKTREE_TRANSFER_TIMEOUT_MS,
} from "../../src/services/remote-host-channel-transfers.js";
import { MAX_UPLOAD_BYTES, MAX_WORKTREE_BUNDLE_BYTES } from "../../src/shared/constants.js";
import { buildApp } from "../../src/app.js";
import { relayWorktreeState, resolveBackend } from "../../src/services/session-backend.js";
import { agentAuth, clearAgentIdentity, seedAgentIdentity } from "../helpers/internal-routes.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: {
      ...gitEnv(),
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    encoding: "utf8",
  }).trim();
}

/** Recursively hash every regular file under `dir` (relative path -> sha256). */
function snapshotDirectory(dir: string): Map<string, string> {
  const result = new Map<string, string>();
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(dir, full).split(path.sep).join("/");
        const hash = createHash("sha256").update(fs.readFileSync(full)).digest("hex");
        result.set(rel, hash);
      }
    }
  };
  walk(dir);
  return result;
}

interface FixtureRepos {
  root: string;
  bare: string;
  source: string;
  target: string;
}

function createFixtureRepos(): FixtureRepos {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-wt-transfer-"));
  const bare = path.join(root, "origin.git");
  const source = path.join(root, "source");
  const target = path.join(root, "target");

  fs.mkdirSync(source);
  git(source, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(source, ".gitignore"), ".env\n*.ignored\n");
  fs.writeFileSync(path.join(source, "tracked.txt"), "initial line\n");
  fs.writeFileSync(path.join(source, "to-delete.txt"), "delete me\n");
  fs.writeFileSync(path.join(source, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
  git(source, ["add", "."]);
  git(source, ["commit", "-q", "-m", "initial commit"]);

  git(root, ["clone", "-q", "--bare", source, bare]);
  git(source, ["remote", "add", "origin", bare]);
  git(source, ["fetch", "-q", "origin"]);
  git(root, ["clone", "-q", bare, target]);

  return { root, bare, source, target };
}

function listTempImportRefs(cwd: string): string[] {
  const out = git(cwd, ["for-each-ref", "--format=%(refname)", "refs/mullion-import"]);
  return out.length > 0 ? out.split("\n") : [];
}

function listLocalBranches(cwd: string): string[] {
  const out = git(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
  return out.length > 0 ? out.split("\n").sort() : [];
}

function listWorktreePaths(cwd: string): string[] {
  return git(cwd, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

describe("git-worktree-transfer", () => {
  let repos: FixtureRepos;

  beforeEach(() => {
    repos = createFixtureRepos();
  });

  afterEach(() => {
    fs.rmSync(repos.root, { recursive: true, force: true });
  });

  it("keeps MAX_WORKTREE_BUNDLE_BYTES separate from MAX_UPLOAD_BYTES", () => {
    expect(MAX_UPLOAD_BYTES).toBe(25 * 1024 * 1024);
    expect(MAX_WORKTREE_BUNDLE_BYTES).toBe(50 * 1024 * 1024);
    const msg = bundleTooLargeError(52 * 1024 * 1024);
    expect(msg).toContain("52.0 MiB");
    expect(msg).toContain("50.0 MiB");
    expect(msg).toMatch(/push the branch/i);
    const boundaryMsg = bundleTooLargeError(MAX_WORKTREE_BUNDLE_BYTES + 1);
    expect(boundaryMsg).toContain(`${MAX_WORKTREE_BUNDLE_BYTES + 1} bytes`);
    expect(boundaryMsg).toContain(`${MAX_WORKTREE_BUNDLE_BYTES} bytes`);
  });

  it("exports and imports unpushed commit, modified/deleted/untracked/binary files, skips ignored files, and leaves source unchanged", async () => {
    const { source, target } = repos;

    // Create a feature branch with an unpushed commit.
    git(source, ["checkout", "-q", "-b", "feature/move-me"]);
    fs.writeFileSync(path.join(source, "committed.txt"), "unpushed commit content\n");
    git(source, ["add", "committed.txt"]);
    git(source, ["commit", "-q", "-m", "unpushed work"]);
    const sourceHead = git(source, ["rev-parse", "HEAD"]);

    // Add tracked edit, tracked deletion, untracked text, untracked binary, and ignored files.
    fs.writeFileSync(path.join(source, "tracked.txt"), "edited on source\n");
    fs.unlinkSync(path.join(source, "to-delete.txt"));
    fs.writeFileSync(path.join(source, "untracked.txt"), "brand new file\n");
    const newBinary = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x7f, 0x80, 0xff]);
    fs.writeFileSync(path.join(source, "new-binary.bin"), newBinary);
    fs.writeFileSync(path.join(source, ".env"), "SECRET=do-not-transfer\n");
    fs.writeFileSync(path.join(source, "scratch.ignored"), "skip me\n");

    const beforeSnapshot = snapshotDirectory(source);
    const targetBranchesBefore = listLocalBranches(target);
    const targetHeadBefore = git(target, ["rev-parse", "HEAD"]);

    const exported = await exportWorktreeState(source);
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    expect(exported.headSha).toBe(sourceHead);
    expect(exported.branch).toBe("feature/move-me");
    expect(exported.hasSnapshot).toBe(true);
    expect(exported.sizeBytes).toBe(exported.bundle.length);

    // Source checkout (including .git/index, HEAD, refs, objects, working files) is byte-for-byte unchanged.
    const afterSnapshot = snapshotDirectory(source);
    expect([...afterSnapshot.entries()]).toEqual([...beforeSnapshot.entries()]);

    // Import onto target checkout.
    const imported = await importWorktreeState({
      cwd: target,
      bundle: exported.bundle,
      headSha: exported.headSha,
      branch: exported.branch,
      hasSnapshot: exported.hasSnapshot,
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;

    // Target's existing checkout and branch were NOT modified.
    expect(git(target, ["rev-parse", "HEAD"])).toBe(targetHeadBefore);
    expect(fs.readFileSync(path.join(target, "tracked.txt"), "utf8")).toBe("initial line\n");
    expect(fs.existsSync(path.join(target, "committed.txt"))).toBe(false);
    expect(listLocalBranches(target)).toEqual([...targetBranchesBefore, imported.branch].sort());
    expect(listTempImportRefs(target)).toEqual([]);

    // New worktree is at source HEAD with snapshot restored as uncommitted changes.
    expect(imported.path.startsWith(path.join(target, ".mullion-worktrees") + path.sep)).toBe(true);
    expect(git(imported.path, ["rev-parse", "HEAD"])).toBe(sourceHead);
    expect(fs.readFileSync(path.join(imported.path, "committed.txt"), "utf8")).toBe(
      "unpushed commit content\n",
    );
    expect(fs.readFileSync(path.join(imported.path, "tracked.txt"), "utf8")).toBe(
      "edited on source\n",
    );
    expect(fs.existsSync(path.join(imported.path, "to-delete.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(imported.path, "untracked.txt"), "utf8")).toBe(
      "brand new file\n",
    );
    expect(fs.readFileSync(path.join(imported.path, "new-binary.bin"))).toEqual(newBinary);

    // Ignored files were NOT carried.
    expect(fs.existsSync(path.join(imported.path, ".env"))).toBe(false);
    expect(fs.existsSync(path.join(imported.path, "scratch.ignored"))).toBe(false);

    // Snapshot is restored as uncommitted (unstaged/untracked), not committed on top of HEAD.
    const status = git(imported.path, ["status", "--short"]);
    expect(status).toContain("M tracked.txt");
    expect(status).toContain("D to-delete.txt");
    expect(status).toContain("?? untracked.txt");
    expect(status).toContain("?? new-binary.bin");
  });

  it("handles a clean tree already at a remote-tracking commit with an empty bundle", async () => {
    const { source, target } = repos;
    const exported = await exportWorktreeState(source);
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    expect(exported.hasSnapshot).toBe(false);
    expect(exported.bundle.length).toBe(0);

    const imported = await importWorktreeState({
      cwd: target,
      bundle: exported.bundle,
      headSha: exported.headSha,
      branch: exported.branch,
      hasSnapshot: exported.hasSnapshot,
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(git(imported.path, ["rev-parse", "HEAD"])).toBe(exported.headSha);
    expect(imported.branch).not.toBe("main");
  });

  it("handles detached HEAD export and avoids colliding with an existing branch name", async () => {
    const { source, target } = repos;
    const headSha = git(source, ["rev-parse", "HEAD"]);
    git(source, ["checkout", "-q", "--detach", headSha]);
    fs.writeFileSync(path.join(source, "detached.txt"), "from detached\n");

    const exported = await exportWorktreeState(source);
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    expect(exported.branch).toBeNull();
    expect(exported.hasSnapshot).toBe(true);

    // Create a colliding branch name on target.
    git(target, ["branch", "mullion/custom-branch"]);
    const imported = await importWorktreeState({
      cwd: target,
      bundle: exported.bundle,
      headSha: exported.headSha,
      branch: exported.branch,
      hasSnapshot: exported.hasSnapshot,
      branchName: "mullion/custom-branch",
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.branch).not.toBe("mullion/custom-branch");
    expect(fs.readFileSync(path.join(imported.path, "detached.txt"), "utf8")).toBe(
      "from detached\n",
    );
  });

  it("fails clearly on missing prerequisite commits and leaves no worktree, branch, or temp ref behind", async () => {
    const { source, target } = repos;
    // Add an unpushed base commit to source that target does not have.
    fs.writeFileSync(path.join(source, "base.txt"), "missing base\n");
    git(source, ["add", "base.txt"]);
    git(source, ["commit", "-q", "-m", "unpushed base"]);
    // Simulate that commit being on a remote-tracking ref known only to source.
    git(source, ["update-ref", "refs/remotes/origin/unfetched", "HEAD"]);

    // Now add a second commit on top of that missing base.
    fs.writeFileSync(path.join(source, "top.txt"), "on top\n");
    git(source, ["add", "top.txt"]);
    git(source, ["commit", "-q", "-m", "top commit"]);

    const exported = await exportWorktreeState(source);
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;

    const branchesBefore = listLocalBranches(target);
    const worktreesBefore = listWorktreePaths(target);

    const imported = await importWorktreeState({
      cwd: target,
      bundle: exported.bundle,
      headSha: exported.headSha,
      branch: exported.branch,
      hasSnapshot: exported.hasSnapshot,
    });
    expect(imported.ok).toBe(false);
    if (imported.ok) return;
    expect(imported.reason).toBe("missing-prerequisites");
    expect(imported.error).toMatch(/prerequisite/i);

    expect(listLocalBranches(target)).toEqual(branchesBefore);
    expect(listWorktreePaths(target)).toEqual(worktreesBefore);
    expect(listTempImportRefs(target)).toEqual([]);
  });

  it("cleans up temp refs when import fails on a corrupt or mismatched bundle", async () => {
    const { source, target } = repos;
    fs.writeFileSync(path.join(source, "dirty.txt"), "change\n");
    const exported = await exportWorktreeState(source);
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;

    const branchesBefore = listLocalBranches(target);
    const worktreesBefore = listWorktreePaths(target);

    // Ask for a valid-shaped headSha that is NOT in the repo/bundle.
    const imported = await importWorktreeState({
      cwd: target,
      bundle: exported.bundle,
      headSha: "f".repeat(40),
      branch: "bad-head",
      hasSnapshot: true,
    });
    expect(imported.ok).toBe(false);
    expect(listLocalBranches(target)).toEqual(branchesBefore);
    expect(listWorktreePaths(target)).toEqual(worktreesBefore);
    expect(listTempImportRefs(target)).toEqual([]);
  });

  it("rolls back the created branch when git worktree add fails after branch creation", async () => {
    const { source, target } = repos;
    const exported = await exportWorktreeState(source);
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;

    // Place a regular file at .mullion-worktrees so `git worktree add -b`
    // creates the branch first and then fails creating the worktree directory.
    fs.writeFileSync(path.join(target, ".mullion-worktrees"), "not a directory\n");

    const branchesBefore = listLocalBranches(target);
    const worktreesBefore = listWorktreePaths(target);

    const imported = await importWorktreeState({
      cwd: target,
      bundle: exported.bundle,
      headSha: exported.headSha,
      branch: exported.branch,
      hasSnapshot: exported.hasSnapshot,
      branchName: "mullion/should-rollback",
    });
    expect(imported.ok).toBe(false);
    if (imported.ok) return;
    expect(imported.reason).toBe("import-failed");
    expect(listLocalBranches(target)).toEqual(branchesBefore);
    expect(listWorktreePaths(target)).toEqual(worktreesBefore);
    expect(listTempImportRefs(target)).toEqual([]);
  });

  it("refuses bundles without a valid git bundle header", async () => {
    const { target } = repos;
    const imported = await importWorktreeState({
      cwd: target,
      bundle: Buffer.from("not a git bundle\n"),
      headSha: "a".repeat(40),
      hasSnapshot: false,
    });
    expect(imported.ok).toBe(false);
    if (imported.ok) return;
    expect(imported.reason).toBe("invalid-bundle");
    expect(imported.error).toMatch(/header/i);
  });

  it("does not follow an in-repo .git/info/exclude symlink", async () => {
    const { source, target } = repos;
    const decoy = path.join(target, "decoy.txt");
    const decoyBefore = "do not modify\n";
    fs.writeFileSync(decoy, decoyBefore);
    const excludePath = path.join(target, ".git", "info", "exclude");
    fs.unlinkSync(excludePath);
    fs.symlinkSync(decoy, excludePath);

    const exported = await exportWorktreeState(source);
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;

    const imported = await importWorktreeState({
      cwd: target,
      bundle: exported.bundle,
      headSha: exported.headSha,
      hasSnapshot: false,
      seed: "symlink-exclude",
    });
    expect(imported.ok).toBe(true);
    expect(fs.readFileSync(decoy, "utf8")).toBe(decoyBefore);
  });

  it("refuses bundles larger than MAX_WORKTREE_BUNDLE_BYTES with size, limit, and push guidance", async () => {
    const { target } = repos;
    const oversized = Buffer.alloc(MAX_WORKTREE_BUNDLE_BYTES + 1);
    const imported = await importWorktreeState({
      cwd: target,
      bundle: oversized,
      headSha: "a".repeat(40),
      hasSnapshot: false,
    });
    expect(imported.ok).toBe(false);
    if (imported.ok) return;
    expect(imported.reason).toBe("too-large");
    expect(imported.error).toContain("50.0 MiB");
    expect(imported.error).toMatch(/push the branch/i);
  });

  it("sanitizes option-like branch names and rejects unsafe cwd / sha", async () => {
    const { source, target } = repos;
    const badCwd = await exportWorktreeState("relative/path");
    expect(badCwd.ok).toBe(false);
    if (!badCwd.ok) expect(badCwd.reason).toBe("invalid-cwd");

    const badSha = await importWorktreeState({
      cwd: target,
      bundle: Buffer.alloc(0),
      headSha: "--exec=id",
      hasSnapshot: false,
    });
    expect(badSha.ok).toBe(false);
    if (!badSha.ok) expect(badSha.reason).toBe("invalid-head-sha");

    const exported = await exportWorktreeState(source);
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    const imported = await importWorktreeState({
      cwd: target,
      bundle: exported.bundle,
      headSha: exported.headSha,
      hasSnapshot: false,
      branchName: "--force",
      seed: "--upload-pack=sh",
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.branch.startsWith("-")).toBe(false);
    expect(imported.path.startsWith(path.join(target, ".mullion-worktrees") + path.sep)).toBe(true);
  });
});

describe("internal worktree transfer routes via app.inject()", () => {
  let repos: FixtureRepos;
  let prevRole: string | undefined;
  let prevRoots: string | undefined;

  beforeAll(() => {
    prevRole = process.env.MULLION_ROLE;
    prevRoots = process.env.PROJECTS_ROOTS;
    seedAgentIdentity();
  });

  afterAll(() => {
    if (prevRole === undefined) delete process.env.MULLION_ROLE;
    else process.env.MULLION_ROLE = prevRole;
    if (prevRoots === undefined) delete process.env.PROJECTS_ROOTS;
    else process.env.PROJECTS_ROOTS = prevRoots;
    clearAgentIdentity();
  });

  beforeEach(() => {
    repos = createFixtureRepos();
    process.env.MULLION_ROLE = "agent";
    process.env.PROJECTS_ROOTS = repos.root;
  });

  afterEach(() => {
    fs.rmSync(repos.root, { recursive: true, force: true });
  });

  it("relays a worktree bundle through /internal/git-worktree/export and /import", async () => {
    const app = await buildApp();
    try {
      fs.writeFileSync(path.join(repos.source, "relay.txt"), "over http\n");
      fs.writeFileSync(path.join(repos.source, ".env"), "SECRET=1\n");

      const exportRes = await app.inject({
        method: "GET",
        url: `/internal/git-worktree/export?cwd=${encodeURIComponent(repos.source)}`,
        headers: agentAuth(app),
      });
      expect(exportRes.statusCode).toBe(200);
      expect(exportRes.headers["content-type"]).toContain("application/octet-stream");
      const headSha = String(exportRes.headers["x-mullion-bundle-head"]);
      const hasSnapshot = String(exportRes.headers["x-mullion-bundle-has-snapshot"]);
      const branch = String(exportRes.headers["x-mullion-bundle-branch"]);
      expect(hasSnapshot).toBe("1");

      const importRes = await app.inject({
        method: "POST",
        url: `/internal/git-worktree/import?cwd=${encodeURIComponent(repos.target)}&headSha=${headSha}&hasSnapshot=${hasSnapshot}&branch=${encodeURIComponent(branch)}`,
        headers: {
          ...agentAuth(app),
          "content-type": "application/octet-stream",
        },
        payload: exportRes.rawPayload,
      });
      expect(importRes.statusCode).toBe(200);
      const imported = importRes.json() as {
        ok: true;
        path: string;
        branch: string;
        headSha: string;
      };
      expect(imported.ok).toBe(true);
      expect(fs.readFileSync(path.join(imported.path, "relay.txt"), "utf8")).toBe("over http\n");
      expect(fs.existsSync(path.join(imported.path, ".env"))).toBe(false);

      // Path outside PROJECTS_ROOTS is rejected.
      const outsideRes = await app.inject({
        method: "GET",
        url: `/internal/git-worktree/export?cwd=${encodeURIComponent(os.tmpdir())}`,
        headers: agentAuth(app),
      });
      expect(outsideRes.statusCode).toBe(400);

      // Repeated query params are rejected with 400 by the route schema.
      const dupParamRes = await app.inject({
        method: "POST",
        url: `/internal/git-worktree/import?cwd=${encodeURIComponent(repos.target)}&headSha=${headSha}&hasSnapshot=0&branch=a&branch=b`,
        headers: {
          ...agentAuth(app),
          "content-type": "application/octet-stream",
        },
        payload: Buffer.alloc(0),
      });
      expect(dupParamRes.statusCode).toBe(400);

      // Local-to-local relay helper works through SessionBackend.
      const backend = resolveBackend(app, "local");
      const relayed = await relayWorktreeState(backend, repos.source, backend, repos.target, {
        seed: "relay-helper",
      });
      expect(relayed.ok).toBe(true);
    } finally {
      await app.close();
    }
  });
});

describe("worktree transfer over remote host channel", () => {
  const transport = { kind: "channel", channel: {} as never } as const;
  const validSha = "a".repeat(40);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sizes WORKTREE_TRANSFER_TIMEOUT_MS to cover worst-case export and import budgets", () => {
    expect(WORKTREE_EXPORT_TIMEOUT_MS).toBe(
      WORKTREE_EXPORT_GIT_COMMAND_COUNT * WORKTREE_GIT_COMMAND_TIMEOUT_MS,
    );
    expect(WORKTREE_IMPORT_TIMEOUT_MS).toBe(
      GIT_FETCH_TIMEOUT_MS +
        (WORKTREE_IMPORT_GIT_COMMAND_COUNT - 1) * WORKTREE_GIT_COMMAND_TIMEOUT_MS +
        WORKTREE_ADD_ATTEMPT_MS,
    );
    expect(WORKTREE_TRANSFER_TIMEOUT_MS).toBeGreaterThanOrEqual(WORKTREE_EXPORT_TIMEOUT_MS);
    expect(WORKTREE_TRANSFER_TIMEOUT_MS).toBeGreaterThanOrEqual(WORKTREE_IMPORT_TIMEOUT_MS);
  });

  it("parses export success, decoded branch, 413/422 JSON refusals, and invalid head SHA", async () => {
    const bundle = Buffer.from("# v2 git bundle\n");
    const fetchSpy = vi.spyOn(tunnel, "channelFetch").mockResolvedValueOnce({
      status: 200,
      headers: {
        "x-mullion-bundle-head": validSha,
        "x-mullion-bundle-has-snapshot": "1",
        "x-mullion-bundle-branch": encodeURIComponent("feature/x"),
      },
      body: bundle,
    });

    const okRes = await exportWorktreeStateOverChannel("mac-1", transport, "/repo");
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ timeoutMs: WORKTREE_TRANSFER_TIMEOUT_MS }),
    );
    expect(okRes).toEqual({
      ok: true,
      bundle,
      headSha: validSha,
      branch: "feature/x",
      hasSnapshot: true,
      sizeBytes: bundle.length,
    });

    const tooLarge = {
      ok: false,
      reason: "too-large",
      error: bundleTooLargeError(MAX_WORKTREE_BUNDLE_BYTES + 1),
      sizeBytes: MAX_WORKTREE_BUNDLE_BYTES + 1,
      limitBytes: MAX_WORKTREE_BUNDLE_BYTES,
    };
    fetchSpy.mockResolvedValueOnce({
      status: 413,
      headers: {},
      body: Buffer.from(JSON.stringify(tooLarge)),
    });
    expect(await exportWorktreeStateOverChannel("mac-1", transport, "/repo")).toEqual(tooLarge);

    const badHead = await (async () => {
      fetchSpy.mockResolvedValueOnce({
        status: 200,
        headers: { "x-mullion-bundle-head": "not-a-sha" },
        body: Buffer.alloc(0),
      });
      return exportWorktreeStateOverChannel("mac-1", transport, "/repo");
    })();
    expect(badHead.ok).toBe(false);
    if (!badHead.ok) expect(badHead.reason).toBe("export-failed");
  });

  it("parses import success, refuses oversized bundles before send, and handles 413/500 responses", async () => {
    const fetchSpy = vi.spyOn(tunnel, "channelFetch");

    const preSend = await importWorktreeStateOverChannel("mac-1", transport, {
      cwd: "/repo",
      bundle: Buffer.alloc(MAX_WORKTREE_BUNDLE_BYTES + 1),
      headSha: validSha,
      hasSnapshot: false,
    });
    expect(preSend.ok).toBe(false);
    if (!preSend.ok) expect(preSend.reason).toBe("too-large");
    expect(fetchSpy).not.toHaveBeenCalled();

    const successPayload = {
      ok: true,
      path: "/repo/.mullion-worktrees/main",
      branch: "mullion/main",
      headSha: validSha,
    };
    fetchSpy.mockResolvedValueOnce({
      status: 200,
      headers: {},
      body: Buffer.from(JSON.stringify(successPayload)),
    });
    expect(
      await importWorktreeStateOverChannel("mac-1", transport, {
        cwd: "/repo",
        bundle: Buffer.alloc(0),
        headSha: validSha,
        hasSnapshot: false,
        branch: "main",
      }),
    ).toEqual(successPayload);
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ timeoutMs: WORKTREE_TRANSFER_TIMEOUT_MS }),
    );

    const remoteTooLarge = {
      ok: false,
      reason: "too-large",
      error: bundleTooLargeError(MAX_WORKTREE_BUNDLE_BYTES + 1),
      sizeBytes: MAX_WORKTREE_BUNDLE_BYTES + 1,
      limitBytes: MAX_WORKTREE_BUNDLE_BYTES,
    };
    fetchSpy.mockResolvedValueOnce({
      status: 413,
      headers: {},
      body: Buffer.from(JSON.stringify(remoteTooLarge)),
    });
    expect(
      await importWorktreeStateOverChannel("mac-1", transport, {
        cwd: "/repo",
        bundle: Buffer.alloc(0),
        headSha: validSha,
        hasSnapshot: false,
      }),
    ).toEqual(remoteTooLarge);

    fetchSpy.mockResolvedValueOnce({
      status: 500,
      headers: {},
      body: Buffer.from("boom"),
    });
    await expect(
      importWorktreeStateOverChannel("mac-1", transport, {
        cwd: "/repo",
        bundle: Buffer.alloc(0),
        headSha: validSha,
        hasSnapshot: false,
      }),
    ).rejects.toThrow();
  });
});
