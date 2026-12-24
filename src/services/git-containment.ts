// Whether a commit's changes are already on the default branch, read from a
// local clone (served by /internal/git-contained on a remote agent). DB-less
// and never throws.
import { GIT_STRICT_HISTORY, GIT_STRICT_HISTORY_ENV } from "./git-env.js";
import { resolveDefaultBaseRefWithFetch } from "./git-refs.js";
import { runGit } from "./git-run.js";
import { isGitRepo } from "./git-status.js";
import { isSafeAbsolutePath } from "./safe-path.js";

const GIT_TIMEOUT_MS = 30_000;
const FULL_SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const REMOTE_PREFIX = "origin/";

export interface CommitContainment {
  /** Merging the commit into the default branch would change nothing. */
  contained: boolean;
  /** The default branch compared against; null when none could be freshly read. */
  branch: string | null;
}

const UNKNOWN: CommitContainment = { contained: false, branch: null };

/**
 * `contained` is true only when `git merge-tree --write-tree` of `sha` into the
 * freshly fetched default branch exits cleanly and yields that branch's own
 * tree. A failed fetch, a conflict, a missing commit or a git too old for
 * `--write-tree` all read as not contained.
 */
export async function readCommitContainment(cwd: string, sha: string): Promise<CommitContainment> {
  if (!isSafeAbsolutePath(cwd) || !FULL_SHA.test(sha) || !isGitRepo(cwd)) return UNKNOWN;
  const git = (args: string[]) =>
    runGit({
      cwd,
      args,
      globalArgs: GIT_STRICT_HISTORY,
      extraEnv: GIT_STRICT_HISTORY_ENV,
      timeoutMs: GIT_TIMEOUT_MS,
    });
  const base = await resolveDefaultBaseRefWithFetch(cwd);
  if (!base.fetched || !base.ref.startsWith(REMOTE_PREFIX)) return UNKNOWN;
  const branch = base.ref.slice(REMOTE_PREFIX.length);
  const ref = `refs/remotes/${base.ref}`;
  const [tree, merged] = await Promise.all([
    git(["rev-parse", "--verify", "--quiet", `${ref}^{tree}`]),
    git(["merge-tree", "--write-tree", ref, sha]),
  ]);
  const baseTree = tree.code === 0 ? tree.stdout.trim() : "";
  const contained =
    baseTree !== "" && merged.code === 0 && merged.stdout.split("\n")[0]?.trim() === baseTree;
  return { contained, branch };
}
