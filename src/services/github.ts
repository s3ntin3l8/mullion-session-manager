// Plain-fetch client for the GitHub REST API (issue #27) — no octokit or
// other GitHub SDK dependency, matching this repo's existing "no HTTP
// client library, just fetch" convention (see remote-host-client.ts).
// Runs only on the primary (it needs the decrypted token from
// github-integration.ts, which the caller — routes/projects.ts — passes in;
// this module never imports that service itself, keeping the two
// independently testable).

import { githubApiBase, githubApiFetch, GitHubApiError } from "./github-fetch.js";
import { conditionalGet } from "./github-conditional.js";
import { fetchAllPages } from "./github-pagination.js";
import { githubTokenIdentity } from "./github-token-identity.js";
import { forkPreviewBranch } from "../shared/constants.js";
import type {
  GitHubCiStatus,
  GitHubIssueOrPr,
  GitHubActionsRun,
  GitHubJob,
  GitHubPRsStatus,
  PROrWithChecks,
  ChecksRollupState,
} from "../shared/types.js";
import { derivePrPhase } from "./github-pr-phase.js";
export type {
  GitHubIssueOrPr,
  GitHubActionsRun,
  GitHubJob,
  GitHubStep,
  GitHubPRsStatus,
  PROrWithChecks,
  ChecksRollupState,
} from "../shared/types.js";
export { GitHubApiError };

// GitHub repo/owner naming constraints: alphanumeric + hyphens for owners
// (max 39 chars), plus underscores/periods for repos (max 100 chars).
// We validate these before using parsed git-remote data in URLs, to satisfy
// CodeQL's "file-data in outbound request" rule even though
// encodeURIComponent and the operator-set API base (api.github.com by default,
// see githubApiBase in github-fetch.ts) prevent injection.
const OWNER_RE = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,38}[a-zA-Z0-9])?$/;
const REPO_RE = /^[a-zA-Z0-9_.-]{1,100}$/;

// #701 — strict, anchored parse of GitHub's `parent_issue_url` (a
// remote-supplied string feeding a later outbound request — same
// "file/API data reaching a request" shape OWNER_RE/REPO_RE above guard
// against, for CodeQL's js/request-forgery). The owner/repo character
// classes below must stay in sync with OWNER_RE/REPO_RE; only the configured
// API base (githubApiBase(), api.github.com by default — a fake or mirror
// serves parent_issue_url on its own origin) and the
// /repos/{owner}/{repo}/issues/{n} path shape are new here. Anything that doesn't match this exactly is treated as "no
// parent" rather than partially parsed — see parseParentIssueUrl below.
const PARENT_ISSUE_PATH_RE =
  /^\/repos\/([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38}[a-zA-Z0-9])?)\/([a-zA-Z0-9_.-]{1,100})\/issues\/(\d{1,10})$/;

// Fetch-on-open + short TTL, not background polling — see the plan's
// "protect the 5000/hr budget" note. A project's Dock widget/panel re-fetches
// at most this often even if the user reopens it repeatedly.
const CACHE_TTL_MS = 60_000;
// A PR status entry is served stale (flagged) past CACHE_TTL_MS so the UI never
// blanks between polls, but not forever: if the poller stopped (integration
// off, token gone) an hours-old CI answer must not pass as current for
// callers like the Task Master reconciler.
const PRS_MAX_STALE_MS = 30 * 60_000;

// Aggregate read for the Dock widget's single CI dot — "in_progress" if any
// latest run hasn't completed yet, "failure" if any completed run didn't
// succeed, "success" only if every one did. `null` means no Actions data at
// all (disabled, no runs, or the lookup itself failed) — the dot/section
// just doesn't render for that case (routes/projects.ts's GET .../github
// still 200s; this is a feature-detect, not an error).
// The CI-status union lives in src/shared/types.ts: the frontend mirrors it
// by hand (frontend/src/api/types.ts), and this module is imported back by
// the PR-phase helper — declaring it here made the two import each other
// (issue #2414). Re-exported, so every existing importer keeps its path.
export type { GitHubCiStatus };

/** A head-commit check that is not a GitHub Actions run (third-party check run or commit status). */
export interface OtherCheck {
  name: string;
  state: "success" | "failure" | "pending" | "neutral";
  url: string | null;
  source: "check_run" | "status";
}

/** Recomputes `prPhase` from the PR's current CI + review fields, in place. */
export function applyPrPhase(pr: PROrWithChecks): void {
  pr.prPhase = derivePrPhase({
    ...pr,
    hasCommentedReview: (pr.reviewSummary?.commented.length ?? 0) > 0,
  });
}

export interface GitHubRepoStatus {
  repo: { owner: string; repo: string; htmlUrl: string };
  openIssues: number;
  openPRs: number;
  pulls: GitHubIssueOrPr[];
  issues: GitHubIssueOrPr[];
  // True when the repo has open issues but the `/issues` list returned none:
  // the token can see PRs but not issues (a GitHub App token minted without
  // the Issues permission), so the empty list must not read as "no issues".
  issuesHidden: boolean;
  actionsRuns: GitHubActionsRun[];
  ciStatus: GitHubCiStatus;
}

interface CacheEntry {
  ts: number;
  etag: string | null;
  data: GitHubRepoStatus;
}

// Keyed by "owner/repo" — module-level, shared across every project that
// happens to point at the same repo (e.g. two projects checked out from the
// same remote). Capped rather than truly unbounded (Hermes review, PR #39):
// a normal install's distinct-repo count is small, but nothing stops an
// unbounded number of distinct project cwds from being registered, so this
// still needs a ceiling on process memory. `Map` preserves insertion order,
// so evicting `cache.keys().next().value` evicts the oldest entry — a
// cheap approximate-LRU good enough for a 60s-TTL status cache, not a
// correctness-sensitive one.
export const MAX_CACHE_ENTRIES = 200;
const cache = new Map<string, CacheEntry>();

function cacheSet(key: string, entry: CacheEntry): void {
  if (!cache.has(key) && cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, entry);
}

/** Test-only introspection — mirrors clearAgentsCacheForTests's pattern
 * (agent-detect.ts) for a module-level cache. */
export function getCacheSizeForTests(): number {
  return cache.size;
}

interface GitHubIssueApiItem {
  number: number;
  title: string;
  html_url: string;
  user: { login: string } | null;
  author_association?: string;
  pull_request?: unknown;
  created_at?: string;
  // #667 — present on the plain issues-list response (verified live against
  // the API during planning, no extra Accept header or API version needed).
  // Only listLabeledIssues below reads it; getRepoStatus's own use of this
  // interface just carries the extra field through unread.
  issue_dependencies_summary?: { total_blocked_by?: number };
  // #701 — same free ride as issue_dependencies_summary above (verified live
  // against branchdam during planning, correcting an earlier — wrong —
  // claim that no such field exists; see issue #701's corrected body).
  // `null` on an issue with no parent, `undefined` only in practice on a
  // response shape this interface isn't used for (never actually absent on
  // the real issues-list response, but typed optional defensively).
  parent_issue_url?: string | null;
  sub_issues_summary?: { total?: number; completed?: number };
  // GitHub's issue status (a preview: Backlog, Todo, In progress, ...), on
  // the same free ride. Absent where the repo doesn't have it.
  status?: { category: string; name: string } | null;
}

interface GitHubRepoApiResponse {
  default_branch?: string;
  // Open issues AND open PRs combined — GitHub counts a PR as an issue here.
  open_issues_count?: number;
}

interface GitHubWorkflowRunApiItem {
  name: string | null;
  status: string;
  conclusion: string | null;
  html_url: string;
  head_sha: string;
}

