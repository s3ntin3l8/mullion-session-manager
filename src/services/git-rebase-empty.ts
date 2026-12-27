// Did a finished rebase leave the branch with nothing to add to its base
// (#4660)? Read where the rebase ran. DB-less and never throws.
import { GIT_STRICT_HISTORY, GIT_STRICT_HISTORY_ENV } from "./git-env.js";
import { runGit } from "./git-run.js";

const GIT_TIMEOUT_MS = 30_000;
/** Above either, the commits that brought the change in are not listed. */
const MAX_FILES = 500;
const MAX_BASE_COMMITS = 20;

export interface EmptyRebase {
  /** The rebase dropped every commit: its head is the base commit itself. */
  droppedAll: boolean;
  /** Base commits since the old merge base that touched the branch's files;
   * null when they could not be listed in full. */
  baseCommits: string[] | null;
}

interface Shas {
  /** The base commit rebased onto. */
  ontoSha: string;
  /** The branch head the rebase started from. */
  fromSha: string;
  /** The rebased head. */
  headSha: string;
}

function git(cwd: string, args: string[]) {
  return runGit({
    cwd,
    args,
    globalArgs: [...GIT_STRICT_HISTORY, "--literal-pathspecs"],
    extraEnv: GIT_STRICT_HISTORY_ENV,
    timeoutMs: GIT_TIMEOUT_MS,
  });
}

async function listBaseCommits(cwd: string, shas: Shas): Promise<string[] | null> {
  const found = await git(cwd, ["merge-base", shas.ontoSha, shas.fromSha]);
  const mergeBase = found.stdout.trim();
  if (found.code !== 0 || !mergeBase) return null;
  const diff = await git(cwd, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    mergeBase,
    shas.fromSha,
  ]);
  if (diff.code !== 0) return null;
  const files = diff.stdout.split("\0").filter((f) => f.length > 0);
  // No pathspec would list every commit.
  if (files.length === 0) return [];
  if (files.length > MAX_FILES) return null;
  const log = await git(cwd, [
    "log",
    "--format=%H",
    `--max-count=${MAX_BASE_COMMITS + 1}`,
    `${mergeBase}..${shas.ontoSha}`,
    "--",
    ...files,
  ]);
  if (log.code !== 0) return null;
  const commits = log.stdout.split("\n").filter((c) => c.length > 0);
  return commits.length > MAX_BASE_COMMITS ? null : commits;
}

/**
 * Null when the rebased head differs from the base, and when that could not be
 * established. The rebased tree alone is not enough: a rebase drops merge
 * commits, so merging the ORIGINAL head must change nothing either.
 */
export async function readEmptyRebase(cwd: string, shas: Shas): Promise<EmptyRebase | null> {
  const [base, head, merged] = await Promise.all([
    git(cwd, ["rev-parse", "--verify", "--quiet", `${shas.ontoSha}^{tree}`]),
    git(cwd, ["rev-parse", "--verify", "--quiet", `${shas.headSha}^{tree}`]),
    git(cwd, ["merge-tree", "--write-tree", shas.ontoSha, shas.fromSha]),
  ]);
  const baseTree = base.code === 0 ? base.stdout.trim() : "";
  if (!baseTree || head.code !== 0 || head.stdout.trim() !== baseTree) return null;
  if (merged.code !== 0 || merged.stdout.split("\n")[0]?.trim() !== baseTree) return null;
  return {
    droppedAll: shas.headSha === shas.ontoSha,
    baseCommits: await listBaseCommits(cwd, shas),
  };
}

/** True only when the range is known to hold no merge commit, so a rebase of it
 * loses no conflict resolution. */
export async function isLinearRange(cwd: string, from: string, to: string): Promise<boolean> {
  const res = await git(cwd, ["rev-list", "--merges", "--max-count=1", `${from}..${to}`]);
  return res.code === 0 && res.stdout.trim() === "";
}
