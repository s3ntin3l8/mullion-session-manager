// Has the base branch changed a file of this pull request since its checks ran?
// Without `strict` branch protection GitHub reads such a PR as `clean`, so two
// PRs that pass alone can break the base together. Asked of GitHub, not of a
// worktree (a `done` task has none any more), and only of GitHub's timestamps,
// never this server's clock.
import { actionsRunIdFromCheckUrl } from "./github.js";
import { githubGraphQL } from "./github-graphql.js";
import { githubRequest } from "./github-request.js";

// The REST compare lists at most this many files.
const COMPARE_FILE_LIMIT = 300;
const MARKDOWN = /\.(md|markdown)$/i;

export type BaseChanges =
  { state: "current" } | { state: "stale"; files: string[] } | { state: "unknown" };

interface Compare {
  base_commit: { sha: string };
  merge_base_commit: { sha: string };
  files?: Array<{ filename: string; previous_filename?: string }>;
}

interface BaseCommit {
  sha: string;
  commit: { committer: { date: string } | null };
  parents: Array<{ sha: string }>;
}

export interface BaseChangesQuery {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  baseRef: string;
  /** For the compare and commit reads. */
  token: string;
  /** For the check rollup and workflow runs: the write token has no `actions`. */
  checksToken: string;
}

interface Rollup {
  repository: {
    pullRequest: {
      commits: {
        nodes: Array<{
          commit: {
            oid: string;
            statusCheckRollup: {
              contexts: {
                pageInfo: { hasNextPage: boolean };
                nodes: Array<{ isRequired?: boolean; detailsUrl?: string | null }>;
              };
            } | null;
          };
        }>;
      };
    } | null;
  } | null;
}

/**
 * The creation time of the oldest workflow run behind a required check of the
 * head, or null when it cannot be read. A run's `created_at` survives a re-run,
 * which tests the same old merge commit again.
 */
async function readChecksRanAt(query: BaseChangesQuery): Promise<number | null> {
  const { owner, repo, prNumber, headSha } = query;
  try {
    const data = await githubGraphQL<Rollup>(
      query.checksToken,
      `query($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $number) {
            commits(last: 1) { nodes { commit { oid statusCheckRollup {
              contexts(first: 100) {
                pageInfo { hasNextPage }
                nodes { ... on CheckRun { isRequired(pullRequestNumber: $number) detailsUrl } }
              }
            } } } }
          }
        }
      }`,
      { owner, repo, number: prNumber },
    );
    const commit = data.repository?.pullRequest?.commits.nodes[0]?.commit;
    const contexts = commit?.statusCheckRollup?.contexts;
    if (commit?.oid !== headSha || !contexts || contexts.pageInfo.hasNextPage) return null;
    const required = new Set<number>();
    for (const node of contexts.nodes) {
      if (!node.isRequired) continue;
      const id = actionsRunIdFromCheckUrl(node.detailsUrl ?? undefined, { owner, repo });
      if (id !== undefined) required.add(id);
    }
    if (required.size === 0) return null;
    const { workflow_runs: runs } = await githubRequest<{
      workflow_runs: Array<{ id: number; created_at: string }>;
    }>(query.checksToken, owner, repo, "GET", `/actions/runs?head_sha=${headSha}&per_page=100`);
    const times = runs.filter((r) => required.has(r.id)).map((r) => Date.parse(r.created_at));
    // A required run missing from the list leaves the oldest one unknown.
    if (times.length !== required.size || times.some(Number.isNaN)) return null;
    return Math.min(...times);
  } catch {
    return null;
  }
}

/**
 * The base commit the checks already had: the newest first-parent commit
 * strictly before `ranAt` (the same second counts as untested), never older than the merge base, which is also the answer
 * when the time or the commit cannot be found.
 */
async function findTestedBase(
  query: BaseChangesQuery,
  ranAt: number | null,
  baseSha: string,
  mergeBaseSha: string,
): Promise<string> {
  if (ranAt === null) return mergeBaseSha;
  const commits = await githubRequest<BaseCommit[]>(
    query.token,
    query.owner,
    query.repo,
    "GET",
    `/commits?sha=${baseSha}&per_page=100`,
  );
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  let commit = bySha.get(baseSha);
  while (commit && commit.sha !== mergeBaseSha) {
    const date = Date.parse(commit.commit.committer?.date ?? "");
    if (date < ranAt) return commit.sha;
    commit = bySha.get(commit.parents[0]?.sha ?? "");
  }
  return mergeBaseSha;
}

const paths = (compare: Compare): Set<string> =>
  new Set(
    (compare.files ?? [])
      .flatMap((f) => [f.filename, f.previous_filename])
      .filter((p): p is string => p !== undefined && isCountedPath(p)),
  );

/** Whether a path counts for this check and for the hold before the push. */
export const isCountedPath = (file: string): boolean => !MARKDOWN.test(file);

/**
 * The counted files a pull request changes against its base, a rename as both
 * paths; `null` when they cannot be read. A truncated list holds what it has.
 */
export async function readPrChangedPaths(query: {
  owner: string;
  repo: string;
  token: string;
  baseRef: string;
  headSha: string;
}): Promise<Set<string> | null> {
  try {
    const compare = await githubRequest<Compare>(
      query.token,
      query.owner,
      query.repo,
      "GET",
      `/compare/${encodeURIComponent(query.baseRef)}...${query.headSha}?per_page=1`,
    );
    return compare.files ? paths(compare) : null;
  } catch {
    return null;
  }
}

/**
 * `current`, `stale` with the files both sides changed, or `unknown` (a failed
 * request, or a truncated file list with no match). Never throws.
 */
export async function readBaseChangesSinceChecks(query: BaseChangesQuery): Promise<BaseChanges> {
  const { token, owner, repo } = query;
  const compare = (from: string, to: string) =>
    githubRequest<Compare>(token, owner, repo, "GET", `/compare/${from}...${to}?per_page=1`);
  try {
    const pr = await compare(encodeURIComponent(query.baseRef), query.headSha);
    const baseSha = pr.base_commit.sha;
    const mergeBaseSha = pr.merge_base_commit.sha;
    // The head contains the base tip: nothing is newer than what it holds.
    if (mergeBaseSha === baseSha) return { state: "current" };
    if (!pr.files) return { state: "unknown" };
    const ranAt = await readChecksRanAt(query);
    const from = await findTestedBase(query, ranAt, baseSha, mergeBaseSha);
    if (from === baseSha) return { state: "current" };
    const base = await compare(from, baseSha);
    if (!base.files) return { state: "unknown" };
    const inBase = paths(base);
    const shared = [...paths(pr)].filter((p) => inBase.has(p)).sort();
    if (shared.length > 0) return { state: "stale", files: shared };
    const truncated = [pr.files, base.files].some((f) => f.length >= COMPARE_FILE_LIMIT);
    return { state: truncated ? "unknown" : "current" };
  } catch {
    return { state: "unknown" };
  }
}