// Exported for task-reconciler.ts's review-spawn CI gate (#738 follow-up) —
// same aggregation the Dock widget's repo-level CI dot and the per-PR status
// already use, reused rather than reimplemented for a task's own PR head.
//
// `approvalPending` is for the display paths (PR and repo CI dots): a run GitHub
// holds at `action_required` (a bot-opened PR, a first-time contributor)
// hasn't run yet and nothing has failed, so it reads as still pending. The
// default keeps the gate semantics the Task Master reconciler relies on.
export function computeCiStatus(
  runs: GitHubActionsRun[],
  opts: { approvalPending?: boolean } = {},
): GitHubCiStatus {
  if (runs.length === 0) return null;
  if (runs.some((r) => r.status !== "completed")) return "in_progress";
  // `skipped`/`cancelled` aren't a pass or a fail — excluding them from the
  // aggregate keeps a workflow someone disabled/skipped from painting the
  // dot red (Hermes review, PR #42). If every run is skipped/cancelled,
  // there's no real signal at all — same as no runs existing.
  const meaningful = runs.filter((r) => r.conclusion !== "skipped" && r.conclusion !== "cancelled");
  if (meaningful.length === 0) return null;
  if (opts.approvalPending) {
    // Held runs haven't run, so they're pending — unless something else
    // genuinely failed, which still wins.
    const real = meaningful.filter((r) => r.conclusion !== "action_required");
    if (real.some((r) => r.conclusion !== "success")) return "failure";
    return real.length < meaningful.length ? "in_progress" : "success";
  }
  return meaningful.every((r) => r.conclusion === "success") ? "success" : "failure";
}

/** Maps GitHub's `StatusState` / `CheckConclusionState` / `CheckStatusState` onto three buckets. */
export function normalizeRollupState(state: string | null | undefined): ChecksRollupState {
  switch (state) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return null;
  }
}

/**
 * Folds the head commit's check rollup (which includes non-Actions checks)
 * into the Actions-only CI status: a failure anywhere wins, then anything
 * still running, then success. With no rollup the Actions answer stands.
 */
export function combineCiStatus(
  actions: GitHubCiStatus,
  rollup: ChecksRollupState | undefined,
): GitHubCiStatus {
  if (!rollup) return actions;
  if (actions === "failure" || rollup === "failure") return "failure";
  if (actions === "in_progress" || rollup === "pending") return "in_progress";
  return "success";
}

/**
 * Whether a cached CI answer can't describe the head commit's rollup as it is
 * now. The rollup counts the Actions runs too, so a rollup that is red or
 * still running while the cached answer says otherwise (or green while it
 * says a run is still going) means that answer was read at another moment —
 * typically the poller looking at a fresh push before Actions had created any
 * runs, then holding that empty answer for the same head. A null rollup says
 * nothing.
 *
 * Erring towards "contradicts" only costs one more runs lookup: a non-Actions
 * check (codecov) failing or pending on its own also lands here.
 */
export function ciContradictsRollup(
  ci: GitHubCiStatus,
  rollup: ChecksRollupState | undefined,
): boolean {
  if (!rollup) return false;
  if (rollup === "failure") return ci !== "failure";
  if (rollup === "pending") return ci !== "in_progress";
  return ci === "failure" || ci === "in_progress";
}

/**
 * Keeps the rollup contexts that are not GitHub Actions runs. A check run
 * whose app is `github-actions` is already in `actionsRuns`.
 */
export function parseOtherChecks(
  nodes: Array<{
    __typename?: string;
    name?: string;
    status?: string;
    conclusion?: string | null;
    detailsUrl?: string | null;
    checkSuite?: { app?: { slug?: string | null } | null } | null;
    context?: string;
    state?: string;
    targetUrl?: string | null;
  } | null>,
): OtherCheck[] {
  const out: OtherCheck[] = [];
  for (const n of nodes) {
    if (!n) continue;
    if (n.__typename === "CheckRun") {
      if (n.checkSuite?.app?.slug === "github-actions") continue;
      let state: OtherCheck["state"];
      if (n.status !== "COMPLETED") state = "pending";
      else if (n.conclusion === "SUCCESS") state = "success";
      else if (n.conclusion === "NEUTRAL" || n.conclusion === "SKIPPED") state = "neutral";
      else state = "failure";
      out.push({ name: n.name ?? "check", state, url: n.detailsUrl ?? null, source: "check_run" });
    } else if (n.__typename === "StatusContext") {
      const r = normalizeRollupState(n.state);
      out.push({
        name: n.context ?? "status",
        state: r ?? "neutral",
        url: n.targetUrl ?? null,
        source: "status",
      });
    }
  }
  return out;
}

/** The latest run per workflow name in a runs-list response. */
function latestRunsByName(body: unknown): GitHubActionsRun[] {
  const seen = new Set<string>();
  const latest: GitHubActionsRun[] = [];
  // GitHub returns these ordered most-recent-first, so the first time a given
  // name is seen is already its latest run.
  const data = body as { workflow_runs?: GitHubWorkflowRunApiItem[] };
  for (const run of data.workflow_runs ?? []) {
    const name = run.name ?? "workflow";
    if (seen.has(name)) continue;
    seen.add(name);
    latest.push({
      name,
      status: run.status,
      conclusion: run.conclusion,
      htmlUrl: run.html_url,
      headSha: run.head_sha,
    });
  }
  return latest;
}

/**
 * Best-effort latest-run-per-workflow lookup for the default branch —
 * never throws: Actions being disabled, a repo with no runs yet, or the
 * lookup itself failing all degrade to `[]` (feature-detect, not an
 * error — routes/projects.ts's GET .../github still 200s either way).
 * Two extra requests beyond the issues/PRs call above (repo info, for
 * `default_branch`; then the runs list itself) — acceptable since both
 * ride the same CACHE_TTL_MS as everything else in getRepoStatus.
 *
 * Latest run is kept per distinct `name` (the workflow's display name) —
 * an approximation, not a true per-workflow-id dedup, but matches the
 * plan's "latest run per workflow" scope without an extra lookup to
 * resolve workflow ids.
 */
async function fetchActionsRuns(
  token: string,
  owner: string,
  repo: string,
): Promise<GitHubActionsRun[]> {
  return (await fetchRepoInfoAndRuns(token, owner, repo)).runs;
}

/**
 * `fetchActionsRuns`'s body, also surfacing the repo-info call's
 * `open_issues_count` (issues + PRs combined) — the call is already made for
 * `default_branch`, so the count costs nothing extra. `openIssuesAndPrs` is
 * `null` when the repo-info lookup failed. Never throws.
 */
