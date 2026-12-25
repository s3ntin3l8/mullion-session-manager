// Would merging a pull request into its current base change any file? Asked of
// GitHub, not of a worktree: a `done` task has none any more. The PR's own file
// list is not enough, since it is a diff against the merge base and still lists
// files that already landed.
import { githubRequest } from "./github-request.js";
import { getBranchHeadSha } from "./github-write.js";

// The REST compare lists at most this many files.
const COMPARE_FILE_LIMIT = 300;

export interface PrToCompare {
  state: "open" | "closed";
  headSha: string;
  baseRef: string;
  mergeable: boolean | null;
  mergeCommitSha?: string | null;
}

interface TreeEntry {
  path: string;
  mode: string;
  sha: string;
}

export interface MergeComparison {
  /** The number of files the merge would change, `0` when none. */
  files: number;
  /** The base branch head that was compared with: the count holds only for it. */
  baseSha: string;
}

/**
 * What merging `pr` would change, or `null` when GitHub's answers do not settle
 * it (still computing, truncated listing). Throws on a failed request. `files:
 * 0` is positive evidence, about `pr.headSha` against `baseSha`.
 */
export async function countFilesMergeWouldChange(
  token: string,
  owner: string,
  repo: string,
  pr: PrToCompare,
): Promise<MergeComparison | null> {
  const baseSha = await getBranchHeadSha(token, owner, repo, pr.baseRef);
  const compare = await githubRequest<{
    files?: Array<{ filename: string; previous_filename?: string }>;
  }>(token, owner, repo, "GET", `/compare/${baseSha}...${pr.headSha}`);
  if (!Array.isArray(compare.files)) return null;
  if (compare.files.length === 0) return { files: 0, baseSha };

  // A file the head changed since the merge base is left alone by a merge when
  // head and base now hold the same thing at its path (or neither has it).
  const tree = async (sha: string): Promise<Map<string, string> | null> => {
    const result = await githubRequest<{ truncated: boolean; tree: TreeEntry[] }>(
      token,
      owner,
      repo,
      "GET",
      `/git/trees/${sha}?recursive=1`,
    );
    if (result.truncated) return null;
    return new Map(result.tree.map((e) => [e.path, `${e.mode} ${e.sha}`]));
  };
  const [base, head] = await Promise.all([tree(baseSha), tree(pr.headSha)]);
  let differing: number | null = null;
  if (base && head) {
    differing = compare.files.filter((f) =>
      [f.filename, f.previous_filename].some((p) => p !== undefined && base.get(p) !== head.get(p)),
    ).length;
    if (differing === 0 && compare.files.length < COMPARE_FILE_LIMIT) return { files: 0, baseSha };
  }

  // The base may have moved on in a file it already took the change to, which
  // only an actual merge can tell: GitHub's test merge commit of this head into
  // this base. A conflicting PR has none, and is certainly not empty.
  if (pr.state === "open" && pr.mergeable === true && pr.mergeCommitSha) {
    const merge = await githubRequest<{
      parents: Array<{ sha: string }>;
      files?: unknown[];
    }>(token, owner, repo, "GET", `/commits/${pr.mergeCommitSha}`);
    const current = merge.parents[0]?.sha === baseSha && merge.parents[1]?.sha === pr.headSha;
    return current && Array.isArray(merge.files) ? { files: merge.files.length, baseSha } : null;
  }
  // Still computing: ask again later rather than report a count that may be wrong.
  if (pr.state === "open" && pr.mergeable === null) return null;
  return differing !== null && differing > 0 ? { files: differing, baseSha } : null;
}
