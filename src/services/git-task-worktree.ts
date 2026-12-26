// Is a folder still the task's worktree, and putting it back when it is not
// (#4379). Runs on the host that holds the folder. Task worktrees live inside
// the project checkout, so git run in a folder that lost its `.git` answers for
// the MAIN checkout: an agent started there would work on the user's branch.
//
// Nothing here deletes: a folder with files in it is renamed aside.
import { existsSync, lstatSync, readdirSync, renameSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { comparable, insideTaskWorktrees, probeOwnWorktree } from "./git-own-worktree.js";
import { runGitResult } from "./git-run.js";
import {
  deriveWorktreePath,
  resumeTaskWorktree,
  TASK_BRANCH_NAME_RE,
  withPathLock,
} from "./git-worktree.js";
import { TASK_WORKTREE_RENAME_RETRY_DELAYS_MS } from "./git-worktree-timeouts.js";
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
  /** `inUse`: the folder could not be renamed because something holds it. */
  | { outcome: "unknown"; detail: string; inUse?: boolean };

export interface TaskWorktreeRepairRequest {
  cwd: string;
  worktreePath: string;
  branchName: string;
  fromOrigin?: boolean;
  unsigned?: boolean;
}

/** Do two spellings name the same folder on this host? */
export function sameHostPath(a: string, b: string): boolean {
  return comparable(a) === comparable(b);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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
  const probe = await probeOwnWorktree(folder);
  if (!probe.answered) {
    return probe.code !== null && DEAD_DOT_GIT.test(probe.stderr)
      ? broken
      : { state: "unknown", detail: probe.stderr || "git did not answer" };
  }
  return probe.own ? { state: "usable" } : broken;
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

/** What a rename answers while a process holds files in the folder. */
const IN_USE_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function isGoneOrEmpty(folder: string): boolean {
  try {
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    return stat === undefined || (stat.isDirectory() && readdirSync(folder).length === 0);
  } catch {
    return false;
  }
}

/** Renames `folder` aside, waiting out a process that still holds it. Returns
 * the new name, or null when the folder became missing or empty meanwhile. */
async function renameAside(folder: string, now: Date): Promise<string | null> {
  for (let attempt = 0; ; attempt++) {
    const aside = asideName(folder, now);
    try {
      renameSync(folder, aside);
      return aside;
    } catch (err) {
      const wait = TASK_WORKTREE_RENAME_RETRY_DELAYS_MS[attempt];
      if (!IN_USE_CODES.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
      if (wait === undefined) {
        if (isGoneOrEmpty(folder)) return null;
        throw err;
      }
      await sleep(wait);
      if (isGoneOrEmpty(folder)) return null;
    }
  }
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
      let aside: string | null;
      try {
        aside = await renameAside(folder, opts.now ?? new Date());
      } catch (err) {
        const detail = `could not rename it aside: ${errorText(err)}`;
        return IN_USE_CODES.has((err as NodeJS.ErrnoException).code ?? "")
          ? { outcome: "unknown", detail, inUse: true }
          : { outcome: "failed", detail };
      }
      if (aside !== null) {
        movedTo = aside;
        // A `.git` FILE names the registration the new worktree is about to
        // take again: git in the old folder would then act on the live branch.
        const link = path.join(aside, ".git");
        try {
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