async function fetchRepoInfoAndRuns(
  token: string,
  owner: string,
  repo: string,
): Promise<{ runs: GitHubActionsRun[]; openIssuesAndPrs: number | null }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  let openIssuesAndPrs: number | null = null;

  try {
    const repoRes = await githubApiFetch(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      { headers },
    );
    if (!repoRes.ok) return { runs: [], openIssuesAndPrs };
    const repoData = (await repoRes.json()) as GitHubRepoApiResponse;
    openIssuesAndPrs = repoData.open_issues_count ?? null;
    const defaultBranch = repoData.default_branch;
    if (!defaultBranch) return { runs: [], openIssuesAndPrs };

    // 100 is GitHub's own max per_page — a repo with more than 100 distinct
    // workflow names on its default branch would still undercount here, but
    // that's an extreme case; 20 (the prior value) risked missing workflows
    // in an ordinary monorepo with more than a handful of them (Hermes
    // review, PR #42).
    const runs = await conditionalGet(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?branch=${encodeURIComponent(defaultBranch)}&per_page=100`,
      latestRunsByName,
    );
    // Copied: the stored array is shared with the poller and must not be mutated.
    return { runs: runs.ok ? runs.data.map((r) => ({ ...r })) : [], openIssuesAndPrs };
  } catch {
    return { runs: [], openIssuesAndPrs };
  }
}

// Default-branch CI for the right-sidebar rail badge. Computed by the
// background poller (github-pr-poller.ts) and read warm by
// /api/projects/git-refs, so the always-visible badge never costs a request
// of its own. Not TTL-dropped on a poll interval's schedule like the PR cache
// (the quiet poll interval can exceed CACHE_TTL_MS, and a vanishing badge
// would read as "CI is fine"); a generous max-age just stops a repo that left
// the poll set from showing a stale red forever.
const DEFAULT_BRANCH_CI_MAX_AGE_MS = 15 * 60_000;

interface DefaultBranchCiEntry {
  ts: number;
  status: GitHubCiStatus;
}

const defaultBranchCiCache = new Map<string, DefaultBranchCiEntry>();

const DEFAULT_BRANCH_NAME_TTL_MS = 60 * 60_000;
// `runsMissing`: the runs lookup answered 404 for this name even right after it
// was read, so another 404 is no reason to read it again before it expires.
const defaultBranchNameCache = new Map<
  string,
  { ts: number; branch: string; runsMissing?: boolean }
>();

export function clearDefaultBranchNameCacheForTests(): void {
  defaultBranchNameCache.clear();
}

/**
 * The poller's own default-branch runs lookup: the branch name is cached for an
 * hour (and re-read early if the runs lookup 404s), and the runs list is a
 * conditional request. Never throws; any failure is `[]`.
 */
async function fetchDefaultBranchRuns(
  token: string,
  owner: string,
  repo: string,
): Promise<GitHubActionsRun[]> {
  const key = `${githubTokenIdentity(token)} ${owner}/${repo}`;
  try {
    for (;;) {
      const cached = defaultBranchNameCache.get(key);
      const fresh = cached && Date.now() - cached.ts < DEFAULT_BRANCH_NAME_TTL_MS;
      const branch = fresh ? cached.branch : await getDefaultBranch(token, owner, repo);
      if (!fresh) {
        defaultBranchNameCache.delete(key);
        if (defaultBranchNameCache.size >= MAX_CACHE_ENTRIES) {
          const oldestKey = defaultBranchNameCache.keys().next().value;
          if (oldestKey !== undefined) defaultBranchNameCache.delete(oldestKey);
        }
        defaultBranchNameCache.set(key, { ts: Date.now(), branch });
      }
      const result = await conditionalGet(
        token,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=100`,
        latestRunsByName,
      );
      const entry = defaultBranchNameCache.get(key);
      if (result.ok) {
        if (entry) entry.runsMissing = false;
        return result.data;
      }
      if (result.status !== 404) return [];
      // A name read just now is not out of date: keep it.
      if (!fresh) {
        if (entry) entry.runsMissing = true;
        return [];
      }
      if (cached.runsMissing) return [];
      // A 404 for a remembered name: forget it and ask once more.
      defaultBranchNameCache.delete(key);
    }
  } catch {
    return [];
  }
}

/**
 * Re-reads the default branch's CI and caches it; called by the background
 * poller. fetchDefaultBranchRuns degrades every failure (rate limit, network
 * blip) to `[]`, which is indistinguishable from "no CI" — so a `null` result
 * never overwrites a known status, or one failed tick would clear a red badge. A
 * repo that genuinely lost its CI just ages out via the max-age instead.
 */
export async function refreshDefaultBranchCi(
  token: string,
  owner: string,
  repo: string,
): Promise<void> {
  validateGitHubRepoRef(owner, repo);
  const status = computeCiStatus(await fetchDefaultBranchRuns(token, owner, repo), {
    approvalPending: true,
  });
  if (status === null && getCachedDefaultBranchCi(owner, repo)) return;
  setDefaultBranchCi(owner, repo, status);
}

// How often the poller currently refreshes each repo, so the caches below can
// judge an entry's age against it rather than against a fixed number.
const repoPollIntervals = new Map<string, number>();
// Room for the refresh itself, so an entry isn't flagged while its successor is
// being fetched.
const STALE_GRACE_MS = 10_000;

function repoKeyFor(owner: string, repo: string): string {
  return `${owner}/${repo}`.toLowerCase();
}

export function setRepoPollInterval(owner: string, repo: string, intervalMs: number): void {
  const key = repoKeyFor(owner, repo);
  if (!repoPollIntervals.has(key) && repoPollIntervals.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = repoPollIntervals.keys().next().value;
    if (oldestKey !== undefined) repoPollIntervals.delete(oldestKey);
  }
  repoPollIntervals.set(key, intervalMs);
}

/** Never drop an entry the poller is still due to replace. */
function maxAgeFor(owner: string, repo: string, floorMs: number): number {
  return Math.max(floorMs, 3 * (repoPollIntervals.get(repoKeyFor(owner, repo)) ?? 0));
}

/** Writes the default-branch CI aggregate; called by the background poller. */
export function setDefaultBranchCi(owner: string, repo: string, status: GitHubCiStatus): void {
  const key = repoKeyFor(owner, repo);
  if (!defaultBranchCiCache.has(key) && defaultBranchCiCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = defaultBranchCiCache.keys().next().value;
    if (oldestKey !== undefined) defaultBranchCiCache.delete(oldestKey);
  }
  defaultBranchCiCache.set(key, { ts: Date.now(), status });
}

/**
 * Warm-cache read. `undefined` means "not polled yet / too old" (the caller
 * should leave whatever the client already has), distinct from `null` ("polled,
 * no CI signal").
 */
export function getCachedDefaultBranchCi(owner: string, repo: string): GitHubCiStatus | undefined {
  const key = repoKeyFor(owner, repo);
  const entry = defaultBranchCiCache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.ts > maxAgeFor(owner, repo, DEFAULT_BRANCH_CI_MAX_AGE_MS)) {
    defaultBranchCiCache.delete(key);
    return undefined;
  }
  return entry.status;
}

/**
 * The authoritative issue count is the repo's `open_issues_count` minus the
 * open PRs (GitHub counts a PR as an issue there), not the length of the
 * `/issues` list: that list is capped at one page shared with PRs, and a
 * token without the Issues permission gets only PRs back. Falls back to the
 * list length when the count is unavailable — and, if that left no issues
 * but PR entries did come back (the signature of an Issues-less token), flags
 * `issuesHidden` rather than assert "No open issues" it can't verify.
 */
function countOpenIssues(
  listed: GitHubIssueOrPr[],
  openPRs: number,
  openIssuesAndPrs: number | null,
  listFull: boolean,
): { openIssues: number; issuesHidden: boolean } {
  // A full page means `openPRs` (and the issues list) are capped, so the
  // subtraction would be wrong and an empty issue list proves nothing — fall
  // back to what was listed and never claim the issues are hidden.
  if (listFull) return { openIssues: listed.length, issuesHidden: false };
  if (openIssuesAndPrs === null) {
    // Repo-info lookup failed (e.g. a secondary rate limit): the count is
    // unknown, so an empty issue list next to listed PRs can't be trusted.
    return { openIssues: listed.length, issuesHidden: listed.length === 0 && openPRs > 0 };
  }
  const openIssues = Math.max(openIssuesAndPrs - openPRs, listed.length);
  return { openIssues, issuesHidden: listed.length === 0 && openIssues > 0 };
}

/**
 * Fetches open issues *and* PRs for a repo in a single call — GitHub's
 * `/issues` endpoint returns both (a PR is also an "issue"; entries with a
 * `pull_request` field are PRs) — rather than one call each to `/issues`
 * and `/pulls`, halving the quota cost for the same data. `repo.htmlUrl` is
 * constructed directly (no separate `GET /repos/{owner}/{repo}` call needed
 * just for a URL we can already compute).
 *
 * Capped at the first 100 open items (one page) — a repo with more open
 * issues+PRs combined than that undercounts here; not paginated further,
 * since this feeds a glance-and-a-short-list UI, not an exhaustive report.
 *
 * Uses the cached response (an ETag conditional request, or the cache
 * outright within CACHE_TTL_MS) when possible — a 304 doesn't count against
 * the token's rate limit.
 *
 * Also fetches the default branch's latest Actions run per workflow (issue
 * #27 phase 5, `fetchActionsRuns` below) — best-effort, never fails this
 * call: a repo with Actions disabled or no runs just gets `actionsRuns: []`
 * / `ciStatus: null`.
 */
