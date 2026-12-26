// Is a folder still the task's worktree, and putting it back when it is not
// (#4379). Runs on the host that holds the folder. Task worktrees live inside
// the project checkout, so git run in a folder that lost its `.git` answers for
// the MAIN checkout: an agent started there would work on the user's branch.
//
// Nothing here deletes: a folder with files in it is renamed aside.
import { existsSync, lstatSync, readdirSync, realpathSync, renameSync } from "node:fs";
import path from "node:path";
import { runGitResult } from "./git-run.js";
import {
  deriveWorktreePath,
  resumeTaskWorktree,
  TASK_BRANCH_NAME_RE,
  withPathLock,
} from "./git-worktree.js";
import { isSafeAbsolutePath } from "./safe-path.js";

const GIT_TIMEOUT_MS = 10_000;
/** Names given in a result, so a message can say what was left behind. */
const SAMPLE_ENTRIES = 3;

export type TaskWorktreeState =
  | { state: "usable" }
  /** The project folder is in no git repository: there is no checkout to fall
   * into and nothing to cut a worktree from. */
  | { state: "no-repository" }
  | {
      state: "broken";
      /** `files`: something is in the way and has to be moved aside. */
      content: "missing" | "empty" | "files" | "main-checkout";
      /** A few names found in a `files` folder. */
      entries?: string[];
    }
  | { state: "unknown"; detail: string };

export type TaskWorktreeRepair =
  | { outcome: "ready"; path: string; branch: string; movedTo?: string }
  | { outcome: "failed"; detail: string; movedTo?: string }
  | { outcome: "unknown"; detail: string };

export interface TaskWorktreeRepairRequest {
  cwd: string;
  worktreePath: string;
  branchName: string;
  fromOrigin?: boolean;
  unsigned?: boolean;
}

/** A path as this host compares it: symlinks resolved, separators and (on
 * Windows) case normalised. */
