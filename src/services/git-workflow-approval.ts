// Strict, read-only comparison behind the workflow-change gate's
// carry-forward (task-workflow-gate.ts's approvalStillCovers). It lives here,
// not in the gate, because it has to run on whichever host owns the worktree:
// the primary calls it directly for a local task, and a host agent runs it
// for its own worktrees behind /internal/git-workflow-covers (#3717).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getDefaultBaseRef } from "./git-diff.js";
import { GIT_NO_AUTO_GC, GIT_STRICT_HISTORY, GIT_STRICT_HISTORY_ENV, gitEnv } from "./git-env.js";

const execFileAsync = promisify(execFile);

const WORKFLOW_DIR = ".github/workflows";
const STRICT_GIT_TIMEOUT_MS = 10_000;

/** A read-only git call, or null on any failure. Replace refs, grafts and the
 * commit-graph file are switched off: each lets a local `.git` change which
 * objects or parents git sees, which would make the comparison below describe
 * history the push does not send. */
async function gitStrict(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      [...GIT_NO_AUTO_GC, ...GIT_STRICT_HISTORY, "-C", cwd, ...args],
      {
        env: { ...gitEnv(), ...GIT_STRICT_HISTORY_ENV },
        timeout: STRICT_GIT_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      },
    );
    return stdout;
  } catch {
    return null;
  }
}

/** The `.github/workflows` tree entry at `rev` ("" when the directory is
 * absent there), or null when it could not be read. */
async function workflowTreeAt(cwd: string, rev: string): Promise<string | null> {
  const commit = (await gitStrict(cwd, ["rev-parse", "--verify", "-q", `${rev}^{commit}`]))?.trim();
  if (!commit) return null;
  const entry = await gitStrict(cwd, ["ls-tree", "-d", commit, "--", WORKFLOW_DIR]);
  return entry === null ? null : entry.trim();
}

/** The single merge-base of `a` and `b`, or null when there is none, more
 * than one (a criss-cross history: which one git picks is arbitrary, so the
 * comparison would not be exact), or it could not be read. */
async function soleMergeBase(cwd: string, a: string, b: string): Promise<string | null> {
  const out = await gitStrict(cwd, ["merge-base", "--all", a, b]);
  const bases = out?.trim().split("\n").filter(Boolean) ?? [];
  return bases.length === 1 ? bases[0]! : null;
}

/**
 * Whether the branch's `.github/workflows` change against base at `headSha`
 * is verifiably the one at `approvedSha`: true only when BOTH are identical —
 *  - the workflow files themselves: `.github/workflows` at the head is the
 *    very tree at the approved commit, and
 *  - what the branch changes them against: the base's workflow tree at the
 *    head's merge-base equals the one at the approved commit's. Without this,
 *    merging main into the branch could revert a workflow change main made
 *    while the head's own tree still matched the approval.
 * Together these make the branch's workflow diff against base exactly the
 * approved one, whatever commits, merges or rebases happened in between.
 * Anything unreadable, a shallow clone or a criss-cross history is false.
 */
export async function workflowChangeStillMatches(
  cwd: string,
  approvedSha: string,
  headSha: string,
): Promise<boolean> {
  // A `.git/shallow` list hides parents from merge-base, so the base-side
  // comparison below could be steered; match only in a full history.
  if ((await gitStrict(cwd, ["rev-parse", "--is-shallow-repository"]))?.trim() !== "false") {
    return false;
  }
  const baseRef = getDefaultBaseRef(cwd, { fresh: true });
  if (baseRef === null) return false;
  // One resolution of the base for both merge-bases: a fetch in between must
  // not compare two different base commits.
  const base = (
    await gitStrict(cwd, ["rev-parse", "--verify", "-q", `${baseRef}^{commit}`])
  )?.trim();
  if (!base) return false;
  const [approvedTree, headTree] = await Promise.all([
    workflowTreeAt(cwd, approvedSha),
    workflowTreeAt(cwd, headSha),
  ]);
  if (approvedTree === null || headTree === null || approvedTree !== headTree) return false;
  const [approvedBase, headBase] = await Promise.all([
    soleMergeBase(cwd, base, approvedSha),
    soleMergeBase(cwd, base, headSha),
  ]);
  if (approvedBase === null || headBase === null) return false;
  const [approvedBaseTree, headBaseTree] = await Promise.all([
    workflowTreeAt(cwd, approvedBase),
    workflowTreeAt(cwd, headBase),
  ]);
  return approvedBaseTree !== null && approvedBaseTree === headBaseTree;
}