export async function getRepoStatus(
  token: string,
  owner: string,
  repo: string,
  // Token for the `/issues` list only — an App token minted without the
  // Issues permission gets PRs back and no issues. Defaults to `token`.
  issuesToken: string = token,
): Promise<GitHubRepoStatus> {
  const key = `${owner}/${repo}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.data;
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${issuesToken}`,
  };
  if (cached?.etag) headers["If-None-Match"] = cached.etag;

  const res = await githubApiFetch(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=open&per_page=100`,
    { headers },
  );

  if (res.status === 304 && cached) {
    // The issues/PRs list is unchanged, but the default branch's CI is a
    // separate lookup that moves on its own — returning the cached entry
    // as-is here froze `ciStatus` for as long as nobody opened or closed an
    // issue. Re-fetch just the runs.
    const actionsRuns = await fetchActionsRuns(token, owner, repo);
    cached.data = {
      ...cached.data,
      actionsRuns,
      ciStatus: computeCiStatus(actionsRuns, { approvalPending: true }),
    };
    cached.ts = Date.now();
    return cached.data;
  }
  if (!res.ok) {
    throw new GitHubApiError(`GitHub API error for ${key} (HTTP ${res.status})`, res.status);
  }

  const items = (await res.json()) as GitHubIssueApiItem[];
  const pulls: GitHubIssueOrPr[] = [];
  const issues: GitHubIssueOrPr[] = [];
  for (const item of items) {
    const entry: GitHubIssueOrPr = {
      number: item.number,
      title: item.title,
      htmlUrl: item.html_url,
      author: item.user?.login ?? null,
    };
    (item.pull_request ? pulls : issues).push(entry);
  }

  const { runs: actionsRuns, openIssuesAndPrs } = await fetchRepoInfoAndRuns(token, owner, repo);

  const data: GitHubRepoStatus = {
    repo: { owner, repo, htmlUrl: `https://github.com/${owner}/${repo}` },
    ...countOpenIssues(issues, pulls.length, openIssuesAndPrs, items.length >= 100),
    openPRs: pulls.length,
    pulls,
    issues,
    actionsRuns,
    ciStatus: computeCiStatus(actionsRuns, { approvalPending: true }),
  };
  cacheSet(key, { ts: Date.now(), etag: res.headers.get("etag"), data });
  return data;
}

// ────────────────────────────────────────────────────────────────────────────
// Task watcher (Phase 2.5 Thin Slice, issue #214) — a separate, unpaginated,
// uncached fetch (deliberately not folded into getRepoStatus's ETag-cached
// call above): the task watcher's own poll cadence is independently
// configurable (MULLION_TASK_POLL_INTERVAL), and GitHub's `/issues` endpoint
// only supports filtering by ONE label per request, so this always targets
// exactly the configured task label rather than every open issue.

// Page caps of the two exhaustive reads below, each page holding 100 raw items.
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

export interface TaskIssue {
  number: number;
  title: string;
  body: string | null;
  htmlUrl: string;
  // Who opened the issue and their relationship to the repo — task-trust.ts
  // gates ingest on these. Optional only so a payload missing them can be
  // represented; an absent association is treated as untrusted.
  authorLogin?: string | null;
  authorAssociation?: string;
  // GitHub's `created_at`; poll-sourced only (task-follow-up.ts).
  createdAt?: string;
  // #667 — GitHub's `issue_dependencies_summary.total_blocked_by`, when the
  // response carried it. `undefined` (not `0`) when absent — a webhook-built
  // TaskIssue (routes/webhooks.ts, which has no summary to read) omits this
  // field entirely rather than coercing to 0, so upsertIssueTask can tell
  // "known zero" from "unknown" and never resets a stored count. See
  // task-watcher.ts's upsertIssueTask and task-dependencies.ts's
  // dependencyGate.
  dependencyCount?: number;
  // #701 — GitHub sub-issue hierarchy. THREE-state, same reasoning as
  // dependencyCount above but in the opposite direction: `undefined` means
  // unknown (a webhook-built TaskIssue has no summary to read and must not
  // clear a previously-known parent), `null` means known-to-have-no-parent,
  // and an object means it has one. The undefined/null split is load-bearing
  // here in a way dependencyCount's isn't — a parent can legitimately be
  // REMOVED, so a poll-sourced `null` has to actively clear the stored
  // column, not just leave it alone. See task-watcher.ts's upsertIssueTask.
  parent?: { repo: string; number: number } | null;
  // Also free on the same response (item.sub_issues_summary). Present only
  // when the poll sourced this TaskIssue; a webhook-built one omits it,
  // same as dependencyCount.
  subIssues?: { total: number; completed: number };
  // GitHub's issue status (task-issue-status.ts). `null`: the issue has no
  // status yet. `undefined`: the response didn't carry the field at all.
  planningStatus?: { category: string; name: string } | null;
}

/**
 * Strict, anchored parse of GitHub's `parent_issue_url` — see
 * PARENT_ISSUE_PATH_RE's own comment. Anything that doesn't match exactly
 * (wrong host, malformed path, a future URL shape) is treated as "no
 * parent" rather than partially parsed. `repo` here is "owner/repo" (the
 * schema's `parentIssueRepo` column is that combined slug, since the parent
 * can live in a different repo than the child's own project) — not just
 * the repo name.
 */
export function parseParentIssueUrl(
  url: string | null | undefined,
): { repo: string; number: number } | null {
  if (!url) return null;
  const base = githubApiBase();
  if (!url.startsWith(base)) return null;
  const match = PARENT_ISSUE_PATH_RE.exec(url.slice(base.length));
  if (!match) return null;
  const [, owner, repo, numberStr] = match;
  return { repo: `${owner}/${repo}`, number: Number(numberStr) };
}

/**
 * Fetches open issues carrying `label` — server-side label filtering via
 * GitHub's own `labels` query param cuts the response down to just that
 * label, but a PR can carry any label a normal issue can, so the same
 * `pull_request`-field filter getRepoStatus uses above still applies here.
 * Reads every page up to MAX_PAGES and calls `onCapped` when it stops there;
 * a failed page fails the whole read. Never cached: the task watcher's own
 * poll interval is the only throttle.
 */
