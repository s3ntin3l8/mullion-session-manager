// #4422 — previewing setup again must not delete work the old setup worktree
// and branch are the only holders of.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { gitEnv } from "../../src/services/git-env.js";
import { retireSetupWorktree } from "../../src/services/git-setup-worktree.js";
import type * as HostGit from "../../src/services/host-git.js";
import { createProject, git, initRepo } from "../helpers/project-setup-fixture.js";

vi.mock("../../src/services/host-git.js", async (importOriginal) => {
  const actual = await importOriginal<typeof HostGit>();
  return {
    ...actual,
    retireHostSetupWorktree: vi.fn(actual.retireHostSetupWorktree),
    resolveHostBaseRef: vi.fn(actual.resolveHostBaseRef),
  };
});

const { retireHostSetupWorktree, resolveHostBaseRef } =
  await import("../../src/services/host-git.js");
const { HostRequestError } = await import("../../src/services/remote-host-client.js");

const tmpDb = path.join(os.tmpdir(), `project-setup-keep-branch-test-${process.pid}.db`);
let tmpDir: string;
let repoDir: string;
let app: Awaited<ReturnType<typeof buildApp>>;
let projectId: number;

const worktreeDir = () => path.join(repoDir, ".mullion-worktrees", "setup-demo");

function sha(ref: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "--quiet", ref], {
      cwd: repoDir,
      env: gitEnv(),
      encoding: "utf8",
    }).trim();
  } catch {
    return null;
  }
}

function preview(payload: Record<string, unknown> = {}) {
  return app.inject({
    method: "POST",
    url: `/api/projects/${projectId}/setup/preview`,
    payload: { slug: "demo", ...payload },
  });
}

async function previewAndApply() {
  const previewRes = await preview();
  expect(previewRes.statusCode).toBe(200);
  const res = await app.inject({
    method: "POST",
    url: `/api/projects/${projectId}/setup/apply`,
    payload: { previewId: previewRes.json().previewId },
  });
  expect(res.statusCode).toBe(200);
  expect(res.json().mode).toBe("local-branch");
  return sha("refs/heads/mullion/setup-demo")!;
}