function comparable(p: string): string {
  let real: string;
  try {
    real = realpathSync.native(p);
  } catch {
    real = path.resolve(p);
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function inRepository(cwd: string): Promise<boolean> {
  if (!existsSync(cwd)) return false;
  const res = await runGitResult({
    cwd,
    args: ["rev-parse", "--git-dir"],
    timeoutMs: GIT_TIMEOUT_MS,
  });
  // Only git saying so counts: a timeout must not wave a broken folder through.
  return !(res.code !== null && res.code !== 0 && /not a git repository/i.test(res.stderr));
}

export async function checkTaskWorktree(
  worktreePath: string,
  projectCwd?: string,
): Promise<TaskWorktreeState> {
  const found = await inspectFolder(worktreePath, projectCwd);
  if (found.state !== "broken" || projectCwd === undefined) return found;
  return (await inRepository(projectCwd)) ? found : { state: "no-repository" };
}

async function inspectFolder(
  worktreePath: string,
  projectCwd?: string,
): Promise<TaskWorktreeState> {
  if (!isSafeAbsolutePath(worktreePath)) {
    return { state: "unknown", detail: "not an absolute path" };
  }
  let entries: string[];
  try {
    if (projectCwd !== undefined && comparable(worktreePath) === comparable(projectCwd)) {
      return { state: "broken", content: "main-checkout" };
    }
    const stat = lstatSync(worktreePath, { throwIfNoEntry: false });
    if (stat === undefined) return { state: "broken", content: "missing" };
    // A symlink to a directory is followed; anything else is in the way.
    if (!stat.isDirectory() && !(stat.isSymbolicLink() && existsSync(worktreePath))) {
      return { state: "broken", content: "files", entries: [] };
    }
    entries = readdirSync(worktreePath);
  } catch (err) {
    return { state: "unknown", detail: errorText(err) };
  }
  if (entries.length === 0) return { state: "broken", content: "empty" };
  const broken: TaskWorktreeState = {
    state: "broken",
    content: "files",
    entries: entries.filter((name) => name !== ".git").slice(0, SAMPLE_ENTRIES),
  };
  // Without its own `.git`, git would answer for a repository above it.
  if (!entries.includes(".git")) return broken;
  const res = await runGitResult({
    cwd: worktreePath,
    args: ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"],
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (res.code !== 0) {
    return res.code !== null && /not a git repository|invalid gitfile/i.test(res.stderr)
      ? broken
      : { state: "unknown", detail: res.stderr.trim() || "git did not answer" };
  }
  const [top, gitDir, commonDir] = res.stdout.split("\n").map((line) => line.trim());
  if (!top || !gitDir || !commonDir) return { state: "unknown", detail: "unexpected git output" };
  const of = (p: string) => comparable(path.resolve(worktreePath, p));
  // A linked worktree keeps its git directory apart from the common one.
  return of(top) === of(".") && of(gitDir) !== of(commonDir) ? { state: "usable" } : broken;
}

/** A free sibling name outside the `mullion-task-` prefix, which the orphan
 * sweeps treat as theirs to remove. */
function asideName(worktreePath: string, now: Date): string {
  const stamp = now.toISOString().replace(/\D/g, "").slice(0, 14);
  const base = path.join(
    path.dirname(worktreePath),
    `broken-${stamp}-${path.basename(worktreePath)}`,
  );
  let candidate = base;
  for (let n = 2; existsSync(candidate); n++) candidate = `${base}-${n}`;
  return candidate;
}

/**
 * Makes the task's worktree usable again: a missing or empty folder is cut from
 * the task's branch, a folder with files is renamed aside first. The local
 * branch is left as it is. One repair per path at a time; the state is read
 * again inside the lock, so a second caller finds the first one's worktree.
 */
export async function repairTaskWorktree(
  cwd: string,
  worktreePath: string,
  branchName: string,
  opts: { fromOrigin?: boolean; unsigned?: boolean; now?: Date } = {},
): Promise<TaskWorktreeRepair> {
  return withPathLock(worktreePath, async () => {
    const found = await checkTaskWorktree(worktreePath, cwd);
    if (found.state === "unknown") return { outcome: "unknown", detail: found.detail };
    if (found.state === "no-repository") {
      return { outcome: "failed", detail: "the project folder is not a git repository" };
    }
    if (found.state === "usable") {
      return { outcome: "ready", path: worktreePath, branch: branchName };
    }
    if (
      found.content === "main-checkout" ||
      !isSafeAbsolutePath(cwd) ||
      !TASK_BRANCH_NAME_RE.test(branchName) ||
      comparable(worktreePath) !== comparable(deriveWorktreePath(cwd, branchName))
    ) {
      return { outcome: "failed", detail: "it is not the folder of this task's worktree" };
    }
    let movedTo: string | undefined;
    if (found.content === "files") {
      const aside = asideName(worktreePath, opts.now ?? new Date());
      try {
        renameSync(worktreePath, aside);
        movedTo = aside;
        // A `.git` FILE names the registration the new worktree is about to
        // take again: git in the old folder would then act on the live branch.
        const link = path.join(aside, ".git");
        if (lstatSync(link, { throwIfNoEntry: false })?.isFile()) {
          renameSync(link, `${link}.broken`);
        }
      } catch (err) {
        return {
          outcome: "failed",
          detail: `could not rename it aside: ${errorText(err)}`,
          movedTo,
        };
      }
    }
    let detail = "";
    const worktree = await resumeTaskWorktree(cwd, branchName, {
      fromOrigin: opts.fromOrigin,
      unsigned: opts.unsigned,
      onError: (text) => (detail = text),
    });
    if (!worktree) {
      return {
        outcome: "failed",
        detail: detail || `git could not check ${branchName} out`,
        movedTo,
      };
    }
    return { outcome: "ready", path: worktree.path, branch: worktree.branch, movedTo };
  });
}