export async function listLabeledIssues(
  token: string,
  owner: string,
  repo: string,
  label: string,
  onCapped?: () => void,
): Promise<TaskIssue[]> {
  // owner/repo originate from parseGitRemote's read of .git/config — same
  // "file data reaching an outbound request" shape fetchOpenPRs/
  // fetchRunsForHead below already guard against with this same call
  // (CodeQL's js/request-forgery query flags it otherwise).
  validateGitHubRepoRef(owner, repo);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };

  const items = await fetchAllPages(
    async (page) => {
      const res = await githubApiFetch(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=${PAGE_SIZE}&page=${page}`,
        { headers },
      );
      if (!res.ok) {
        throw new GitHubApiError(
          `GitHub API error for ${owner}/${repo} labeled issues (HTTP ${res.status})`,
          res.status,
        );
      }
      return (await res.json()) as (GitHubIssueApiItem & { body?: string | null })[];
    },
    { maxPages: MAX_PAGES, pageSize: PAGE_SIZE },
  );
  if (items.length >= MAX_PAGES * PAGE_SIZE) onCapped?.();
  return items
    .filter((item) => !item.pull_request)
    .map((item) => ({
      number: item.number,
      title: item.title,
      body: item.body ?? null,
      htmlUrl: item.html_url,
      authorLogin: item.user?.login ?? null,
      authorAssociation: item.author_association,
      createdAt: item.created_at,
      dependencyCount: item.issue_dependencies_summary?.total_blocked_by,
      // #701 — parent_issue_url is `null` for an issue with no parent (not
      // absent), so this always resolves to a definite value on a real
      // response — parseParentIssueUrl's `undefined` handling only matters
      // for a webhook-built item that omits the field entirely.
      parent: parseParentIssueUrl(item.parent_issue_url),
      subIssues:
        item.sub_issues_summary?.total !== undefined &&
        item.sub_issues_summary.completed !== undefined
          ? { total: item.sub_issues_summary.total, completed: item.sub_issues_summary.completed }
          : undefined,
      planningStatus:
        item.status === undefined
          ? undefined
          : item.status && { category: item.status.category, name: item.status.name },
    }));
}

// #939/#1016 — worker-prompt context (task-issue-context.ts). A worker's
// initial prompt today is exactly `${title}\n\n${body}` (task-prompt.ts's
// taskSpec) — these two reads are what let it also see the issue's own
// comment thread and, for a child of a tracking epic, the parent's own
// spec+comments. Deliberately separate, uncached one-off GET calls (not
// folded into listLabeledIssues' list response, which carries neither) —
// these only run once per worker SPAWN, not once per 60s poll sweep, so the
// extra request volume is negligible next to the ingest sweep's own budget.

export interface GitHubIssueComment {
  author: string | null;
  authorAssociation?: string;
  body: string;
  createdAt: string;
}

/**
 * Last `perPage` comments on an issue, newest-last (oldest-first within the
 * returned window) — matches the order a human reading the thread top-to-
 * bottom would see, and the order task-prompt.ts's own rendering expects.
 * GitHub's list-comments endpoint has no "give me the last N" mode, so this
 * asks for `direction=desc` (newest first) then reverses client-side, rather
 * than requesting `direction=asc` and hoping `perPage` happens to cover the
 * whole thread — a long thread (#939's own epic explicitly said "see each
 * issue's comments for results") would otherwise silently return only the
 * OLDEST N, which is usually the least relevant part for a worker context.
 */
export async function listIssueComments(
  token: string,
  owner: string,
  repo: string,
  issueNumber: number,
  perPage: number,
  page = 1,
): Promise<GitHubIssueComment[]> {
  validateGitHubRepoRef(owner, repo);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };

  const res = await githubApiFetch(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments?per_page=${perPage}&page=${page}&sort=created&direction=desc`,
    { headers },
  );

  if (!res.ok) {
    throw new GitHubApiError(
      `GitHub API error for ${owner}/${repo}#${issueNumber} comments (HTTP ${res.status})`,
      res.status,
    );
  }

  const items = (await res.json()) as {
    user: { login: string } | null;
    author_association?: string;
    body?: string | null;
    created_at: string;
  }[];
  return items
    .map((item) => ({
      author: item.user?.login ?? null,
      authorAssociation: item.author_association,
      body: item.body ?? "",
      createdAt: item.created_at,
    }))
    .reverse();
}

export interface GitHubIssueSummary {
  number: number;
  title: string;
  body: string | null;
  authorLogin?: string | null;
  authorAssociation?: string;
}

/** A single issue's title+body — used to resolve a parent tracking issue's
 * own spec, which (unlike a child's `parent_issue_url`/`sub_issues_summary`)
 * doesn't ride any list response the child's own ingest already reads. */
export async function getIssue(
  token: string,
  owner: string,
  repo: string,
  issueNumber: number,
): Promise<GitHubIssueSummary> {
  validateGitHubRepoRef(owner, repo);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };

  const res = await githubApiFetch(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`,
    { headers },
  );

  if (!res.ok) {
    throw new GitHubApiError(
      `GitHub API error for ${owner}/${repo}#${issueNumber} (HTTP ${res.status})`,
      res.status,
    );
  }

  const item = (await res.json()) as {
    number: number;
    title: string;
    body?: string | null;
    user?: { login: string } | null;
    author_association?: string;
  };
  return {
    number: item.number,
    title: item.title,
    body: item.body ?? null,
    authorLogin: item.user?.login ?? null,
    authorAssociation: item.author_association,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Per-PR CI status (issue #102) — server-side poller writes to this cache,
// the /github/prs endpoint reads from it.

interface GitHubPullApiItem {
  number: number;
  title: string;
  html_url: string;
  user: { login: string } | null;
  head: { sha: string; ref: string; repo?: { full_name: string } | null };
  base: { ref: string };
  draft?: boolean;
  updated_at?: string;
}

interface PRsCacheEntry {
  ts: number;
  data: GitHubPRsStatus;
}

const prsCache = new Map<string, PRsCacheEntry>();

function prsCacheSet(key: string, entry: PRsCacheEntry): void {
  if (!prsCache.has(key) && prsCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = prsCache.keys().next().value;
    if (oldestKey !== undefined) prsCache.delete(oldestKey);
  }
  prsCache.set(key, entry);
}

export function validateGitHubRepoRef(owner: string, repo: string): void {
  if (!OWNER_RE.test(owner)) throw new GitHubApiError(`Invalid GitHub owner: ${owner}`, 400);
  if (!REPO_RE.test(repo)) throw new GitHubApiError(`Invalid GitHub repo name: ${repo}`, 400);
}

async function fetchOpenPRs(token: string, owner: string, repo: string): Promise<PROrWithChecks[]> {
  validateGitHubRepoRef(owner, repo);
  const res = await conditionalGet(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&per_page=100`,
    (body) => body as GitHubPullApiItem[],
  );

  if (!res.ok) {
    throw new GitHubApiError(`GitHub API error for PRs (HTTP ${res.status})`, res.status);
  }

  const items = res.data;
  const baseRepo = `${owner}/${repo}`.toLowerCase();
  return items.map((item) => {
    const headRepo = item.head.repo;
    const isFork = headRepo === null || (headRepo && headRepo.full_name.toLowerCase() !== baseRepo);
    const pr: PROrWithChecks = {
      number: item.number,
      title: item.title,
      htmlUrl: item.html_url,
      author: item.user?.login ?? null,
      headSha: item.head.sha,
      headBranch: item.head.ref,
      ...(isFork && { previewBranch: forkPreviewBranch(item.number) }),
      baseBranch: item.base.ref,
      ciStatus: null,
      actionsRuns: [],
      isDraft: item.draft === true,
      updatedAt: item.updated_at ?? null,
      reviewDecision: null,
      mergeable: null,
      mergeStateStatus: null,
      reviewers: [],
      requestedReviewers: [],
      unresolvedThreads: null,
      commentCount: null,
      reviewStateKnown: false,
      ciFetched: false,
      prPhase: "unknown",
    };
    applyPrPhase(pr);
    return pr;
  });
}

// #744 — the release-please routes need the repo's default branch (both to
// filter the open release PR by `base` and as the dispatch `ref`) and must
// never assume `main`, the same reasoning `getPullRequestByNumber`'s
// `baseRef` field documents. `fetchActionsRuns` above already reads this
// same field internally but doesn't expose it; this is that read, exported.
// Unlike `fetchActionsRuns`'s degrade-to-`[]` posture, this throws
// GitHubApiError on failure — callers here need to distinguish "couldn't
// resolve the default branch" from "resolved it, there's just nothing
// there," which a silent `null` would collapse.
export async function getDefaultBranch(
  token: string,
  owner: string,
  repo: string,
): Promise<string> {
  validateGitHubRepoRef(owner, repo);
  const res = await githubApiFetch(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    {
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  if (!res.ok) {
    throw new GitHubApiError(`GitHub API error for repo info (HTTP ${res.status})`, res.status);
  }
  const data = (await res.json()) as GitHubRepoApiResponse;
  if (!data.default_branch) {
    throw new GitHubApiError("GitHub repo info did not include a default_branch", res.status);
  }
  return data.default_branch;
}

// Exported for task-reconciler.ts's review-spawn CI gate (#738 follow-up).
// Never throws (see the try/catch below) — a lookup failure degrades to `[]`
// the same way it already does for every other caller of this function,
// which `computeCiStatus([])` reads as `null` ("no signal"), not a failure
// the caller needs its own try/catch to handle.
export async function fetchRunsForHead(
  token: string,
  owner: string,
  repo: string,
  headSha: string,
): Promise<GitHubActionsRun[]> {
  return (await fetchRunsForHeadChecked(token, owner, repo, headSha)).runs;
}

/**
 * Same lookup as `fetchRunsForHead`, but says whether GitHub actually
 * answered: `ok: false` for a non-2xx response or a network failure (where
 * `runs` is `[]`), `ok: true` for a real answer — including a PR that simply
 * has no runs. Callers that must tell "no CI" from "couldn't ask" use this.
 */
export async function fetchRunsForHeadChecked(
  token: string,
  owner: string,
  repo: string,
  headSha: string,
): Promise<{ ok: boolean; runs: GitHubActionsRun[] }> {
  validateGitHubRepoRef(owner, repo);
  try {
    const res = await conditionalGet(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=100`,
      latestRunsByName,
    );
    if (!res.ok) return { ok: false, runs: [] };
    // A copy: the stored result is also what a later 304 returns.
    return { ok: true, runs: res.data.map((run) => ({ ...run })) };
  } catch {
    return { ok: false, runs: [] };
  }
}

export interface CheckRunResult {
  name: string;
  conclusion: string | null;
  /** The check's own one-line summary (`output.title`), e.g. codecov's "66.66% of diff hit (target 75.00%)". */
  detail?: string;
  /** Where to read the check's result (`details_url`) — a non-Actions check has no run URL anywhere else. */
  url?: string;
  /** #2904 — the check's own state: `queued` / `in_progress` / `waiting` / `completed`. A
   * check with no conclusion and a non-completed status is STILL PENDING — the state a
   * stuck non-Actions status (codecov's `codecov/patch`) sits in forever. */
  status?: string | null;
  /** #2904 — the app that produced the check (`github-actions` for an Actions job,
   * `codecov` for Codecov's). The one reliable way to tell an Actions check from a
   * status some other app posted: `details_url` alone cannot say it (CodeQL's URL
   * names `/runs/<id>`, not `/actions/runs/<id>`). */
  app?: string | null;
  /** #2904 — when the check started (ISO 8601). Null for a check that has not started
   * yet (queued, no runner). This is the "pending since" stamp a stuck status is
   * measured against. */
  startedAt?: string | null;
}

/**
 * A finished check run that did not pass. The rule is a denylist, not a list of
 * known-bad conclusions: anything other than `success`, `skipped`, `cancelled`
 * or `neutral` is red (so `failure`, `timed_out`, `action_required`, `stale`,
 * `startup_failure`, and whatever GitHub adds next). `null` is a check still
 * running, not red.
 * One definition for every "is this check red" question (title-lint self-heal,
 * the red-CI return to the worker), required or not.
 *
 * "Red" is NOT the same question as "does this check satisfy GitHub's merge
 * gate" — `cancelled` is in this list's safe set but does NOT satisfy that
 * gate. See {@link isPassingCheckConclusion} for the other question.
 */
export function isRedCheckConclusion(conclusion: string | null): boolean {
  return (
    conclusion !== null &&
    conclusion !== "success" &&
    conclusion !== "skipped" &&
    conclusion !== "cancelled" &&
    conclusion !== "neutral"
  );
}

/**
 * A check conclusion that satisfies GitHub's own merge gate.
 *
 * GitHub's required-status-check gate accepts `success`, `skipped` and
 * `neutral`: a skipped job does not prevent a merge even when it is
 * required, and a neutral result counts as a success for the checks that
 * depend on it. A `cancelled` conclusion is NOT one of them — a required
 * check must be successful, skipped or neutral, so a cancelled one holds the
 * merge until the job is re-run and passes. `null` (a check that has not
 * finished) is not passing either.
 *
 * This is deliberately NOT the negation of {@link isRedCheckConclusion}: a
 * cancelled check is not red — the red-check path must not send a worker
 * back for it — but it is not passing either. The two questions have
 * different answers, so they have different predicates: only the callers
 * that ask about the MERGE GATE (does this check let the PR merge?) use this
 * one.
 */
export function isPassingCheckConclusion(conclusion: string | null): boolean {
  return conclusion === "success" || conclusion === "skipped" || conclusion === "neutral";
}

/**
 * The latest check run per name, in the order GitHub returned them.
 *
 * A head can carry SEVERAL check runs of one name: a re-run of the same
 * workflow on the same SHA, or a second trigger on it. The superseded run
 * stays on the head next to the newer one — a cancelled attempt reads
 * `cancelled` — and GitHub's merge gate looks at the NEWEST run of each name
 * (a re-run that passes unblocks the merge even though the earlier attempt is
 * still listed). So a caller that asks the merge-gate question must not let a
 * superseded run speak for the head.
 *
 * GitHub returns a commit's check runs most-recent-first (their ids descend,
 * and the first run of a repeated name is the newer one — the same assumption
 * `fetchRunsForHeadChecked` makes for workflow runs), so the FIRST run of a
 * name is that name's latest run and the later ones are dropped.
 */
export function latestCheckRunsByName(checkRuns: readonly CheckRunResult[]): CheckRunResult[] {
  const seen = new Set<string>();
  const latest: CheckRunResult[] = [];
  for (const c of checkRuns) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    latest.push(c);
  }
  return latest;
}

