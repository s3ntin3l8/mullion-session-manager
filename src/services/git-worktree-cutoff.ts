// A removal that was cut off halfway (#2220): tracked files are gone, so the
// tree reads as dirty and every later clean-only removal refuses it, although it
// holds nothing that is not committed. Runs on the host that holds the folder.
import { probeOwnWorktree } from "./git-own-worktree.js";
import { runGitResult } from "./git-run.js";
import { WORKTREE_GIT_TIMEOUT_MS } from "./git-worktree-timeouts.js";

/** An ordinary entry, unchanged in the index, deleted in the tree, and not a
 * submodule. */
const DELETED_ONLY = /^1 \.D N\.\.\. /;

/**
 * True only when `folder` is its own linked worktree and everything `git status`
 * reports there is a deleted tracked file: nothing modified, staged, untracked
 * or conflicted. False whenever git does not say.
 */
export async function hasOnlyDeletedFiles(folder: string): Promise<boolean> {
  const probe = await probeOwnWorktree(folder);
  if (!probe.answered || !probe.own) return false;
  const status = await runGitResult({
    cwd: folder,
    args: [
      "status",
      "--porcelain=v2",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=none",
      "--no-renames",
    ],
    timeoutMs: WORKTREE_GIT_TIMEOUT_MS,
    extraEnv: { GIT_OPTIONAL_LOCKS: "0" },
  });
  if (status.code !== 0) return false;
  const entries = status.stdout.split("\0").filter(Boolean);
  return entries.length > 0 && entries.every((entry) => DELETED_ONLY.test(entry));
}
