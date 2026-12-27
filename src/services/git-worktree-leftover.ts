// What `git worktree remove` left behind when it failed or was cut off (#4643):
// a folder git can neither remove again nor add a worktree on.
import { lstatSync } from "node:fs";
import { rm } from "node:fs/promises";
import { insideTaskWorktrees } from "./git-own-worktree.js";
import { isSafeAbsolutePath } from "./safe-path.js";

/** Git refused before deleting anything, so no removal stopped halfway: the
 * worktree is locked, or git has no worktree at that path at all. A removal
 * that did start and failed says neither. */
const REFUSED = /cannot remove a locked working tree|is not a working tree/i;

/**
 * Deletes the folder of a worktree of `projectCwd`, when it is inside that
 * project's `.mullion-worktrees/`. True only when the folder is gone.
 */
export async function removeLeftoverFolder(
  projectCwd: string,
  worktreePath: string,
  gitError: string,
  onError?: (err: unknown) => void,
): Promise<boolean> {
  if (REFUSED.test(gitError)) return false;
  if (!isSafeAbsolutePath(projectCwd) || !isSafeAbsolutePath(worktreePath)) return false;
  const folder = insideTaskWorktrees(projectCwd, worktreePath);
  if (folder === null) return false;
  try {
    // Asynchronous, with retries for files still in use on Windows. A link or
    // junction at the path is removed itself, never followed.
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    return lstatSync(folder, { throwIfNoEntry: false }) === undefined;
  } catch (err) {
    onError?.(err);
    return false;
  }
}
