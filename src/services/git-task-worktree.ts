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
/** git's answers for a `.git` that leads nowhere. 2.56 words a `.git` file
 * whose registration is gone differently from older releases. */
const DEAD_DOT_GIT =
  /not a git repository|invalid gitfile|gitfile does not point to a valid repository/i;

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

/** Symlinks resolved as far as the path exists. */
function realPath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    const resolved = path.resolve(p);
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(realPath(parent), path.basename(resolved));
  }
}

/** A path as this host compares it: symlinks resolved, separators and (on
 * Windows) case normalised. */
function comparable(p: string): string {
  const real = realPath(p);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/** Do two spellings name the same folder on this host? */
export function sameHostPath(a: string, b: string): boolean {
  return comparable(a) === comparable(b);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The folder, with its parent's symlinks resolved, when it is inside the
 * project's `.mullion-worktrees/`, else null. Task worktrees are nowhere else,
 * and nothing outside it is read or renamed. */
function insideTaskWorktrees(projectCwd: string, worktreePath: string): string | null {
  const root = realPath(path.join(projectCwd, ".mullion-worktrees"));
  const folder = path.resolve(worktreePath);
  // The last part is not followed: a link in there is an entry of that folder.
  const entry = path.join(realPath(path.dirname(folder)), path.basename(folder));
  // `relative` compares as the host does (Windows ignores case). The prefix test
  // is written on the very value returned: CodeQL's js/path-injection query
  // takes that shape as a sanitizer for the fs calls that use it.
  const contained = path.resolve(root, path.relative(root, entry));
  return contained.startsWith(root + path.sep) ? contained : null;
}

async function inRepository(cwd: string): Promise<boolean> {
  // `git -C ""` answers for this process's own directory.
  if (cwd === "") return false;
  const res = await runGitResult({
    cwd,
    args: ["rev-parse", "--git-dir"],
    timeoutMs: GIT_TIMEOUT_MS,
  });
  // Only git saying so counts: a timeout must not wave a broken folder through.
  const no = /not a git repository|cannot change to [^\n]*no such file or directory/i;
  return !(res.code !== null && res.code !== 0 && no.test(res.stderr));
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
  if (projectCwd !== undefined && comparable(worktreePath) === comparable(projectCwd)) {
    return { state: "broken", content: "main-checkout" };
  }
  // A host with no recorded path for the project: the folder's place says it.
  const project = projectCwd ?? path.dirname(path.dirname(worktreePath));
  const folder = insideTaskWorktrees(project, worktreePath);
  // Not looked into: the repair refuses it, so nothing starts there.
  if (folder === null) return { state: "broken", content: "files", entries: [] };
  let entries: string[];
  try {
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    if (stat === undefined) return { state: "broken", content: "missing" };
    // A symlink to a directory is followed; anything else is in the way.
    if (!stat.isDirectory() && !(stat.isSymbolicLink() && existsSync(folder))) {
      return { state: "broken", content: "files", entries: [] };
    }
    entries = readdirSync(folder);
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
    cwd: folder,
    args: ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"],
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (res.code !== 0) {
    return res.code !== null && DEAD_DOT_GIT.test(res.stderr)
      ? broken
      : { state: "unknown", detail: res.stderr.trim() || "git did not answer" };
  }
  const [top, gitDir, commonDir] = res.stdout.split("\n").map((line) => line.trim());
  if (!top || !gitDir || !commonDir) return { state: "unknown", detail: "unexpected git output" };
  const of = (p: string) => comparable(path.resolve(folder, p));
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
    const folder = insideTaskWorktrees(cwd, worktreePath);
    if (
      folder === null ||
      found.content === "main-checkout" ||
      !isSafeAbsolutePath(cwd) ||
      !TASK_BRANCH_NAME_RE.test(branchName) ||
      comparable(folder) !== comparable(deriveWorktreePath(cwd, branchName))
    ) {
      return { outcome: "failed", detail: "it is not the folder of this task's worktree" };
    }
    let movedTo: string | undefined;
    if (found.content === "files") {
      const aside = asideName(folder, opts.now ?? new Date());
      try {
        renameSync(folder, aside);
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