/**
 * The Actions workflow run a check run belongs to, read from its `details_url`
 * (`https://github.com/o/r/actions/runs/<run>/job/<job>`). `undefined` for a
 * check from another app (codecov, ...) or another repository, whose URL names
 * no workflow run of THIS repo: there is nothing to re-run for it. Used to re-run the run that OWNS a red check
 * rather than the latest run of the same workflow name, which can be a newer
 * green one.
 */
export function actionsRunIdFromCheckUrl(
  url: string | undefined,
  repo: { owner: string; repo: string },
): number | undefined {
  if (!url) return undefined;
  // Anchored to THIS repo: a check that links another repository's run would
  // otherwise yield an id that is POSTed against this one, 404s, and reads as a
  // refusal. Also matches the post-rerun shape `/runs/<id>/attempts/<n>/job/<job>`.
  const esc = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = url.match(
    new RegExp(`/${esc(repo.owner)}/${esc(repo.repo)}/actions/runs/(\\d+)(?:/|$|\\?)`, "i"),
  );
  return m ? Number(m[1]) : undefined;
}

/**
 * The individual check runs (`GET /commits/{sha}/check-runs`) for a head
 * commit — the per-check names and conclusions the red-CI return to the worker
 * needs. `fetchRunsForHead` stays on the Workflow Runs API deliberately: its
 * other callers (the review-agent's CI summary, auto-approve's coarse
 * red/green pre-filter) only need "is anything red at all," not per-check
 * names, and Workflow Runs is one call per commit regardless of how many
 * jobs it fans out into.
 *
 * THROWS on a failed lookup (#2416) — "this PR has no checks" and "the
 * lookup did not answer" are different answers, and both of this function's
 * callers act on the difference: the unstable-PR path must not read an
 * unanswered lookup as "nothing to self-heal", and the red-CI path must stand
 * down on an unanswered lookup rather than on a resolved "nothing is red".
 * A caller that genuinely cannot tell the two apart can catch and treat the
 * failure as "no signal" — the posture `fetchRunsForHead` keeps, which has
 * the `fetchRunsForHeadChecked` sibling for the callers that need the
 * difference.
 */
