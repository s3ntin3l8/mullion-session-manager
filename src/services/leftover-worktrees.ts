// Lists and removes folders left in a project's `.mullion-worktrees/` (#4682).
// Runs on the host that holds the folders; whether something still owns one is
// the primary's question (leftover-worktree-inventory.ts).
import type { Dirent, Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type {
  LeftoverFolder,
  LeftoverRefusal,
  LeftoverRemoveResult,
} from "../shared/leftover-worktrees.js";
import { insideTaskWorktrees, probeOwnWorktree } from "./git-own-worktree.js";
import { runGitResult } from "./git-run.js";
import { getGitStatus } from "./git-status.js";
import { containsMount } from "./mount-boundaries.js";
import { removeLeftoverFolder } from "./git-worktree-leftover.js";
import { removeWorktree } from "./git-worktree.js";
import { isSafeAbsolutePath } from "./safe-path.js";

const GIT_TIMEOUT_MS = 10_000;
const IN_USE_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

interface Inspected extends LeftoverFolder {
  /** A linked worktree of its own, so git removes it. */
  registered: boolean;
  conflicts?: boolean;
  /** A detached HEAD no ref contains: removing the worktree loses its commits. */
  unreferenced?: boolean;
}

/** One folder name, never a path: both separators, on any host. */
function isFolderName(name: string): boolean {
  return name !== "" && name !== "." && !name.includes("..") && !/[/\\\0]|^[a-z]:/i.test(name);
}

/** `<cwd>/.mullion-worktrees`. Like the listing's own check on each entry, the
 * prefix test on the value used is what CodeQL's js/path-injection query takes
 * as a sanitizer (as in insideTaskWorktrees). */
function taskWorktreesRoot(cwd: string): string | null {
  const base = path.resolve(cwd);
  const root = path.resolve(base, ".mullion-worktrees");
  return root.startsWith(base) ? root : null;
}

async function inspect(folder: string, name: string): Promise<Inspected> {
  const broken = name.startsWith("broken-");
  const found = (
    kind: LeftoverFolder["kind"],
    modifiedAt: number | null,
    extra: Partial<Inspected> = {},
  ): Inspected => ({
    name,
    path: folder,
    modifiedAt,
    // The name wins: it was set aside because something was wrong with it.
    kind: broken ? "broken" : kind,
    registered: false,
    ...extra,
  });
  let modifiedAt: number | null = null;
  try {
    const stat = await lstat(folder);
    modifiedAt = Math.round(stat.mtimeMs);
    // A link or junction is not looked into.
    if (stat.isSymbolicLink()) return found("no-git", modifiedAt);
    if (!(await readdir(folder)).includes(".git")) return found("no-git", modifiedAt);
    const probe = await probeOwnWorktree(folder);
    if (!probe.answered || !probe.own) return found("unreadable", modifiedAt);
    const status = await getGitStatus(folder, { forceFresh: true });
    if (!status) return found("unreadable", modifiedAt, { registered: true });
    let unreferenced = false;
    if (status.detached) {
      const refs = await runGitResult({
        cwd: folder,
        args: ["for-each-ref", "--count=1", "--contains", "HEAD"],
        timeoutMs: GIT_TIMEOUT_MS,
      });
      unreferenced = refs.code !== 0 || refs.stdout.trim() === "";
    }
    return found("worktree", modifiedAt, {
      registered: true,
      unreferenced,
      branch: status.detached ? null : status.branch,
      dirty: !status.isClean || status.hasConflicts,
      conflicts: status.hasConflicts,
    });
  } catch {
    return found("unreadable", modifiedAt);
  }
}

/** The direct child folders (and links) of `<cwd>/.mullion-worktrees/`, or the
 * one named. No sizes. */
export async function listLeftoverWorktrees(cwd: string, only?: string): Promise<LeftoverFolder[]> {
  const root = isSafeAbsolutePath(cwd) ? taskWorktreesRoot(cwd) : null;
  if (root === null) return [];
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const folders: LeftoverFolder[] = [];
  // In turn: each worktree costs a `git status`.
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (only !== undefined && entry.name !== only) continue;
    const child = path.resolve(root, entry.name);
    if (!child.startsWith(root + path.sep)) continue;
    const {
      registered: _registered,
      conflicts: _conflicts,
      unreferenced: _unreferenced,
      ...folder
    } = await inspect(child, entry.name);
    folders.push(folder);
  }
  return folders;
}

/**
 * Whether `folder` is, or holds, another volume: a directory whose device
 * differs. Links and junctions are not followed. Throws when it cannot tell.
 */
export async function containsOtherVolume(
  folder: string,
  stat: (p: string) => Promise<Stats> = lstat,
): Promise<boolean> {
  const { dev } = await stat(folder);
  if ((await stat(path.dirname(folder))).dev !== dev) return true;
  const pending = [folder];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      // Not trusting the entry's type for links: Windows reports a mounted
      // volume as one here, and as a directory to `lstat`.
      if (entry.isFile()) continue;
      const child = path.join(dir, entry.name);
      const found = await stat(child);
      if (!found.isDirectory()) continue;
      if (found.dev !== dev) return true;
      pending.push(child);
    }
  }
  return false;
}

/**
 * Removes one direct child of `<cwd>/.mullion-worktrees/`. The branch is kept.
 * Without `force`, a folder that may hold the only copy of some work is refused.
 */
export async function removeLeftoverWorktree(
  cwd: string,
  name: string,
  opts: { force?: boolean; stat?: (p: string) => Promise<Stats> } = {},
): Promise<LeftoverRemoveResult> {
  const refused = (reason: LeftoverRefusal): LeftoverRemoveResult => ({ removed: false, reason });
  if (!isSafeAbsolutePath(cwd) || !isFolderName(name)) return refused("bad-name");
  const root = taskWorktreesRoot(cwd);
  const folder = root === null ? null : insideTaskWorktrees(cwd, path.join(root, name));
  if (root === null || folder === null) return refused("bad-name");
  let isLink: boolean;
  try {
    // Through a linked `.mullion-worktrees` these would be another folder's files.
    if ((await lstat(root)).isSymbolicLink()) {
      return refused("linked-root");
    }
    isLink = (await lstat(folder)).isSymbolicLink();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? { removed: true }
      : refused("remove-failed");
  }
  if (!isLink) {
    try {
      // The device comparison misses a bind mount of the same volume; the
      // mount table shows it where there is one to read.
      if (
        (await containsOtherVolume(folder, opts.stat)) ||
        (process.platform !== "win32" && (await containsMount(folder)))
      ) {
        return refused("other-volume");
      }
    } catch {
      return refused("volume-check-failed");
    }
  }
  // Read last: the walk above can take minutes, and work may arrive meanwhile.
  const found = await inspect(folder, name);
  if (opts.force !== true) {
    if (found.kind === "broken" || found.kind === "unreadable") return refused(found.kind);
    if (found.dirty) return refused(found.conflicts ? "conflicts" : "dirty");
    if (found.unreferenced) return refused("detached");
  }
  let inUse = false;
  const onError = (err: unknown): void => {
    inUse = IN_USE_CODES.has((err as NodeJS.ErrnoException).code ?? "");
  };
  const removed = found.registered
    ? await removeWorktree(folder, cwd, onError)
    : await removeLeftoverFolder(cwd, folder, "", onError);
  return removed ? { removed: true } : refused(inUse ? "in-use" : "remove-failed");
}
