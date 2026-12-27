// What may be lost when a project-setup scratch worktree is replaced (#4422),
// read on the host that owns it. DB-less, like the other git-*.ts services.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { GIT_NO_AUTO_GC, gitEnv } from "./git-env.js";
import { probeOwnWorktree } from "./git-own-worktree.js";
import { runGit } from "./git-run.js";
import { isPlainBranchName } from "./git-refs.js";

const GIT_TIMEOUT_MS = 30_000;
/** The tree Mullion's last preview left, kept in the worktree's own git dir. */
const PREVIEW_TREE_FILE = "mullion-preview-tree";

export type RetireSetupWorktreeResult =
  /** Safe to replace; `keptBranch` names what the old branch was renamed to. */
  | { outcome: "replaceable"; keptBranch?: string }
  | { outcome: "hand-edits" }
  | { outcome: "check-failed"; detail: string };

function gitSync(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync("git", [...GIT_NO_AUTO_GC, "-C", cwd, ...args], {
    stdio: "pipe",
    env: { ...gitEnv(), ...env },
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
  }).trim();
}

/** A file in the worktree's own git dir, built from git's absolute answer so
 * that no request-supplied path is part of it (CodeQL js/path-injection). */
function gitPath(worktreePath: string, name: string): string {
  return path.join(gitSync(worktreePath, ["rev-parse", "--absolute-git-dir"]), name);
}

/** Records the worktree as Mullion's own preview left it. Stages everything
 * first, so it also covers a write that stopped partway. */
export function recordPreviewTree(worktreePath: string): void {
  gitSync(worktreePath, ["add", "-A"]);
  writeFileSync(
    gitPath(worktreePath, PREVIEW_TREE_FILE),
    gitSync(worktreePath, ["write-tree"]),
    "utf8",
  );
}

/** Whether the worktree holds changes that are neither committed nor the last
 * preview's. Compared through a scratch index, so the real one is untouched. */
function hasHandEdits(worktreePath: string): boolean {
  if (gitSync(worktreePath, ["status", "--porcelain", "--untracked-files=all"]) === "") {
    return false;
  }
  let recorded: string;
  try {
    recorded = readFileSync(gitPath(worktreePath, PREVIEW_TREE_FILE), "utf8");
  } catch {
    return true;
  }
  const scratch = mkdtempSync(path.join(os.tmpdir(), "mullion-setup-index-"));
  try {
    const env = { GIT_INDEX_FILE: path.join(scratch, "index") };
    copyFileSync(gitPath(worktreePath, "index"), env.GIT_INDEX_FILE);
    gitSync(worktreePath, ["add", "-A"], env);
    return gitSync(worktreePath, ["write-tree"], env) !== recorded;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Says whether the setup worktree at `worktreePath` may be written over or
 * removed. With `keep` (it is about to be removed along with `branch`), a
 * branch holding commits that no `origin/*` ref, other local branch or the
 * checkout's HEAD contains is renamed to a free `<branch>-previous-<n>`.
 * Never throws: anything it cannot establish is `check-failed`.
 */
export async function retireSetupWorktree(
  cwd: string,
  worktreePath: string,
  branch: string,
  keep: boolean,
): Promise<RetireSetupWorktreeResult> {
  const failed = (detail: string): RetireSetupWorktreeResult => ({
    outcome: "check-failed",
    detail: detail.trim().slice(0, 300) || "git did not answer",
  });
  if (!isPlainBranchName(branch)) return failed(`invalid branch name "${branch}"`);
  const probe = await probeOwnWorktree(worktreePath);
  if (!probe.answered || !probe.own) return failed("it is not a working git worktree");
  try {
    if (hasHandEdits(worktreePath)) return { outcome: "hand-edits" };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  if (!keep) return { outcome: "replaceable" };

  const git = (args: string[], dir = cwd) => runGit({ cwd: dir, args, timeoutMs: GIT_TIMEOUT_MS });
  /** The sha of `ref`, `null` when there is no such ref. */
  const resolve = async (ref: string, dir = cwd) => {
    const r = await git(["rev-parse", "--verify", "--quiet", ref], dir);
    if (r.code === 0) return r.stdout.trim();
    if (r.code === 1) return null;
    throw new Error(r.stderr || `git rev-parse ${ref} failed`);
  };
  const onlyHere = async (sha: string) => {
    const r = await git([
      "rev-list",
      "-n1",
      sha,
      "--not",
      "--remotes=origin",
      "HEAD",
      `--exclude=${branch}`,
      "--branches",
    ]);
    if (r.code !== 0) throw new Error(r.stderr || "git rev-list failed");
    return r.stdout.trim() !== "";
  };
  try {
    // Commits on a detached HEAD have no branch to keep them under.
    const attached = await git(["symbolic-ref", "-q", "HEAD"], worktreePath);
    if (attached.code !== 0) {
      const head = await resolve("HEAD", worktreePath);
      if (attached.code !== 1 || !head) return failed(attached.stderr);
      if (await onlyHere(head)) return { outcome: "hand-edits" };
    }
    const tip = await resolve(`refs/heads/${branch}`);
    if (!tip || !(await onlyHere(tip))) return { outcome: "replaceable" };
    let n = 1;
    while (await resolve(`refs/heads/${branch}-previous-${n}`)) n++;
    const keptBranch = `${branch}-previous-${n}`;
    const renamed = await git(["branch", "-m", branch, keptBranch]);
    if (renamed.code !== 0) return failed(renamed.stderr);
    return { outcome: "replaceable", keptBranch };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}
