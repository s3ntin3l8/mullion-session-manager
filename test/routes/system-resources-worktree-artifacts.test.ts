import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as TempStorage from "../../src/services/temp-storage.js";
import type * as CacheStorage from "../../src/services/cache-storage.js";
import type * as OpencodeStorage from "../../src/services/opencode-storage.js";
import type * as DevWorktrees from "../../src/services/dev-worktrees.js";
import type * as HostGit from "../../src/services/host-git.js";

// Every other source is mocked: a real prune here would touch the host. The
// worktree-artifact source is real, against temp git repositories.
vi.mock("../../src/services/docker-storage.js", () => ({
  inspectDockerStorage: async () => ({ available: false, error: "mocked" }),
  pruneDockerStorage: async () => ({ output: "", reclaimedBytes: 0 }),
}));
const sized = vi.hoisted(() => ({ n: 0, hook: undefined as (() => void) | undefined }));
vi.mock("../../src/services/temp-storage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof TempStorage>()),
  dirSize: async (dir: string) => {
    sized.n += 1;
    const size = await (await importOriginal<typeof TempStorage>()).dirSize(dir);
    sized.hook?.();
    return size;
  },
  inspectTempStorage: async () => ({ available: false, error: "mocked" }),
  pruneTempStorage: async () => ({ output: "", reclaimedBytes: 0 }),
}));
vi.mock("../../src/services/cache-storage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof CacheStorage>()),
  inspectCacheStorage: async () => ({ available: true, caches: [] }),
  pruneCacheStorage: async () => ({ output: "", reclaimedBytes: 0 }),
}));
vi.mock("../../src/services/opencode-storage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof OpencodeStorage>()),
  inspectOpencodeStorage: async () => ({ available: true, reclaimableBytes: 0 }),
  pruneOpencodeStorage: async () => ({ output: "", reclaimedBytes: 0 }),
}));
vi.mock("../../src/services/dev-worktrees.js", async (importOriginal) => ({
  ...(await importOriginal<typeof DevWorktrees>()),
  inspectDevWorktrees: async () => ({ available: true, candidates: [], totalBytes: 0 }),
  pruneDevWorktrees: async () => ({ output: "", reclaimedBytes: 0 }),
}));
// No GitHub lookups: a merged PR is not what these tests are about.
vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<typeof HostGit>()),
  resolveRepoRef: async () => null,
}));

import { projects, sessions, tasks } from "../../src/db/schema.js";
import type { CleanupJob, CleanupStatus } from "../../src/services/disk-cleanup-job.js";
import type { WorktreeArtifactStatus } from "../../src/shared/types.js";
import { buildTestApp } from "../helpers/app.js";
import { gitEnv } from "../../src/services/git-env.js";

type App = Awaited<ReturnType<typeof buildTestApp>>;

let tmp: string;
let repo: string;
let origin: string;
const children: ChildProcess[] = [];
// Real git and real walks: slower than the mocked sources' tests.
const WAIT = { timeout: 15_000 };

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    env: gitEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wt-artifacts-")));
  origin = path.join(tmp, "origin.git");
  repo = path.join(tmp, "repo");
  fs.mkdirSync(repo);
  git(tmp, "init", "--bare", "-b", "main", origin);
  git(repo, "init", "-b", "main");
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\nsrc-tauri/target/\ndist/\n");
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-u", "origin", "main");
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A linked worktree under `.wt/` with a build output in it, aged by default. */
function worktree(
  slug: string,
  { aged = true, dirs = ["src-tauri/target"] as string[] } = {},
): string {
  const wt = path.join(repo, ".wt", slug);
  git(repo, "worktree", "add", wt, "-b", slug);
  for (const dir of dirs) {
    fs.mkdirSync(path.join(wt, dir), { recursive: true });
    fs.writeFileSync(path.join(wt, dir, "out.bin"), Buffer.alloc(4096));
  }
  if (aged) age(wt);
  return wt;
}

/** Everything in the worktree and its git admin dir last touched 30 days ago. */
function age(wt: string) {
  const adminDir = path.resolve(wt, git(wt, "rev-parse", "--git-dir"));
  for (const target of [wt, adminDir]) {
    execFileSync("find", [target, "-exec", "touch", "-h", "-d", "30 days ago", "{}", "+"]);
  }
}

