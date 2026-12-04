import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isSafeAbsolutePath } from "./safe-path.js";

// Cheap, always-on branch-name lookup (issue #96) — a pure `.git/HEAD` read,
// no `git` CLI shell-out, same "read-only, never throw, missing file is the
// normal case" philosophy as git-remote.ts (this is the second file in the
// repo that reads .git/* directly rather than shelling out). Deliberately
// separate from git-status.ts's fuller `git status` call: this is cheap
// enough to run on every GET /api/projects — the endpoint already polled by
// the live-refresh loop — while the richer dirty/ahead-behind/file-list view
// (git-status.ts) is reserved for Source Control and gated behind its own
// cache.

/**
 * Reads `<cwd>/.git/HEAD` and returns the current branch name, a short
 * detached-HEAD SHA, or `null` when there's no readable branch (not a git
 * repo, unreadable HEAD, or a HEAD content this doesn't recognize). Never
 * throws — matches parseGitRemote's "missing/malformed is exactly 'no repo
 * here'" posture (git-remote.ts).
 *
 * Deliberately does NOT resolve a `git worktree` checkout's `.git` *file*
 * redirect — the branch is resolved through hook-reported `git_branch`
 * messages (opencode `vcs.branch.updated`, Bash tool intercept detecting
 * `git worktree add`) or via the per-session `git status` poll, both of
 * which use the `git` CLI itself (which follows worktree redirects safely).
 */
export function readGitBranch(cwd: string, opts: { allowDetached?: boolean } = {}): string | null {
  // Same guard as readOriginUrl (git-remote.ts): the shared
  // isSafeAbsolutePath (safe-path.ts). `cwd` here is always meant to be an
  // already-resolved absolute directory (a project's own `cwd` column, or an
  // agent-side value already passed through resolveWithinRoots), so a
  // relative one — or one with a ".." segment (issue #3762) — is rejected
  // outright, as "no branch", rather than resolved.
  if (!isSafeAbsolutePath(cwd)) {
    return null;
  }
  const headPath = path.join(cwd, ".git", "HEAD");
  if (!existsSync(headPath)) return null;

  let content: string;
  try {
    content = readFileSync(headPath, "utf8").trim();
  } catch {
    return null;
  }

  const refMatch = content.match(/^ref:\s*refs\/heads\/(.+)$/);
  if (refMatch) return refMatch[1];

  // Detached HEAD — `HEAD` holds the checked-out commit's full SHA directly
  // rather than a `ref: ...` line. Short-form (7 chars), matching what
  // `git status`/a terminal prompt would typically show.
  if (opts.allowDetached !== false && /^[0-9a-f]{40}$/i.test(content)) return content.slice(0, 7);

  return null;
}
