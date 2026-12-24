// Would a branch tip merge cleanly into the base (#4352)? Uses
// `git merge-tree --write-tree`, which touches neither the index nor the
// worktree. Imports git only: the remote agent runs this too.
import { GIT_STRICT_HISTORY, GIT_STRICT_HISTORY_ENV } from "./git-env.js";
import { resolveCommitSha, resolveDefaultBaseRefWithFetch } from "./git-refs.js";
import { runGit } from "./git-run.js";
import { isSafeAbsolutePath } from "./safe-path.js";

/** `unknown` covers everything git could not answer, and never blocks a caller. */
export type BaseMergeCheck =
  | { state: "clean" }
  | { state: "conflicts"; baseRef: string; paths: string[] }
  | { state: "unknown" };

const UNKNOWN: BaseMergeCheck = { state: "unknown" };
const MERGE_TIMEOUT_MS = 30_000;
const FULL_COMMIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * Whether `headSha` merges cleanly into the default-branch tip `base` names.
 * The caller has already fetched. Exit 0 is clean, 1 is conflicts; any other
 * exit (including a git too old for `--write-tree`) is `unknown`.
 */
export async function headMergesIntoFetchedBase(
  cwd: string,
  headSha: string,
  base: { ref: string; fetched: boolean },
): Promise<BaseMergeCheck> {
  const head = headSha.toLowerCase();
  if (!isSafeAbsolutePath(cwd) || !FULL_COMMIT_SHA.test(head)) return UNKNOWN;
  if (!base.fetched || base.ref === "HEAD") return UNKNOWN;
  const baseSha = await resolveCommitSha(cwd, base.ref);
  if (!baseSha) return UNKNOWN;
  const out = await runGit({
    cwd,
    args: [
      "--git-dir=.git",
      "merge-tree",
      "--write-tree",
      "--name-only",
      "-z",
      baseSha.toLowerCase(),
      head,
    ],
    globalArgs: GIT_STRICT_HISTORY,
    extraEnv: GIT_STRICT_HISTORY_ENV,
    timeoutMs: MERGE_TIMEOUT_MS,
    capture: "stdout",
  });
  if (out.spawnError || out.timedOut) return UNKNOWN;
  if (out.code === 0) return { state: "clean" };
  if (out.code !== 1) return UNKNOWN;
  // `-z`: the tree id, then each conflicted path, then an empty field before
  // the informational messages.
  const [tree, ...fields] = out.stdout.split("\0");
  if (!tree || !FULL_COMMIT_SHA.test(tree)) return UNKNOWN;
  const end = fields.indexOf("");
  const paths = [...new Set(end === -1 ? fields : fields.slice(0, end))];
  return { state: "conflicts", baseRef: base.ref, paths };
}

/** Fetch the default branch in `cwd`, then check `headSha` against its tip. */
export async function fetchedHeadMergesIntoBase(
  cwd: string,
  headSha: string,
): Promise<BaseMergeCheck> {
  if (!isSafeAbsolutePath(cwd)) return UNKNOWN;
  return headMergesIntoFetchedBase(cwd, headSha, await resolveDefaultBaseRefWithFetch(cwd));
}