async function appWithProject(optIns: string[]): Promise<{ app: App; projectId: number }> {
  const app = await buildTestApp();
  const projectId = Number(
    app.db.insert(projects).values({ name: "repo", cwd: repo }).run().lastInsertRowid,
  );
  await app.inject({ method: "PATCH", url: "/api/settings", payload: { diskCleanup: { optIns } } });
  return { app, projectId };
}

async function runCleanup(app: App, optIns: string[]) {
  const res = await app.inject({
    method: "POST",
    url: "/api/storage/cleanup",
    payload: { mode: "aggressive", optIns },
  });
  expect(res.statusCode).toBe(202);
  let job!: CleanupJob;
  await vi.waitFor(async () => {
    const current = (
      await app.inject({ method: "GET", url: "/api/storage/cleanup" })
    ).json<CleanupStatus>();
    expect(current.state).toBe("done");
    job = current as CleanupJob;
  }, WAIT);
  return job;
}

/** The probe answers `measuring` when a walk outlasts its wait: poll until it is ready. */
async function readArtifacts(app: App) {
  let body!: WorktreeArtifactStatus;
  await vi.waitFor(async () => {
    const res = await app.inject({ method: "GET", url: "/api/storage/worktree-artifacts" });
    const json = res.json<WorktreeArtifactStatus & { state: string }>();
    expect(json.state).toBe("ready");
    body = json;
  }, WAIT);
  return body;
}

const exists = (...parts: string[]) => fs.existsSync(path.join(...parts));
const TAURI = ["worktree-src-tauri-target"];

