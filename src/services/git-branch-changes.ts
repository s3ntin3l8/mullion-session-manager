import { existsSync } from "node:fs";
import { getDefaultBaseRef } from "./git-diff.js";
import { isAncestorOf, resolveCommitSha } from "./git-refs.js";
import { listBranchChangedFiles } from "./git-worktree.js";

/**
 * The files an in-flight task's branch changed, for the file-overlap hold
 * (#4158): read by task-file-overlap.ts for a worktree on this host, and by
 * `/internal/git-changed-files` for one on an agent.
 */

export interface BranchChangesQuery {
  /** The project checkout, read when the worktree is gone. */
  cwd: string;
  worktreePath?: string | null;
  branch?: string | null;
  baseSha: string;
  /** `key` of an earlier answer; an unchanged head then skips the diff. */
  knownKey?: string;
}

/** `files` is `null` when the answer is still the one `knownKey` named. */
export interface BranchChanges {
  key: string;
  files: string[] | null;
}

/**
 * `null` when the files could not be read. A branch rebased onto a newer
 * default branch also contains everyone else's commits since `baseSha`, so
 * while `baseSha` is on the default branch the diff starts from there.
 */
export async function readBranchChanges(query: BranchChangesQuery): Promise<BranchChanges | null> {
  const { cwd, worktreePath, branch, baseSha, knownKey } = query;
  // A kept branch whose worktree is gone is read from the project checkout.
  const inWorktree = !!worktreePath && existsSync(worktreePath);
  if (!inWorktree && !branch) return null;
  const dir = inWorktree ? worktreePath : cwd;
  const head = await resolveCommitSha(dir, inWorktree ? "HEAD" : `refs/heads/${branch}`);
  if (head === null) return null;
  const key = JSON.stringify([dir, baseSha, head]);
  if (key === knownKey) return { key, files: null };

  const defaultRef = getDefaultBaseRef(dir);
  const from =
    defaultRef !== null && (await isAncestorOf(dir, baseSha, defaultRef)) ? defaultRef : baseSha;
  const files = await listBranchChangedFiles(dir, from, head);
  return files === null ? null : { key, files };
}
