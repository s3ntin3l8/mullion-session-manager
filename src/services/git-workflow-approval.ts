// Strict, read-only reads behind the workflow-change gate: the carry-forward
// comparison (task-workflow-gate.ts's approvalStillCovers) and the patch the
// operator reads before approving. They live here, not in the gate, because
// they have to run on whichever host owns the worktree: the primary calls them
// directly for a local task, and a host agent runs them for its own worktrees
// behind /internal/git-workflow-covers (#3717) and /internal/git-workflow-diff.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fetchOriginForGate, getDefaultBaseRef } from "./git-diff.js";
import { GIT_NO_AUTO_GC, GIT_STRICT_HISTORY, GIT_STRICT_HISTORY_ENV, gitEnv } from "./git-env.js";
import { runGit } from "./git-run.js";

const execFileAsync = promisify(execFile);

const WORKFLOW_DIR = ".github/workflows";
const STRICT_GIT_TIMEOUT_MS = 10_000;
const WORKFLOW_DIFF_MAX_BYTES = 1024 * 1024;

export interface WorkflowDiff {
  patch: string;
  /** The patch passed the size cap: the rest is not in `patch`. */
  truncated: boolean;
}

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
  const baseRef = await getDefaultBaseRef(cwd, { fresh: true });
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

/**
 * Workflow files that differ between `base` and `headRev` (two-dot diff,
 * comparing the actual trees rather than the merge-base). Returns null on any
 * git failure so callers fail closed instead of treating unreadable as empty.
 */
export async function listWorkflowFilesDifferingFromBase(
  cwd: string,
  base: string,
  headRev: string,
): Promise<string[] | null> {
  const diffVsBase = await runGit({
    cwd,
    args: [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-renames",
      "-O/dev/null",
      "--name-only",
      "-z",
      base,
      headRev,
      "--",
      WORKFLOW_DIR,
    ],
    globalArgs: GIT_STRICT_HISTORY,
    extraEnv: GIT_STRICT_HISTORY_ENV,
    capture: "stdout",
    timeoutMs: STRICT_GIT_TIMEOUT_MS,
  });
  if (diffVsBase.code !== 0 || diffVsBase.timedOut || diffVsBase.spawnError) return null;
  return diffVsBase.stdout.split("\0").filter(Boolean);
}

/**
 * The branch's `.github/workflows` patch against the default base at `headSha`
 * (the commit an approval is bound to, never whatever HEAD is by now). `""`
 * when that commit differs from its merge-base in no workflow file; null when
 * it could not be read. Fetches first, like the gate, so a stale or locally
 * moved tracking ref does not decide what the operator sees.
 *
 * The worktree belongs to the agent whose change is being reviewed, so nothing
 * in its `.git` or `.gitattributes` may run a program or hide content: no
 * external or textconv drivers, and every file is shown as text.
 */
export async function workflowDiffAt(cwd: string, headSha: string): Promise<WorkflowDiff | null> {
  const fetched = await fetchOriginForGate(cwd);
  if (!fetched) return null;
  const baseRef = await getDefaultBaseRef(cwd, { fresh: true });
  if (baseRef === null) return null;
  // Resolve the base once so both git calls below compare against the exact
  // same commit object.
  const base = (
    await gitStrict(cwd, ["rev-parse", "--verify", "-q", `${baseRef}^{commit}`])
  )?.trim();
  if (!base) return null;
  // Exclude workflow files whose content at `headSha` is already identical to
  // the freshly fetched default branch: if main already carries the same edit
  // (e.g. cherry-picked or merged independently), it must not appear in the
  // held patch even though the merge-base predates it. This exclusion is
  // intentionally file-granular: if base also edited a different line in the
  // same file, the file remains in the merge-base patch so nothing is hidden.
  const differingFiles = await listWorkflowFilesDifferingFromBase(cwd, base, headSha);
  if (differingFiles === null) return null;
  if (differingFiles.length === 0) {
    return { patch: "", truncated: false };
  }
  const out = await runGit({
    cwd,
    args: [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--text",
      "--no-color",
      "--no-renames",
      "--no-relative",
      // Cancels a configured diff.orderFile, which would let the worktree pick
      // the file that falls past the size cap.
      "-O/dev/null",
      "--unified=3",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      `${base}...${headSha}`,
      "--",
      ...differingFiles,
    ],
    globalArgs: GIT_STRICT_HISTORY,
    extraEnv: GIT_STRICT_HISTORY_ENV,
    capture: "stdout",
    timeoutMs: STRICT_GIT_TIMEOUT_MS,
    maxStdoutBytes: WORKFLOW_DIFF_MAX_BYTES,
  });
  // Cut at the last whole line: half a line can read as a different command.
  if (out.overflowed) {
    return { patch: out.stdout.slice(0, out.stdout.lastIndexOf("\n") + 1), truncated: true };
  }
  return out.code === 0 && !out.timedOut && !out.spawnError
    ? { patch: out.stdout, truncated: false }
    : null;
}
