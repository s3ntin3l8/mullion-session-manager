// Plain git (not GitHub) status/branches/worktrees/diffs, per-project and
// per-session. Split out of the former flat frontend/src/api.ts (PR 22 of
// the refactoring roadmap).
import { request } from "./client.js";
import type {
  GitBranchesResult,
  GitBranchDrilldown,
  GitBranchPruneResult,
  DeleteBranchResponse,
  RemoveWorktreeResult,
  GitStatusesBatchResult,
  GitRefsBatchResult,
  GitFileDiffResponse,
  GitPullResult,
  GitBranchOpResult,
  CloneHealth,
  RepairOutcome,
  RepairPlan,
  GitLogResponse,
  GitCommitDetail,
  HistoryScope,
} from "./types.js";
import type { GitStatus, GitDiffStats } from "../../../src/shared/types.js";

function sessionQuery(sessionId: number | undefined): string {
  return sessionId === undefined ? "" : `?sessionId=${sessionId}`;
}

export const gitApi = {
  // Commit history for the Git sidebar. undefined (204) when the project
  // isn't a local git repo. `cwd` scopes to one of the project's worktrees.
  getProjectGitLog: (
    projectId: number,
    opts: { skip?: number; limit?: number; scope?: HistoryScope; cwd?: string } = {},
  ) => {
    const params = new URLSearchParams();
    if (opts.skip) params.set("skip", String(opts.skip));
    if (opts.limit) params.set("limit", String(opts.limit));
    if (opts.scope) params.set("scope", opts.scope);
    if (opts.cwd) params.set("cwd", opts.cwd);
    const qs = params.toString();
    return request<GitLogResponse | undefined>(
      `/api/projects/${projectId}/git-log${qs ? `?${qs}` : ""}`,
    );
  },

  getProjectGitCommit: (projectId: number, sha: string, cwd?: string) =>
    request<GitCommitDetail | undefined>(
      `/api/projects/${projectId}/git-commit/${sha}${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`,
    ),

  getProjectGitCommitFile: (projectId: number, sha: string, path: string, cwd?: string) =>
    request<{ patch: string } | undefined>(
      `/api/projects/${projectId}/git-commit/${sha}/file?path=${encodeURIComponent(path)}${
        cwd ? `&cwd=${encodeURIComponent(cwd)}` : ""
      }`,
    ),

  // undefined for the 204 "not applicable" response (see src/shared/types.ts's
  // GitStatus). `opts.fresh` (issue #433, Hermes review on PR #506) bypasses the
  // backend's ~5s git-status cache — pass it only for an explicit user
  // "Fetch" action (SourceControlSection), never the 4s
  // live-refresh poll, which should keep benefiting from that cache.
  // `sessionId` (issue #2570) reads that session's host and checkout instead of
  // the project's default one; the server never falls back to the latter.
  getProjectGitStatus: (projectId: number, opts: { fresh?: boolean; sessionId?: number } = {}) => {
    const params = new URLSearchParams();
    if (opts.fresh) params.set("fresh", "1");
    if (opts.sessionId !== undefined) params.set("sessionId", String(opts.sessionId));
    const qs = params.toString();
    return request<GitStatus | undefined>(
      `/api/projects/${projectId}/git-status${qs ? `?${qs}` : ""}`,
    );
  },

  // Batch git-status for the sidebar's live-refresh loop: replaces N
  // parallel per-project requests with a single request. Returns
  // `{ projects, sessions }` (see ./types.ts's GitStatusesBatchResult); entries
  // whose git status was transiently unavailable (503-equivalent on the
  // per-project endpoint) are simply omitted from their map, letting the
  // caller keep last-known-good for those. Null means "durably not a git
  // repo" (the per-project endpoint's 204 case). `sessionIds` (issue #202)
  // additionally requests per-session (worktree-aware) status.
  getProjectGitStatuses: (ids: number[], sessionIds: number[] = []) => {
    // Built manually (not URLSearchParams) so ids stay comma-joined as
    // plain "1,2,3" — URLSearchParams percent-encodes the comma, which the
    // backend's own parseIdListParam splits on either way, but keeping the
    // querystring shape identical to the rest of the api/ tree's `ids=`
    // params (this method's own sibling batch calls, ./projects.ts's
    // discoverProjects, etc.) avoids a one-off encoding just for this route.
    const parts: string[] = [];
    if (ids.length > 0) parts.push(`ids=${ids.join(",")}`);
    if (sessionIds.length > 0) parts.push(`sessionIds=${sessionIds.join(",")}`);
    return request<GitStatusesBatchResult>(
      `/api/projects/git-statuses${parts.length > 0 ? `?${parts.join("&")}` : ""}`,
    );
  },

  // undefined for the 204 "not applicable" response (see ./types.ts's
  // GitBranchesResult). `detail` (issue #442) requests the opt-in isMerged enrichment —
  // defaults to off so store.ts's refreshGitRefs call site (the 60s
  // background poll) stays literally unchanged and keeps paying for
  // exactly the one for-each-ref spawn it always has.
  // `hostId` (#3620) lists the project's checkout on that host instead of on
  // its own one (the Dock's "Run on" another host).
  getProjectGitBranches: (projectId: number, detail?: boolean, hostId?: string) => {
    const params = [
      ...(detail ? ["detail=1"] : []),
      ...(hostId !== undefined ? [`hostId=${encodeURIComponent(hostId)}`] : []),
    ];
    return request<GitBranchesResult | undefined>(
      `/api/projects/${projectId}/git-branches${params.length > 0 ? `?${params.join("&")}` : ""}`,
    );
  },

  // Batch branches + open-PR list (issue #1007): replaces store/slices/
  // git.ts's former one-request-pair-per-project fan-out (22 requests for
  // 11 projects — what actually blew through git-branches'/github/prs' own
  // 30/min limiters during the 0.3.8 update incident, issue #1005) with a
  // single request. `null` per id means the same "durably nothing to show"
  // 204 case the per-project routes have; an id absent from either map
  // means "transiently unavailable," same last-known-good convention as
  // getProjectGitStatuses above.
  getProjectGitRefsBatch: (ids: number[]): Promise<GitRefsBatchResult> => {
    if (ids.length === 0) return Promise.resolve({ branches: {}, prs: {}, defaultBranchCi: {} });
    return request<GitRefsBatchResult>(`/api/projects/git-refs?ids=${ids.join(",")}`);
  },

  // Manual git fetch trigger — runs `git fetch origin` for this project now.
  // `sessionId` runs it on that session's host and checkout (issue #2570).
  postProjectGitFetch: (projectId: number, sessionId?: number) =>
    request<{ success: boolean; error?: string }>(
      `/api/projects/${projectId}/git-fetch${sessionQuery(sessionId)}`,
      { method: "POST" },
    ),

  // Issue #1851 — a READ-ONLY health check on this project's clone: has a
  // background `git gc` damaged it? It never mutates anything — the repair
  // stays a deliberate, operator-run action.
  postProjectGitHealth: (projectId: number) =>
    request<CloneHealth>(`/api/projects/${projectId}/git-health`, {
      method: "POST",
    }),

  // Issue #1896 — the clone REPAIR, and the read-only PLAN of what it would
  // do. Without `confirm` the server returns the plan and touches nothing;
  // with it, the repair runs (it moves files inside .git/objects and
  // rewrites the worktree indexes), so the caller confirms it explicitly.
  postProjectGitRepair: (projectId: number, body: { confirm?: boolean } = {}) =>
    request<RepairPlan | RepairOutcome>(`/api/projects/${projectId}/git-repair`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // Issue #745 — Manual fast-forward git pull trigger (`git merge --ff-only @{u}`).
  postProjectGitPull: (projectId: number, sessionId?: number, hostId?: string) => {
    if (sessionId !== undefined && hostId !== undefined) {
      throw new Error("Choose either a session checkout or a host checkout.");
    }
    const query =
      hostId === undefined ? sessionQuery(sessionId) : `?hostId=${encodeURIComponent(hostId)}`;
    return request<GitPullResult>(`/api/projects/${projectId}/git-pull${query}`, {
      method: "POST",
    });
  },

  // Issue #1672 — the guarded checkout / create / rebase of the project's own
  // checkout. A refusal (dirty tree, active session, conflicting rebase —
  // aborted, with its files) is a 200 `{ ok: false, reason }`, not a throw.
  checkoutProjectGitBranch: (projectId: number, branch: string) =>
    request<GitBranchOpResult>(`/api/projects/${projectId}/git-checkout`, {
      method: "POST",
      body: JSON.stringify({ branch }),
    }),

  createProjectGitBranch: (
    projectId: number,
    body: { name: string; from: string; checkout?: boolean },
  ) =>
    request<GitBranchOpResult>(`/api/projects/${projectId}/git-branch-create`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  rebaseProjectGitBranch: (projectId: number, onto?: string) =>
    request<GitBranchOpResult>(`/api/projects/${projectId}/git-rebase`, {
      method: "POST",
      body: JSON.stringify(onto ? { onto } : {}),
    }),

  // Issue #3068 — fast-forward one branch from its upstream, wherever it is
  // checked out (or only its ref, when nowhere). A refusal is a 200
  // `{ ok: false, reason }`, like the other guarded branch operations.
  pullProjectGitBranch: (projectId: number, branch: string) =>
    request<GitBranchOpResult>(`/api/projects/${projectId}/git-branch-pull`, {
      method: "POST",
      body: JSON.stringify({ branch }),
    }),

  // Issue #442 — Source Control manual branch deletion. `deleted: false` with a
  // `reason` is a normal 200 response (a git-level refusal), not a thrown
  // ApiError — only a genuine HTTP error (4xx/5xx) throws.
  deleteProjectGitBranch: (projectId: number, name: string, force?: boolean) =>
    request<DeleteBranchResponse>(`/api/projects/${projectId}/git-branch-delete`, {
      method: "POST",
      body: JSON.stringify({ name, force }),
    }),

  // A3 — one branch's drilldown. undefined (204) on a remote-host project.
  getProjectGitBranch: (projectId: number, name: string) =>
    request<GitBranchDrilldown | undefined>(
      `/api/projects/${projectId}/git-branch?name=${encodeURIComponent(name)}`,
    ),

  // A3 — local-only prune. `dryRun` previews; `confirm` deletes `names`, each
  // re-validated server-side. undefined (204) on a remote-host project.
  pruneProjectGitBranches: (
    projectId: number,
    body: { dryRun?: boolean; confirm?: boolean; names?: string[] },
  ) =>
    request<GitBranchPruneResult | undefined>(`/api/projects/${projectId}/git-branch-prune`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // Issue #442 — Source Control manual worktree removal. Same "refusal is a 200,
  // not a throw" shape as deleteProjectGitBranch above. `sessionId` (issue
  // #2026) names the ended session that owns the worktree: the server then
  // runs the removal on THAT session's host, against the repository the
  // worktree was cut from, and marks it reclaimed once it is gone.
  removeProjectGitWorktree: (
    projectId: number,
    worktreePath: string,
    force?: boolean,
    sessionId?: number,
  ) =>
    request<RemoveWorktreeResult>(`/api/projects/${projectId}/git-worktree-remove`, {
      method: "POST",
      body: JSON.stringify({ worktreePath, force, sessionId }),
    }),

  // Issue #442 — Source Control "Prune stale" button (`git worktree prune` only —
  // never removes a worktree that still exists on disk).
  pruneProjectGitWorktrees: (projectId: number) =>
    request<{ pruned: boolean }>(`/api/projects/${projectId}/git-worktree-prune`, {
      method: "POST",
    }),

  // Batch diff stats (issue #202, greenfield) — same batching motivation and
  // shape as getProjectGitStatuses's sessionIds above, but session-only
  // (diff stats are inherently per-cwd, and every session has an effective
  // cwd whether or not it's a distinct worktree). A missing entry means
  // "transiently unavailable"; `null` means "not a repo, or nothing to diff
  // yet" (unborn HEAD).
  getSessionGitDiffStats: (sessionIds: number[]): Promise<Record<string, GitDiffStats | null>> => {
    if (sessionIds.length === 0) return Promise.resolve({});
    return request<Record<string, GitDiffStats | null>>(
      `/api/projects/git-diff-stats?sessionIds=${sessionIds.join(",")}&base=AUTO`,
    );
  },

  // Per-file unified diff (issue #262, follow-up to #177) — fetches the raw
  // patch for a single file in the session's working tree. Called on-demand
  // when the user clicks a file-change chip in the sidebar.
  getSessionGitFileDiff: (sessionId: number, path: string): Promise<GitFileDiffResponse> =>
    request<GitFileDiffResponse>(
      `/api/projects/git-file-diff?sessionId=${sessionId}&path=${encodeURIComponent(path)}&base=AUTO`,
    ),

  // Same endpoint, keyed by project instead of session (issue #433's Source
  // Control sidebar section, which has no session to anchor to).
  getProjectGitFileDiff: (
    projectId: number,
    path: string,
    sessionId?: number,
  ): Promise<GitFileDiffResponse> =>
    // A session's diff is that session's checkout on its host; the route takes
    // exactly one of projectId / sessionId.
    sessionId === undefined
      ? request<GitFileDiffResponse>(
          `/api/projects/git-file-diff?projectId=${projectId}&path=${encodeURIComponent(path)}`,
        )
      : request<GitFileDiffResponse>(
          `/api/projects/git-file-diff?sessionId=${sessionId}&path=${encodeURIComponent(path)}`,
        ),
};
