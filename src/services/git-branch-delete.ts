import { existsSync } from "node:fs";
import path from "node:path";
import { runGitResult, type GitResult } from "./git-run.js";
import { isPlainBranchName, listWorktrees } from "./git-refs.js";
import type { DeleteBranchResult } from "../shared/types.js";
import { isSafeAbsolutePath } from "./safe-path.js";
export type { DeleteBranchReason, DeleteBranchResult } from "../shared/types.js";

// Branch *deletion* (issue #442) — the mutating counterpart to git-refs.ts's
// read-only listBranches(). git-refs.ts is read-only enumeration by design
// (its own header comment), so this mutation gets its own file. Every call
// goes through git-run.ts's one git contract (#3692), which applies the
// shared gitEnv() (#205's env-leak fix) to each of them.
//
// `task-branch` is deliberately NOT one of this file's DeleteBranchReason
// values — that guard needs the tasks DB table, which this file has no
// access to (kept filesystem-only and DB-less so it stays unit-testable
// standalone). It's enforced one layer up, in routes/projects.ts.

const GIT_TIMEOUT_MS = 10_000;

/** Runs `git -C <cwd> <args>`. Never rejects — a spawn error or timeout
 * resolves with `code: null` the same way a non-zero exit does. */
function runGit(cwd: string, args: string[]): Promise<GitResult> {
  return runGitResult({ cwd, args, timeoutMs: GIT_TIMEOUT_MS });
}

/** Rejects a name that's empty, starts with "-" (git would otherwise
 * reinterpret it as a flag), or contains whitespace/".."/control chars —
 * the same conservative posture as git-worktree.ts's sanitizeRefComponent,
 * but rejecting outright here rather than mangling, since a delete target
 * must refer to an EXISTING branch, not a newly-derived name. Also rejects
 * `*`/`?`/`[` (Hermes review on PR #505): none of these can ever appear in
 * a real ref name (`git check-ref-format`), but the precheck below passes
 * `name` as a `for-each-ref` PATTERN argument, which glob-expands them —
 * e.g. `feature-*` matching every `feature-*` branch would read the wrong
 * ref's `%(HEAD)` and silently bypass the `checked-out` guard (`listWorktrees`
 * only ever compares against a real, literal branch name, never a pattern).
 * The actual `git branch -d/-D` call is unaffected either way — it treats
 * its argument literally, never as a glob — so this closes an incorrect-
 * classification bug, not a destructive-deletion one. */
const isValidBranchName = isPlainBranchName;

/** False only when git finds no repository at or above `cwd`, or `cwd` is
 * gone. Any other failure reads as true: `not-a-repo` tells handoff recovery
 * the branch went with its repository. */
async function isInRepository(cwd: string): Promise<boolean> {
  const probe = await runGit(cwd, ["rev-parse", "--git-dir"]);
  return probe.code === 0 || !/not a git repository|cannot change to/i.test(probe.stderr);
}

/** Hermes review on PR #505 — an unexpected refusal (a non-English git
 * locale, a permissions error, a lock file held by another process) used to
 * discard `stderr` entirely, surfacing as a bare, undiagnosable "The operation
 * failed." Include a truncated form so it's actionable. */
function deleteFailed(stderr: string): DeleteBranchResult {
  const trimmed = stderr.trim();
  return {
    deleted: false,
    reason: "delete-failed",
    detail: trimmed.length > 0 ? trimmed.slice(0, 300) : undefined,
  };
}

/**
 * Deletes a local branch (`git branch -d`, or `-D` under `force`). Pre-checks
 * with a **single-ref** `git for-each-ref refs/heads/<name>` plus
 * `listWorktrees` — deliberately NOT `listBranches`, which is no longer a
 * single cheap spawn under its own `?detail=1` enrichment — so
 * `current-branch`/`checked-out`/`no-such-branch` come back as clean reasons
 * rather than parsed stderr. `current-branch` means this branch is HEAD of
 * `cwd`'s own checkout; `checked-out` means it's checked out in some OTHER
 * worktree (`for-each-ref`'s `%(HEAD)` only marks the ref that's HEAD of the
 * `-C cwd` context itself — verified empirically against a real worktree —
 * so these are genuinely distinct cases, not a duplicate check). Classifies
 * leftover `git branch -d` stderr ("not fully merged") as `unmerged`, the
 * one case a clean precheck can't distinguish without doing `git branch
 * --merged` work `listBranches`' own `?detail=1` already exists for.
 * Never throws.
 */
export async function deleteBranch(
  cwd: string,
  name: string,
  opts?: { force?: boolean; fromSubdirectory?: boolean },
): Promise<DeleteBranchResult> {
  // CodeQL flagged this guard's `existsSync` call (alert #173, GitHub
  // Advanced Security review on PR #505) — the same "real mitigation, not
  // a recognized sanitizer shape" situation git-status.ts's `isGitRepo` and
  // git-worktree.ts's own `isSafeAbsolutePath`-gated calls already document
  // for this identical query. Dismissed in GHAS as alert #173 rather than
  // reshaping already-verified-safe code to chase a query that doesn't
  // model this guard as a sanitizer. (See dock-config.ts's isSymlinkPath for
  // why a `codeql[...]` line comment here wouldn't have dismissed this on
  // its own — this repo's codeql.yml has no step that turns a SARIF
  // suppression into an actual Security-tab dismissal.)
  if (
    !isSafeAbsolutePath(cwd) ||
    !(opts?.fromSubdirectory ? await isInRepository(cwd) : existsSync(path.join(cwd, ".git")))
  ) {
    return { deleted: false, reason: "not-a-repo" };
  }
  if (!isValidBranchName(name)) {
    return { deleted: false, reason: "invalid-name" };
  }

  const refCheck = await runGit(cwd, [
    "for-each-ref",
    "--format=%(HEAD)%09%(refname:short)",
    `refs/heads/${name}`,
  ]);
  // A probe that failed proves nothing about the branch, and handoff recovery
  // reads `no-such-branch` as proof that it is gone.
  if (refCheck.code !== 0) {
    return deleteFailed(refCheck.stderr);
  }
  const refLine = refCheck.stdout.trim();
  if (refLine.length === 0) {
    return { deleted: false, reason: "no-such-branch" };
  }
  const [head] = refLine.split("\t");
  if (head === "*") {
    return { deleted: false, reason: "current-branch" };
  }

  const worktrees = await listWorktrees(cwd, opts);
  const checkedOutIn = worktrees?.find((w) => w.branch === name);
  if (checkedOutIn) {
    return { deleted: false, reason: "checked-out", detail: checkedOutIn.path };
  }

  const deleteResult = await runGit(cwd, ["branch", opts?.force ? "-D" : "-d", name]);
  if (deleteResult.code === 0) {
    return { deleted: true };
  }
  if (/not fully merged/i.test(deleteResult.stderr)) {
    return { deleted: false, reason: "unmerged" };
  }
  return deleteFailed(deleteResult.stderr);
}