export async function fetchCheckRunsForHead(
  token: string,
  owner: string,
  repo: string,
  headSha: string,
): Promise<CheckRunResult[]> {
  validateGitHubRepoRef(owner, repo);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };

  const checkRuns = await fetchAllPages(
    async (page) => {
      const res = await githubApiFetch(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=${PAGE_SIZE}&page=${page}`,
        { headers },
      );
      if (!res.ok) {
        throw new GitHubApiError(
          `GitHub API error for check runs (HTTP ${res.status})`,
          res.status,
        );
      }
      return (await res.json()) as {
        check_runs?: {
          name: string;
          conclusion: string | null;
          status?: string | null;
          started_at?: string | null;
          app?: { slug?: string | null } | null;
          output?: { title?: string | null } | null;
          details_url?: string | null;
        }[];
      };
    },
    { maxPages: MAX_PAGES, pageSize: PAGE_SIZE, envelopeKey: "check_runs" },
  );
  // An unread run could be the red one, so a capped list is no answer.
  if (checkRuns.length >= MAX_PAGES * PAGE_SIZE) {
    throw new Error(`more check runs than the ${MAX_PAGES}-page cap reads`);
  }
  return checkRuns.map((c) => ({
    name: c.name,
    conclusion: c.conclusion,
    ...(c.output?.title ? { detail: c.output.title } : {}),
    ...(c.details_url ? { url: c.details_url } : {}),
    // #2904 — the pending-age signal. A stuck non-Actions status is one that has
    // been running since `started_at`; `app` says who posted it (an Actions job
    // vs. Codecov).
    ...(c.status ? { status: c.status } : {}),
    ...(c.app?.slug ? { app: c.app.slug } : {}),
    ...(c.started_at ? { startedAt: c.started_at } : {}),
  }));
}

// The release-please auto-enable sweep (project-release-please.ts) needs
// "does this repo run release-please" — deliberately NOT
// `detectReleaseWorkflow`/`RELEASE_WORKFLOW_FILENAMES`
// (github-release.ts), whose own doc comment explains why that list stays
// narrowly `release-please.yml`/`.yaml` only (a false positive there makes
// the Run button dispatch an unrelated workflow). That narrowness makes it
// a false NEGATIVE for most real release-please repos: surveying every repo
// on this install with release-please configured found only 2 of 14 name
// their workflow file that way — the rest (including this repo) call an
// org-level reusable workflow, so the action/workflow name never appears in
// the calling repo at all. `release.yml` itself is far too common a
// filename for anything (goreleaser, an npm-publish job) to be a signal on
// its own, per that same doc comment.
//
// These two filenames are release-please-specific with no such ambiguity —
// a false positive here just means the sweep enables a per-project title
// convention for a repo that genuinely has release-please's own config
// committed, so the asymmetry that keeps RELEASE_WORKFLOW_FILENAMES narrow
// doesn't apply here.
const RELEASE_PLEASE_CONFIG_FILENAMES = [
  "release-please-config.json",
  ".release-please-manifest.json",
];

interface ReleasePleaseConfigCacheEntry {
  found: boolean;
  expiresAt: number;
}
const releasePleaseConfigCache = new Map<string, ReleasePleaseConfigCacheEntry>();
// Same TTL/"only definite results cached" posture as the
// other hourly caches in this module — a repo's release-please adoption
// changes about never, and this is checked at every project create plus
// once per project per reconciler tick until stamped (see
// project-release-please.ts).
const RELEASE_PLEASE_CONFIG_CACHE_TTL_MS = 60 * 60_000;

/**
 * Whether `owner/repo`'s root contains `release-please-config.json` or
 * `.release-please-manifest.json` — the two release-please-specific
 * filenames, see this const's own doc comment above for why this doesn't
 * reuse `detectReleaseWorkflow`. One repo-root directory listing
 * (`GET /repos/{owner}/{repo}/contents`) rather than two per-path probes.
 *
 * Returns `true`/`false` for a definite answer, `null` for "couldn't tell"
 * (any non-404 failure — rate limit, no `contents: read` scope, a 5xx).
 * Callers MUST treat `null` as "don't act" rather than "not detected" —
 * this gates writing `projects.conventionalCommitTitles`, and a transient
 * failure must never be indistinguishable from a real negative. Only a
 * definite result is cached.
 *
 * Deliberately not the octokit-style content-decoding return shape — this
 * only ever needs a filename match, never a file's contents.
 */
export async function detectReleasePleaseConfig(
  token: string,
  owner: string,
  repo: string,
): Promise<boolean | null> {
  validateGitHubRepoRef(owner, repo);
  const key = `${owner}/${repo}`;
  const cached = releasePleaseConfigCache.get(key);
  if (cached && Date.now() < cached.expiresAt) return cached.found;

  let res: Response;
  try {
    res = await githubApiFetch(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
  } catch {
    return null;
  }
  // A repo root is a directory, never a single file, so `contents` on it
  // always resolves to an array when it resolves at all — a 404 here means
  // the repo (or ref) itself doesn't exist, not "no release-please," but
  // that repo/token combination couldn't have gotten this far (routes call
  // this only after resolveRepoRefResult/resolveGitHubToken already
  // succeeded for it) — still folded into "couldn't tell" rather than
  // asserted impossible, since a repo can be renamed or deleted between
  // those calls and this one.
  if (!res.ok) return null;

  let entries: unknown;
  try {
    entries = await res.json();
  } catch {
    return null;
  }
  if (!Array.isArray(entries)) return null;

  const found = entries.some(
    (entry): boolean =>
      typeof entry === "object" &&
      entry !== null &&
      "name" in entry &&
      typeof (entry as { name: unknown }).name === "string" &&
      RELEASE_PLEASE_CONFIG_FILENAMES.includes((entry as { name: string }).name),
  );

  // Bounded rather than truly unbounded, same posture and same MAX_CACHE_ENTRIES
  // ceiling as this file's own repo-status `cache` above (Hermes review) —
  // one entry per distinct owner/repo this process has ever probed, which
  // an unbounded number of distinct project cwds could otherwise grow
  // without limit. `Map` preserves insertion order, so evicting
  // `.keys().next().value` evicts the oldest entry — a cheap
  // approximate-LRU, fine for a 1h-TTL cache that's never correctness-load-
  // bearing (a false eviction just costs one extra contents-API call).
  if (!releasePleaseConfigCache.has(key) && releasePleaseConfigCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = releasePleaseConfigCache.keys().next().value;
    if (oldestKey !== undefined) releasePleaseConfigCache.delete(oldestKey);
  }
  releasePleaseConfigCache.set(key, {
    found,
    expiresAt: Date.now() + RELEASE_PLEASE_CONFIG_CACHE_TTL_MS,
  });
  return found;
}

// Test-only: clears the module-scope cache above so one test's cached
// detection result can't leak into another's assertions.
export function clearReleasePleaseConfigCacheForTests(): void {
  releasePleaseConfigCache.clear();
}

// Test-only introspection — mirrors getCacheSizeForTests's own pattern
// above, for asserting the MAX_CACHE_ENTRIES cap this cache now shares.
export function getReleasePleaseConfigCacheSizeForTests(): number {
  return releasePleaseConfigCache.size;
}

// Exported for the per-branch filter (issue #202, routes/projects.ts's
// GET .../github/prs?branch=): the route re-derives the summary counts for
// its filtered subset rather than slicing the cached whole-repo summary.
export function computePRSummary(prs: PROrWithChecks[]): GitHubPRsStatus["prSummary"] {
  let pass = 0;
  let fail = 0;
  let pending = 0;
  let unknown = 0;
  for (const pr of prs) {
    if (pr.ciStatus === "success") pass++;
    else if (pr.ciStatus === "failure") fail++;
    else if (pr.ciStatus === "in_progress") pending++;
    else unknown++;
  }
  return { total: prs.length, pass, fail, pending, unknown };
}

/**
 * Fetches per-PR CI status for all open PRs in a repo. Returns both the
 * per-PR data and aggregate counts. Best-effort per-head runs: if a
 * head_sha's runs fail to fetch, that PR gets ciStatus: null.
 */
export async function getRepoPRsStatus(
  token: string,
  owner: string,
  repo: string,
): Promise<GitHubPRsStatus> {
  const prs = await fetchOpenPRs(token, owner, repo);

  // Fetch runs for all PR heads in parallel.
  const runsResults = await Promise.allSettled(
    prs.map((pr) => fetchRunsForHeadChecked(token, owner, repo, pr.headSha)),
  );

  for (let i = 0; i < prs.length; i++) {
    const result = runsResults[i];
    if (result.status === "fulfilled") {
      prs[i].actionsRuns = result.value.runs;
      prs[i].ciStatus = computeCiStatus(result.value.runs, { approvalPending: true });
      // Only a real answer counts: a 403/429/network failure also yields no
      // runs, but means "couldn't ask", not "no CI".
      prs[i].ciFetched = result.value.ok;
      applyPrPhase(prs[i]);
    }
  }

  const prSummary = computePRSummary(prs);

  return { prs, prSummary };
}

/** Cache key for the per-PR status data. */
function prsCacheKey(owner: string, repo: string): string {
  return `${repoKeyFor(owner, repo)}/prs`;
}

/** Drops cached per-PR status so the next REST read goes live. */
export function invalidatePRsCache(owner: string, repo: string): void {
  prsCache.delete(prsCacheKey(owner, repo));
}

/**
 * Writes per-PR status to the cache and stamps it as freshly polled.
 * The background poller (github-pr-poller.ts) is the caller that refreshes
 * the snapshot's age. A route that patches one entry uses
 * `patchCachedPrRuns`, which keeps this timestamp: resetting it would make
 * sibling rows look fresh and would keep `PRS_MAX_STALE_MS` from expiring
 * while details are opened.
 */
export function setRepoPRsStatus(owner: string, repo: string, data: GitHubPRsStatus): void {
  prsCacheSet(prsCacheKey(owner, repo), { ts: Date.now(), data });
}

/**
 * Fold a detail view's live Actions re-read into the poller's cached list
 * entry, so the list row and the detail agree (#3610).
 *
 * No-op unless that entry still names `headSha`. A poll that replaced it
 * with a newer head while the re-read was in flight is left alone — writing
 * this head's runs onto it would pin a stale CI answer to the new commit.
 *
 * The snapshot's timestamp is left alone, and a read-time `stale` flag is
 * not stored. One detail view must not make the rest of the repo look freshly
 * polled, and must not freeze an hours-old answer inside `PRS_MAX_STALE_MS`.
 *
 * Does not broadcast. The poller's push diffs the whole list, and a push of
 * this one PR would look like every other PR was deleted. The open list
 * picks the write up on its next fetch.
 */
export function patchCachedPrRuns(
  owner: string,
  repo: string,
  number: number,
  headSha: string,
  runs: GitHubActionsRun[],
  actionsStatus: GitHubCiStatus,
  rollup: ChecksRollupState,
): boolean {
  const cached = prsCache.get(prsCacheKey(owner, repo));
  if (!cached) return false;
  const entry = cached.data.prs.find((p) => p.number === number);
  if (!entry || entry.headSha !== headSha) return false;
  entry.actionsRuns = runs;
  entry.ciFetched = true;
  // Keep the rollup beside the status it was folded into, the same way
  // enrichPrsWithReviewState does. A cold entry has no rollup of its own.
  entry.checksRollup = rollup;
  entry.ciStatus = combineCiStatus(actionsStatus, rollup);
  applyPrPhase(entry);
  cached.data.prSummary = computePRSummary(cached.data.prs);
  delete cached.data.stale;
  return true;
}

/**
 * Reads per-PR status from the cache, stale-while-revalidate: an entry older
 * than that repo's own poll interval (CACHE_TTL_MS before the poller has set
 * one) is still returned (flagged `stale: true`) because the poller
 * is already refreshing it, and a slightly old CI answer beats a blank one.
 * Returns null when the repo was never polled, or its entry is older than
 * PRS_MAX_STALE_MS, or three intervals if longer (the route degrades to 204).
 */
export function getPRsStatus(owner: string, repo: string): GitHubPRsStatus | null {
  const cached = prsCache.get(prsCacheKey(owner, repo));
  if (!cached) return null;
  const age = Date.now() - cached.ts;
  if (age > maxAgeFor(owner, repo, PRS_MAX_STALE_MS)) return null;
  const interval = repoPollIntervals.get(repoKeyFor(owner, repo));
  const freshFor = interval === undefined ? CACHE_TTL_MS : interval + STALE_GRACE_MS;
  if (age > freshFor) return { ...cached.data, stale: true };
  return cached.data;
}

// ────────────────────────────────────────────────────────────────────────────
// Job-level detail + log fetching (Phase 2, issue #221)

interface GitHubJobsApiResponse {
  total_count: number;
  jobs: Array<{
    id: number;
    name: string;
    status: string;
    conclusion: string | null;
    started_at: string | null;
    completed_at: string | null;
    html_url: string;
    steps: Array<{
      name: string;
      status: string;
      conclusion: string | null;
      number: number;
    }> | null;
  }>;
}

/**
 * Fetches jobs for a given workflow run. Returns an empty array on error
 * (best-effort, never throws — same pattern as fetchActionsRuns).
 */
export async function getWorkflowRunJobs(
  token: string,
  owner: string,
  repo: string,
  runId: number,
): Promise<GitHubJob[]> {
  return (await getWorkflowRunJobsChecked(token, owner, repo, runId)).jobs;
}

/**
 * Same listing as `getWorkflowRunJobs`, but says whether GitHub actually
 * answered: `ok: false` for a non-2xx response or a thrown request (where
 * `jobs` is `[]`), `ok: true` for a real answer — including a run with no
 * jobs. Callers that must tell "no jobs" from "couldn't ask" use this.
 */
export async function getWorkflowRunJobsChecked(
  token: string,
  owner: string,
  repo: string,
  runId: number,
): Promise<{ ok: boolean; jobs: GitHubJob[] }> {
  validateGitHubRepoRef(owner, repo);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };

  try {
    const res = await githubApiFetch(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}/jobs?per_page=100`,
      { headers },
    );
    if (!res.ok) return { ok: false, jobs: [] };
    const data = (await res.json()) as GitHubJobsApiResponse;
    const jobs = data.jobs.map((j) => ({
      id: j.id,
      name: j.name,
      status: j.status,
      conclusion: j.conclusion,
      startedAt: j.started_at,
      completedAt: j.completed_at,
      htmlUrl: j.html_url,
      steps:
        j.steps?.map((s) => ({
          name: s.name,
          status: s.status,
          conclusion: s.conclusion,
          number: s.number,
        })) ?? [],
    }));
    return { ok: true, jobs };
  } catch {
    return { ok: false, jobs: [] };
  }
}

