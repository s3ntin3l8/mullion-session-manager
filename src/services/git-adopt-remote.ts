// Patch-identity check and safe adoption when a task's PR branch was rebased
// or amended outside the worker.
//
// Invariant: NEVER discard a local commit that is not patch-equivalent to one
// on the remote PR head. Every failure, missing object, merge commit, skipped
// (e.g. empty) commit, dirty file, detached HEAD, or in-progress git operation
// fails closed and refuses adoption.
import { operationInProgress } from "./git-branch-ops.js";
import { GIT_STRICT_HISTORY, GIT_STRICT_HISTORY_ENV } from "./git-env.js";
import { isPlainBranchName, resolveCommitSha } from "./git-refs.js";
import { isSafeAbsolutePath } from "./safe-path.js";
import { runGit, runGitStdout } from "./git-run.js";
import type { HeadDivergenceInfo, LocalOnlyCommit } from "../shared/types.js";

export type { HeadDivergenceInfo, LocalOnlyCommit };

const GIT_TIMEOUT_MS = 10_000;
const FULL_SHA_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export type AdoptRemoteHeadResult =
  | { outcome: "adopted"; previousTip: string; newHead: string }
  | { outcome: "already-in-sync"; head: string }
  | {
      outcome: "refused";
      reason: "unknown" | "dirty" | "detached-or-busy" | "local-only-commits";
      info: HeadDivergenceInfo;
    }
  | { outcome: "failed"; error: string };

function unknownInfo(prHeadSha: string, localTip = ""): HeadDivergenceInfo {
  return {
    prHeadSha,
    localTip,
    dirty: false,
    detachedOrBusy: false,
    localOnlyCommits: [],
    matchedCount: 0,
    unknown: true,
    canAdopt: false,
  };
}

function strictStdout(cwd: string, args: readonly string[]): Promise<string | null> {
  return runGitStdout({
    cwd,
    args,
    globalArgs: GIT_STRICT_HISTORY,
    timeoutMs: GIT_TIMEOUT_MS,
    capture: "stdout",
    extraEnv: GIT_STRICT_HISTORY_ENV,
  });
}

async function readCommitSubjects(cwd: string, shas: string[]): Promise<LocalOnlyCommit[]> {
  if (shas.length === 0) return [];
  const validShas = shas.filter((s) => FULL_SHA_RE.test(s));
  if (validShas.length === 0) return shas.map((sha) => ({ sha, subject: "" }));
  const out = await strictStdout(cwd, [
    "log",
    "--no-walk",
    "--format=%H%x00%s",
    "--end-of-options",
    ...validShas,
  ]);
  const subjects = new Map<string, string>();
  if (out !== null) {
    for (const line of out.split("\n")) {
      if (!line) continue;
      const sep = line.indexOf("\0");
      if (sep === -1) continue;
      subjects.set(line.slice(0, sep).trim(), line.slice(sep + 1).trim());
    }
  }
  return shas.map((sha) => ({ sha, subject: subjects.get(sha) ?? "" }));
}

/**
 * Inspect whether `refs/heads/<branch>` in `cwd` can be safely reset to
 * `prHeadSha` without discarding any local commit or uncommitted change.
 *
 * Uses `git cherry <prHeadSha> <tip>` plus explicit merge-commit and
 * non-merge-count checks so empty or merge commits that `git cherry` omits
 * are treated as local-only (fail closed). Never throws.
 */
