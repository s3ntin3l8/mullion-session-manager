// A task worktree whose HEAD left the task's branch (#4523): a commit made there
// is not on the branch Mullion pushes. Runs on the host that holds the worktree.
//
// The only refs written are the task's branch (moved forward, never sideways or
// back) and the task worktree's own HEAD. Index and files are not touched.
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { GIT_STRICT_HISTORY, GIT_STRICT_HISTORY_ENV } from "./git-env.js";
import { runGitResult } from "./git-run.js";
import { listWorktrees } from "./git-refs.js";
import { sanitizeRefComponent, TASK_BRANCH_NAME_RE } from "./git-worktree.js";
import { isSafeAbsolutePath } from "./safe-path.js";

const GIT_TIMEOUT_MS = 10_000;

export type ReattachRefusal =
  "other-branch" | "diverged" | "behind" | "checked-out" | "operation-in-progress";

export type ReattachResult =
  | { outcome: "on-branch" }
  | { outcome: "reattached"; previousSha: string; newSha: string }
  | {
      outcome: "refused";
      reason: ReattachRefusal;
      /** The commit HEAD is on. */
      head: string;
      /** The branch HEAD is on, or null for a detached HEAD. */
      on: string | null;
    }
  | { outcome: "unknown"; detail: string };

/** Files in a worktree's own git directory that mean an operation is unfinished.
 * A rebase stopped at `edit`/`break` leaves a clean tree with only these. */
const OPERATION_MARKERS = [
  "rebase-merge",
  "rebase-apply",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "sequencer",
];

function git(cwd: string, args: string[]) {
  return runGitResult({
    cwd,
    args,
    globalArgs: GIT_STRICT_HISTORY,
    extraEnv: GIT_STRICT_HISTORY_ENV,
    timeoutMs: GIT_TIMEOUT_MS,
  });
}

function unknown(detail: string): ReattachResult {
  return { outcome: "unknown", detail };
}

/** The worktree's git directory, but only when `worktreePath` is the top of
 * this task's own linked worktree — never the project's main checkout, and
 * never a folder that git would resolve to a repository above it. */
async function taskWorktreeGitDir(worktreePath: string, branch: string): Promise<string | null> {
  if (path.basename(worktreePath) !== sanitizeRefComponent(branch)) return null;
  const res = await git(worktreePath, [
    "rev-parse",
    "--show-toplevel",
    "--git-dir",
    "--git-common-dir",
  ]);
  if (res.code !== 0) return null;
  const [top, gitDir, commonDir] = res.stdout.split("\n").map((line) => line.trim());
  if (!top || !gitDir || !commonDir) return null;
  const real = (p: string) => realpathSync.native(path.resolve(worktreePath, p));
  if (real(top) !== real(".")) return null;
  return real(gitDir) === real(commonDir) ? null : real(gitDir);
}

async function commitSha(cwd: string, ref: string): Promise<string | null> {
  const res = await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return res.code === 0 ? res.stdout.trim() : null;
}

/** null when git could not answer. */
async function isAncestor(cwd: string, a: string, b: string): Promise<boolean | null> {
  const res = await git(cwd, ["merge-base", "--is-ancestor", a, b]);
  return res.code === 0 ? true : res.code === 1 ? false : null;
}

export async function reattachTaskBranch(
  worktreePath: string,
  branch: string,
  /** Test seam: runs between the checks and the ref update. */
  hooks: { beforeUpdate?: () => Promise<void> } = {},
): Promise<ReattachResult> {
  try {
    if (!isSafeAbsolutePath(worktreePath) || !TASK_BRANCH_NAME_RE.test(branch)) {
      return unknown("not a task worktree path and branch");
    }
    if (!existsSync(worktreePath)) return unknown("the worktree does not exist");
    const gitDir = await taskWorktreeGitDir(worktreePath, branch);
    if (gitDir === null) return unknown("not the task's own worktree");

    const ref = `refs/heads/${branch}`;
    const symbolic = await git(worktreePath, ["symbolic-ref", "--quiet", "HEAD"]);
    if (symbolic.code !== 0 && symbolic.code !== 1) return unknown("could not read HEAD");
    const headRef = symbolic.code === 0 ? symbolic.stdout.trim() : null;
    if (headRef === ref) return { outcome: "on-branch" };

    const head = await commitSha(worktreePath, "HEAD");
    if (head === null) return unknown("could not read HEAD");
    const refused = (reason: ReattachRefusal): ReattachResult => ({
      outcome: "refused",
      reason,
      head,
      on: headRef?.replace(/^refs\/heads\//, "") ?? null,
    });

    if (OPERATION_MARKERS.some((marker) => existsSync(path.join(gitDir, marker)))) {
      return refused("operation-in-progress");
    }
    if (headRef !== null) return refused("other-branch");

    const tip = await commitSha(worktreePath, ref);
    if (tip === null) return unknown(`could not read ${branch}`);
    const worktrees = await listWorktrees(worktreePath);
    if (worktrees === null) return unknown("could not list the worktrees");
    if (worktrees.some((w) => w.branch === branch)) return refused("checked-out");

    const forward = await isAncestor(worktreePath, tip, head);
    if (forward === null) return unknown("could not compare HEAD with the branch");
    if (!forward) {
      const behind = await isAncestor(worktreePath, head, tip);
      if (behind === null) return unknown("could not compare HEAD with the branch");
      return refused(behind ? "behind" : "diverged");
    }

    await hooks.beforeUpdate?.();
    // The old value makes this fail if the branch moved since it was read.
    const update = await git(worktreePath, [
      "update-ref",
      "-m",
      "mullion: move the task branch to the detached HEAD",
      ref,
      head,
      tip,
    ]);
    if (update.code !== 0) {
      const now = await commitSha(worktreePath, ref);
      return now !== null && now !== tip
        ? refused("diverged")
        : unknown("could not move the branch");
    }
    const attach = await git(worktreePath, ["symbolic-ref", "HEAD", ref]);
    if (attach.code !== 0) return unknown("moved the branch but could not point HEAD at it");
    return { outcome: "reattached", previousSha: tip, newSha: head };
  } catch (err) {
    return unknown(err instanceof Error ? err.message : String(err));
  }
}