describe("worktree build output cleanup", () => {
  it("reports an idle worktree's reclaimable bytes by directory type, and a total", async () => {
    const wt = worktree("idle", { dirs: ["src-tauri/target", "node_modules"] });
    const { app } = await appWithProject([]);
    const body = await readArtifacts(app);
    expect(body.idleDays).toBe(7);
    expect(body.worktrees).toHaveLength(1);
    expect(body.worktrees[0]).toMatchObject({ path: wt, reason: "idle", branch: "idle" });
    expect(body.worktrees[0]!.dirs.map((d) => d.id).sort()).toEqual([
      "node-modules",
      "src-tauri-target",
    ]);
    expect(body.byType.every((d) => d.bytes > 0)).toBe(true);
    expect(body.totalBytes).toBe(body.byType.reduce((sum, d) => sum + d.bytes, 0));
  });

  it("removes an idle ignored src-tauri/target and leaves the checkout and tracked files", async () => {
    const wt = worktree("idle");
    const { app } = await appWithProject(TAURI);
    const job = await runCleanup(app, TAURI);
    const step = job.steps.find((s) => s.source === "worktree-artifacts");
    expect(step).toMatchObject({ state: "done" });
    expect(step!.reclaimedBytes).toBeGreaterThan(0);
    expect(exists(wt, "src-tauri", "target")).toBe(false);
    expect(exists(wt, "README.md")).toBe(true);
    expect(exists(wt, ".gitignore")).toBe(true);
    expect(exists(wt, ".git")).toBe(true);
    expect(git(wt, "status", "--porcelain")).toBe("");
  });

  it("prunes a worktree whose branch is gone upstream regardless of idle age", async () => {
    const wt = worktree("done-branch", { aged: false });
    git(wt, "push", "-u", "origin", "done-branch");
    git(repo, "push", "origin", "--delete", "done-branch");
    git(repo, "fetch", "--prune", "origin");
    // Files older than the 10 minute grace window, but the branch isn't idle.
    execFileSync("find", [wt, "-type", "f", "-exec", "touch", "-d", "1 hour ago", "{}", "+"]);
    const { app } = await appWithProject(TAURI);
    const body = await readArtifacts(app);
    expect(body.worktrees[0]).toMatchObject({ reason: "merged" });
    await runCleanup(app, TAURI);
    expect(exists(wt, "src-tauri", "target")).toBe(false);
  });

  it("keeps a worktree that is neither idle nor merged", async () => {
    const wt = worktree("busy", { aged: false });
    execFileSync("find", [wt, "-type", "f", "-exec", "touch", "-d", "1 hour ago", "{}", "+"]);
    const { app } = await appWithProject(TAURI);
    await runCleanup(app, TAURI);
    expect(exists(wt, "src-tauri", "target")).toBe(true);
  });

  it("keeps even a merged worktree with a file modified in the last 10 minutes", async () => {
    const wt = worktree("fresh", { aged: false });
    git(wt, "push", "-u", "origin", "fresh");
    git(repo, "push", "origin", "--delete", "fresh");
    git(repo, "fetch", "--prune", "origin");
    const { app } = await appWithProject(TAURI);
    await runCleanup(app, TAURI);
    expect(exists(wt, "src-tauri", "target")).toBe(true);
  });

  it("skips a worktree with a live session in it", async () => {
    const wt = worktree("session");
    const { app, projectId } = await appWithProject(TAURI);
    app.db
      .insert(sessions)
      .values({ projectId, command: "bash", cwd: path.join(wt, "src-tauri") })
      .run();
    await runCleanup(app, TAURI);
    expect(exists(wt, "src-tauri", "target")).toBe(true);
    const body = await readArtifacts(app);
    expect(body.worktrees).toEqual([]);
  });

  it("keeps a worktree whose session starts after the scan, just before the removal", async () => {
    const wt = worktree("late");
    const { pruneWorktreeArtifacts } = await import("../../src/services/worktree-artifacts.js");
    // Free while the scan decides, taken by the time the directory is about to go.
    sized.n = 0;
    const result = await pruneWorktreeArtifacts(["src-tauri-target"], {
      projects: [{ id: 1, name: "repo", cwd: repo }],
      inUse: () => sized.n > 0,
    });
    expect(sized.n).toBeGreaterThan(0);
    expect(result.reclaimedBytes).toBe(0);
    expect(exists(wt, "src-tauri", "target")).toBe(true);
  });

  it("keeps a worktree where a file is written after the scan, just before the removal", async () => {
    const wt = worktree("touched");
    const { pruneWorktreeArtifacts } = await import("../../src/services/worktree-artifacts.js");
    // The build writes into the output while the size walk runs.
    const stamp = path.join(wt, "src-tauri", "target", "late.bin");
    sized.hook = () => fs.writeFileSync(stamp, "x");
    const result = await pruneWorktreeArtifacts(["src-tauri-target"], {
      projects: [{ id: 1, name: "repo", cwd: repo }],
      // The grace walk must trip before the cheap in-use ask, so that no slow walk
      // sits between the ask and the removal.
      inUse: () => {
        if (fs.existsSync(stamp)) throw new Error("in-use ask came after the grace walk");
        return false;
      },
    });
    sized.hook = undefined;
    expect(result.error).toBeUndefined();
    expect(fs.existsSync(stamp)).toBe(true);
    expect(result.reclaimedBytes).toBe(0);
    expect(exists(wt, "src-tauri", "target")).toBe(true);
  });

  it("skips a worktree an unfinished task owns, but not a done one's", async () => {
    const owned = worktree("owned");
    const finished = worktree("finished");
    const { app, projectId } = await appWithProject(TAURI);
    app.db
      .insert(tasks)
      .values([
        { projectId, title: "open", status: "ready", worktreePath: owned },
        { projectId, title: "closed", status: "done", worktreePath: finished },
      ])
      .run();
    await runCleanup(app, TAURI);
    expect(exists(owned, "src-tauri", "target")).toBe(true);
    expect(exists(finished, "src-tauri", "target")).toBe(false);
  });

  it("skips a worktree a process has its cwd in", async () => {
    const wt = worktree("process");
    const child = spawn("sleep", ["60"], { cwd: wt, stdio: "ignore" });
    children.push(child);
    await vi.waitFor(() => expect(child.pid).toBeDefined());
    const { app } = await appWithProject(TAURI);
    await runCleanup(app, TAURI);
    expect(exists(wt, "src-tauri", "target")).toBe(true);
  });

  it("never touches a directory git does not ignore", async () => {
    // `target/` is not in .gitignore here, `src-tauri/target/` is.
    const wt = worktree("tracked-ish", { dirs: ["target", "src-tauri/target"] });
    const { app } = await appWithProject(["worktree-target", ...TAURI]);
    await runCleanup(app, ["worktree-target", ...TAURI]);
    expect(exists(wt, "target", "out.bin")).toBe(true);
    expect(exists(wt, "src-tauri", "target")).toBe(false);
  });

  it("never touches an ignored directory that holds a tracked file", async () => {
    const wt = worktree("forced", { dirs: ["dist"] });
    git(wt, "add", "-f", "dist/out.bin");
    git(wt, "commit", "-m", "force-add build output");
    age(wt);
    const { app } = await appWithProject(["worktree-dist"]);
    await runCleanup(app, ["worktree-dist"]);
    expect(exists(wt, "dist", "out.bin")).toBe(true);
  });

  it("never follows a symlink out of the worktree", async () => {
    const wt = worktree("linked", { dirs: [] });
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep.txt"), "mine");
    fs.symlinkSync(outside, path.join(wt, "node_modules"));
    // A real `src-tauri` is a symlink too: the parent of the build directory.
    fs.symlinkSync(outside, path.join(wt, "src-tauri"));
    fs.mkdirSync(path.join(outside, "target"));
    fs.writeFileSync(path.join(outside, "target", "keep.txt"), "mine");
    age(wt);
    const optIns = ["worktree-node-modules", ...TAURI];
    const { app } = await appWithProject(optIns);
    await runCleanup(app, optIns);
    expect(exists(outside, "keep.txt")).toBe(true);
    expect(exists(outside, "target", "keep.txt")).toBe(true);
    expect(fs.lstatSync(path.join(wt, "node_modules")).isSymbolicLink()).toBe(true);
  });

  it("only empties the directory types that are opted in", async () => {
    const wt = worktree("types", { dirs: ["src-tauri/target", "node_modules"] });
    const { app } = await appWithProject(["worktree-node-modules"]);
    await runCleanup(app, ["worktree-node-modules"]);
    expect(exists(wt, "node_modules")).toBe(false);
    expect(exists(wt, "src-tauri", "target")).toBe(true);
  });

  it("needs the request and the saved settings to agree, and aggressive mode", async () => {
    const wt = worktree("agree");
    const { app } = await appWithProject(TAURI);
    const ran = (job: CleanupJob) => job.steps.map((s) => s.source).includes("worktree-artifacts");
    // Saved but not requested, or requested with nothing at all.
    // Another type's request does not enable this one; nor does no list at all.
    expect(ran(await runCleanup(app, ["worktree-node-modules"]))).toBe(false);
    expect(ran(await runCleanup(app, undefined as unknown as string[]))).toBe(false);
    // Requested but not saved.
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { diskCleanup: { optIns: [] } },
    });
    expect(ran(await runCleanup(app, TAURI))).toBe(false);
    expect(exists(wt, "src-tauri", "target")).toBe(true);
  });

  it("never runs in safe mode", async () => {
    const wt = worktree("safe");
    const { app } = await appWithProject(TAURI);
    const res = await app.inject({
      method: "POST",
      url: "/api/storage/cleanup",
      payload: { mode: "safe", optIns: TAURI },
    });
    expect(res.statusCode).toBe(202);
    await vi.waitFor(async () => {
      const current = (
        await app.inject({ method: "GET", url: "/api/storage/cleanup" })
      ).json<CleanupStatus>();
      expect(current.state).toBe("done");
      expect((current as CleanupJob).steps.map((s) => s.source)).not.toContain(
        "worktree-artifacts",
      );
    }, WAIT);
    expect(exists(wt, "src-tauri", "target")).toBe(true);
  });

  it("ignores a worktree outside the project's .wt and .mullion-worktrees", async () => {
    const elsewhere = path.join(tmp, "elsewhere");
    git(repo, "worktree", "add", elsewhere, "-b", "elsewhere");
    fs.mkdirSync(path.join(elsewhere, "src-tauri", "target"), { recursive: true });
    age(elsewhere);
    const { app } = await appWithProject(TAURI);
    await runCleanup(app, TAURI);
    expect(exists(elsewhere, "src-tauri", "target")).toBe(true);
  });
});

describe("diskCleanup.worktreeArtifactIdleDays", () => {
  it("defaults to 7 and keeps a sane value", async () => {
    const app = await buildTestApp();
    const read = async () =>
      (await app.inject({ method: "GET", url: "/api/settings" })).json<{
        diskCleanup: { worktreeArtifactIdleDays: number };
      }>().diskCleanup.worktreeArtifactIdleDays;
    expect(await read()).toBe(7);
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { diskCleanup: { worktreeArtifactIdleDays: 14 } },
    });
    expect(await read()).toBe(14);
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { diskCleanup: { worktreeArtifactIdleDays: -3 } },
    });
    expect(await read()).toBe(7);
  });
});