describe("project setup: previewing again keeps unsaved work (#4422)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "setup-keep-branch-"));
    repoDir = path.join(tmpDir, "repo");
    initRepo(repoDir);
    app = await buildApp();
    projectId = await createProject(app, repoDir);
  });

  afterEach(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("renames an applied, never-pushed branch and names it until the next apply", async () => {
    const applied = await previewAndApply();
    // A new base, so the second round's commit cannot get the first one's sha when
    // both are made within the same second.
    git(repoDir, ["commit", "--allow-empty", "-m", "next"]);

    const again = await preview();
    expect(again.statusCode).toBe(200);
    const kept = "mullion/setup-demo-previous-1";
    expect(again.json().keptBranch).toBe(kept);
    expect(sha(`refs/heads/${kept}`)).toBe(applied);
    expect(sha("refs/heads/mullion/setup-demo")).toBe(sha("HEAD"));

    // Still named on the next preview, and by the recovery route.
    expect((await preview()).json().keptBranch).toBe(kept);
    const active = await app.inject({ url: `/api/projects/${projectId}/setup/preview/active` });
    expect(active.json().keptBranch).toBe(kept);

    // A second round takes the next free name.
    const second = await previewAndApply();
    expect((await preview()).json().keptBranch).toBe("mullion/setup-demo-previous-2");
    expect(sha("refs/heads/mullion/setup-demo-previous-2")).toBe(second);
    expect(sha(`refs/heads/${kept}`)).toBe(applied);
  });

  it.each([
    ["rejects the request", new HostRequestError("h1", 400, "refused")],
    ["becomes unreachable", new Error("gone")],
  ])("still names the kept branch when the host %s after the rename", async (_label, err) => {
    await previewAndApply();
    vi.mocked(resolveHostBaseRef).mockRejectedValueOnce(err);
    expect((await preview()).statusCode).toBe(500);

    expect((await preview()).json().keptBranch).toBe("mullion/setup-demo-previous-1");
  });

  it("still replaces a branch that was pushed", async () => {
    const origin = path.join(tmpDir, "origin.git");
    git(tmpDir, ["init", "--bare", origin]);
    git(repoDir, ["remote", "add", "origin", origin]);
    git(repoDir, ["push", "origin", "main"]);
    await previewAndApply();
    git(repoDir, ["push", "origin", "mullion/setup-demo"]);

    const again = await preview();
    expect(again.statusCode).toBe(200);
    expect(again.json().keptBranch).toBeUndefined();
    expect(sha("refs/heads/mullion/setup-demo-previous-1")).toBeNull();
    expect(again.json().diff).not.toBe("");
  });

  it.each([
    ["an edited preview file", "AGENTS.md"],
    ["a new file", "notes.txt"],
  ])("refuses over %s and leaves the preview applicable", async (_label, file) => {
    const first = await preview();
    fs.appendFileSync(path.join(worktreeDir(), file), "written by hand\n");

    // Both a reuse of the live preview and a replacement of it.
    for (const payload of [{}, { includeSkillAndReviewer: false }]) {
      const res = await preview(payload);
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toContain(worktreeDir());
    }
    expect(fs.readFileSync(path.join(worktreeDir(), file), "utf8")).toContain("written by hand");

    const applied = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/setup/apply`,
      payload: { previewId: first.json().previewId },
    });
    expect(applied.statusCode).toBe(200);
  });

  it("refuses over edits made after an apply", async () => {
    await previewAndApply();
    fs.appendFileSync(path.join(worktreeDir(), "AGENTS.md"), "filled in by hand\n");

    const res = await preview();
    expect(res.statusCode).toBe(400);
    expect(sha("refs/heads/mullion/setup-demo-previous-1")).toBeNull();
    expect(fs.readFileSync(path.join(worktreeDir(), "AGENTS.md"), "utf8")).toContain("by hand");
  });

  it("replaces an unapplied preview without a prompt", async () => {
    expect((await preview()).statusCode).toBe(200);
    const res = await preview({ includeSkillAndReviewer: false });
    expect(res.statusCode).toBe(200);
    expect(res.json().keptBranch).toBeUndefined();
    expect(sha("refs/heads/mullion/setup-demo-previous-1")).toBeNull();
    expect(fs.existsSync(path.join(worktreeDir(), ".claude"))).toBe(false);
  });

  it("refuses over commits on a detached HEAD", async () => {
    await preview();
    git(worktreeDir(), ["checkout", "--detach"]);
    git(worktreeDir(), ["commit", "-m", "on no branch", "--no-verify"]);

    const res = await preview({ includeSkillAndReviewer: false });
    expect(res.statusCode).toBe(400);
  });

  it.each([
    [
      400,
      "update this host",
      {
        ok: false,
        reason: "unsupported",
        updateHint: "update this host",
        detail: "host h does not support setup-retire — update this host",
      },
    ],
    [500, "timed out", { ok: false, reason: "unreachable", detail: "timed out" }],
  ] as const)("answers %i and deletes nothing when the host says %s", async (status, text, out) => {
    const applied = await previewAndApply();
    vi.mocked(retireHostSetupWorktree).mockResolvedValueOnce(out);

    const res = await preview();
    expect(res.statusCode).toBe(status);
    expect(res.json().message).toContain(text);
    expect(sha("refs/heads/mullion/setup-demo")).toBe(applied);
  });

  it("refuses when the worktree cannot be checked", async () => {
    await previewAndApply();
    fs.rmSync(path.join(worktreeDir(), ".git"));

    const res = await preview();
    expect(res.statusCode).toBe(500);
    expect(fs.existsSync(path.join(worktreeDir(), "AGENTS.md"))).toBe(true);
    expect(sha("refs/heads/mullion/setup-demo")).not.toBeNull();
  });

  it("reports check-failed, not replaceable, when git fails partway", async () => {
    await previewAndApply();
    const result = await retireSetupWorktree(
      path.join(tmpDir, "no-such-repo"),
      worktreeDir(),
      "mullion/setup-demo",
      true,
    );
    expect(result.outcome).toBe("check-failed");
    expect((await retireSetupWorktree(repoDir, worktreeDir(), "--force", true)).outcome).toBe(
      "check-failed",
    );
  });
});

vi.setConfig({ testTimeout: 60_000 });