/**
 * Fetches truncated logs for a given job. Returns null on error.
 * The caller passes ?lines=N to control truncation.
 */
export async function getJobLogs(
  token: string,
  owner: string,
  repo: string,
  jobId: number,
  lines: number = 50,
): Promise<string | null> {
  validateGitHubRepoRef(owner, repo);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };

  try {
    const res = await githubApiFetch(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/jobs/${jobId}/logs`,
      { headers },
    );
    if (!res.ok) return null;
    const text = await res.text();
    const parts = text.split("\n");
    const truncated = parts.slice(-lines).join("\n");
    return truncated;
  } catch {
    return null;
  }
}

/** Whether a PR that left the open list was merged (vs. closed unmerged).
 *  Null when the lookup failed — callers then emit nothing. */
export async function getPullRequestMergeState(
  token: string,
  owner: string,
  repo: string,
  number: number,
): Promise<{ merged: boolean; title: string; htmlUrl: string } | null> {
  validateGitHubRepoRef(owner, repo);
  try {
    const res = await githubApiFetch(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { merged?: boolean; title?: string; html_url?: string };
    return { merged: data.merged === true, title: data.title ?? "", htmlUrl: data.html_url ?? "" };
  } catch {
    return null;
  }
}

/** The Actions job id in a check's `details_url` (`.../actions/runs/<run>/job/<job>`). */
export function actionsJobIdFromCheckUrl(url: string | undefined): number | undefined {
  const m = url?.match(/\/actions\/runs\/\d+(?:\/attempts\/\d+)?\/job\/(\d+)(?:[/?#]|$)/);
  return m ? Number(m[1]) : undefined;
}