export async function inspectHeadDivergence(
  cwd: string,
  branch: string,
  prHeadSha: string,
): Promise<HeadDivergenceInfo> {
  if (!isSafeAbsolutePath(cwd) || !isPlainBranchName(branch) || !FULL_SHA_RE.test(prHeadSha)) {
    return unknownInfo(prHeadSha);
  }
  const tip = await resolveCommitSha(cwd, `refs/heads/${branch}`);
  if (!tip) return unknownInfo(prHeadSha);
  const remoteCommit = await resolveCommitSha(cwd, prHeadSha);
  if (!remoteCommit) return unknownInfo(prHeadSha, tip);

  if (tip === remoteCommit) {
    return {
      prHeadSha: remoteCommit,
      localTip: tip,
      dirty: false,
      detachedOrBusy: false,
      localOnlyCommits: [],
      matchedCount: 0,
      unknown: false,
      canAdopt: false,
    };
  }

  // HEAD must be on the task branch and no git operation may be in progress.
  const headRef = await strictStdout(cwd, ["symbolic-ref", "-q", "HEAD"]);
  const busy =
    headRef === null || headRef.trim() !== `refs/heads/${branch}`
      ? true
      : await operationInProgress(cwd);

  // Check worktree cleanliness (staged, unstaged, untracked, unmerged).
  const statusOut = await strictStdout(cwd, ["status", "--porcelain", "--untracked-files=normal"]);
  if (statusOut === null) return unknownInfo(remoteCommit, tip);
  const dirty = statusOut.trim() !== "";

  // Enumerate all local-only commits (merges and non-merges separately).
  const mergeOut = await strictStdout(cwd, ["rev-list", "--merges", `${remoteCommit}..${tip}`]);
  const nonMergeOut = await strictStdout(cwd, [
    "rev-list",
    "--no-merges",
    `${remoteCommit}..${tip}`,
  ]);
  if (mergeOut === null || nonMergeOut === null) return unknownInfo(remoteCommit, tip);

  const mergeShas = mergeOut
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const nonMergeShas = nonMergeOut
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

  // Run git cherry to classify non-merge commits by patch-id.
  const matchedShas = new Set<string>();
  const unmatchedSet = new Set<string>(mergeShas);

  if (nonMergeShas.length > 0) {
    const cherryOut = await strictStdout(cwd, ["cherry", remoteCommit, tip]);
    if (cherryOut === null) return unknownInfo(remoteCommit, tip);
    for (const rawLine of cherryOut.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = /^([+-])\s+([a-f0-9]{40}(?:[a-f0-9]{24})?)$/.exec(line);
      if (!match) return unknownInfo(remoteCommit, tip);
      const [, sign, sha] = match;
      if (sign === "-") {
        matchedShas.add(sha);
      } else {
        unmatchedSet.add(sha);
      }
    }
    // Fail closed for any non-merge commit git cherry omitted (e.g. empty commit).
    for (const sha of nonMergeShas) {
      if (!matchedShas.has(sha)) unmatchedSet.add(sha);
    }
  }

  const localOnlyShas = [...unmatchedSet];
  const localOnlyCommits = await readCommitSubjects(cwd, localOnlyShas);
  const matchedCount = matchedShas.size;
  const totalCount = mergeShas.length + nonMergeShas.length;
  // When totalCount is 0, `remoteCommit..tip` is empty (tip is strictly behind
  // `remoteCommit`), so every local commit is already contained by ancestry.
  const canAdopt = !dirty && !busy && localOnlyCommits.length === 0 && matchedCount === totalCount;

  return {
    prHeadSha: remoteCommit,
    localTip: tip,
    dirty,
    detachedOrBusy: busy,
    localOnlyCommits,
    matchedCount,
    unknown: false,
    canAdopt,
  };
}

/**
 * Safely resets `cwd` (checked out on `branch`) to `prHeadSha` ONLY after
 * re-verifying that the worktree is clean, HEAD is on `branch`, no operation
 * is in progress, and every local commit is patch-equivalent to a commit on
 * `prHeadSha`. Never throws.
 */
export async function adoptRemoteHead(
  cwd: string,
  branch: string,
  prHeadSha: string,
): Promise<AdoptRemoteHeadResult> {
  const info = await inspectHeadDivergence(cwd, branch, prHeadSha);
  if (info.unknown) return { outcome: "refused", reason: "unknown", info };
  if (info.localTip === info.prHeadSha) {
    return { outcome: "already-in-sync", head: info.prHeadSha };
  }
  if (info.detachedOrBusy) return { outcome: "refused", reason: "detached-or-busy", info };
  if (info.dirty) return { outcome: "refused", reason: "dirty", info };
  if (info.localOnlyCommits.length > 0 || !info.canAdopt) {
    return { outcome: "refused", reason: "local-only-commits", info };
  }

  const reset = await runGit({
    cwd,
    args: ["reset", "--hard", info.prHeadSha],
    globalArgs: GIT_STRICT_HISTORY,
    timeoutMs: GIT_TIMEOUT_MS,
    extraEnv: GIT_STRICT_HISTORY_ENV,
  });
  if (reset.spawnError) {
    return { outcome: "failed", error: `git reset failed to start: ${reset.spawnError.message}` };
  }
  if (reset.timedOut) {
    return { outcome: "failed", error: "git reset --hard timed out" };
  }
  if (reset.code !== 0) {
    return {
      outcome: "failed",
      error: reset.stderr.trim() || `git reset --hard exited ${reset.code}`,
    };
  }
  return { outcome: "adopted", previousTip: info.localTip, newHead: info.prHeadSha };
}
