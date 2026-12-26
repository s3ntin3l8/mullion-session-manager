import type { StateCreator } from "zustand";
import { api } from "../../api/index.js";
import { sessionTarget, type CheckoutTarget } from "../../api/target.js";
import type {
  GitBranchesResult,
  GitHubPRsStatus,
  RepairOutcome,
  RepairPlan,
} from "../../api/index.js";
import type { DashboardState, GitSlice } from "../types.js";

// Dedups overlapping refreshGitStatuses() calls — mirrors git-status.ts's own
// `inFlight` map on the backend. Without this, a tick whose fetches take
// longer than LIVE_REFRESH_INTERVAL_MS (many projects, a slow/unreachable
// remote host) could still be running when the next tick's call starts; the
// later call's `previous` snapshot (captured at ITS OWN start) would then be
// stale relative to whatever the earlier call's `set()` just wrote, and its
// own final `set()` — a wholesale map replacement — could stomp over that
// fresher write with a merge based on the stale snapshot (Hermes review, PR
// #164). Sharing one in-flight promise across overlapping callers, instead
// of each starting its own fetch batch, removes the race entirely rather
// than just narrowing it.
let gitStatusesRefreshInFlight: Promise<void> | null = null;
// Issue #2991: whether the running batch above already covers exited sessions.
// An `includeExited` call that finds an active-only batch running must not
// join it (its exited ids would silently never be fetched), so it chains after.
let gitStatusesInFlightIncludesExited = false;
// Same dedup shape as gitStatusesRefreshInFlight above, for the diff-stats
// batch (issue #202) — a distinct endpoint/cache, so it needs its own guard
// rather than sharing that one.
let gitDiffStatsRefreshInFlight: Promise<void> | null = null;
let gitDiffStatsInFlightIncludesExited = false;
// Same dedup shape again, for the slower-cadence branches/worktrees + PR
// list refresh (issue #202) — see refreshGitRefs's own doc comment for why
// this runs on a different cadence than the two above.
let gitRefsRefreshInFlight: Promise<void> | null = null;
// Hermes review, PR #680: the in-flight dedup above returns the CURRENTLY
// RUNNING promise for any call that arrives while one is active — fine when
// every call was unscoped (the running one already covers every project),
// but scoping refreshGitRefs to specific project ids means a scoped call
// that lands mid-flight has its own ids silently dropped if they weren't
// part of whatever's already running. Accumulates what arrived during the
// current run so it can be re-fired once that run settles, instead of lost.
// `scoped: false` means at least one queued call was unscoped — that one
// wins over anything scoped queued alongside it, since it already needs
// every project.
let gitRefsRequeue: { scoped: boolean; ids: Set<number> } | null = null;

// Issue #2991: a refresh that has nothing to request (only exited sessions are
// listed, on an active-only tick) still has to forget sessions that were killed
// or removed. Returns a pruned copy of `map`, or null when nothing was stale —
// so the common case sets no state and re-renders nothing.
function prunedTo<T>(map: Record<number, T>, listedIds: number[]): Record<number, T> | null {
  const keep = new Set(listedIds);
  const keys = Object.keys(map);
  if (keys.every((k) => keep.has(Number(k)))) return null;
  return Object.fromEntries(
    keys.filter((k) => keep.has(Number(k))).map((k) => [k, map[Number(k)]]),
  );
}

export const createGitSlice: StateCreator<DashboardState, [], [], GitSlice> = (set, get) => ({
  gitStatuses: {},
  gitProblems: {},
  sessionGitStatuses: {},
  gitDiffStats: {},
  gitBranchesByProject: {},
  gitRefsLoadedIds: {},
  prsByProject: {},
  defaultBranchCiByProject: {},
  gitRefreshTrigger: 0,
  bumpGitRefreshTrigger: () => set((s) => ({ gitRefreshTrigger: s.gitRefreshTrigger + 1 })),

  // Batch git-status fetch: replaces N parallel per-project requests with
  // a single request to GET /api/projects/git-statuses (which replaces N
  // `git status` shell-outs with one batch that still benefits from the
  // server-side 5s in-memory cache). Projects whose git status was
  // transiently unavailable (the per-project endpoint's 503-equivalent)
  // are omitted from the response, so the frontend preserves its
  // last-known-good for those — only the durable "not a repo" (the per-
  // project endpoint's 204-equivalent, returned as a null entry) clears
  // a previously-known status. If the entire batch request fails
  // (network error, whole-backend outage), all previous entries are kept.
  //
  // Also requests per-session status (issue #202) in the same batch —
  // scoped to visible (non-killed, terminal-kind) sessions, same filter
  // Sidebar.tsx itself applies — and merges it into `sessionGitStatuses`
  // with the identical last-known-good/pruning behavior as `gitStatuses`.
  //
  // Issue #2991: by default only ACTIVE sessions are requested. An exited
  // session's checkout rarely changes, but it stayed in every 4 s batch until
  // it was killed, so one exited session on a remote host cost the agent a git
  // call per tick for nothing. `includeExited` (the slow ~60 s cadence in
  // startLiveRefresh) refreshes them too; between those, their last value is
  // kept, not dropped.
  refreshGitStatuses: (opts) => {
    const includeExited = opts?.includeExited === true;
    if (gitStatusesRefreshInFlight) {
      if (!includeExited || gitStatusesInFlightIncludesExited) return gitStatusesRefreshInFlight;
      return gitStatusesRefreshInFlight.then(() => get().refreshGitStatuses(opts));
    }

    const run = async () => {
      const projectIds = get().projects.map((p) => p.id);
      // Same "still active or exited, never killed" scope as Sidebar.tsx's
      // own session-row filter — deliberately NOT further narrowed by
      // hideEndedSessions, which is a display-only toggle a user can flip
      // back on without this data needing a fresh fetch first.
      const listed = get().sessions.filter((s) => s.kind === "terminal" && s.status !== "killed");
      const listedIds = listed.map((s) => s.id);
      const sessionIds = listed
        .filter((s) => includeExited || s.status === "active")
        .map((s) => s.id);
      if (projectIds.length === 0 && listedIds.length === 0) {
        set({ gitStatuses: {}, gitProblems: {}, sessionGitStatuses: {} });
        return;
      }
      // No projects and, on this active-only tick, no active sessions: nothing
      // to ask for (a parameterless request would just be wasted), but a killed
      // session's last value must still go.
      if (projectIds.length === 0 && sessionIds.length === 0) {
        const pruned = prunedTo(get().sessionGitStatuses, listedIds);
        if (pruned) set({ sessionGitStatuses: pruned });
        return;
      }

      try {
        const result = await api.getProjectGitStatuses(projectIds, sessionIds);
        set({
          gitStatuses: {
            ...Object.fromEntries(projectIds.map((id) => [id, get().gitStatuses[id] ?? null])),
            ...result.projects,
          },
          sessionGitStatuses: {
            ...Object.fromEntries(
              listedIds.map((id) => [id, get().sessionGitStatuses[id] ?? null]),
            ),
            ...result.sessions,
          },
          gitProblems: Object.fromEntries(
            Object.entries(result.problems ?? {}).map(([id, p]) => [Number(id), p]),
          ),
        });
      } catch (err) {
        console.warn("[git] refreshGitStatuses batch failed", err);
      }
    };

    gitStatusesInFlightIncludesExited = includeExited;
    gitStatusesRefreshInFlight = run().finally(() => {
      gitStatusesRefreshInFlight = null;
      gitStatusesInFlightIncludesExited = false;
    });
    return gitStatusesRefreshInFlight;
  },

  // Batch diff-stats fetch (issue #202, greenfield) — same shape/dedup/
  // last-known-good pattern as refreshGitStatuses above, but its own
  // separate endpoint/cache and in-flight guard (gitDiffStatsRefreshInFlight).
  // Active sessions only unless `includeExited` — see refreshGitStatuses above
  // (issue #2991).
  refreshGitDiffStats: (opts) => {
    const includeExited = opts?.includeExited === true;
    if (gitDiffStatsRefreshInFlight) {
      if (!includeExited || gitDiffStatsInFlightIncludesExited) return gitDiffStatsRefreshInFlight;
      return gitDiffStatsRefreshInFlight.then(() => get().refreshGitDiffStats(opts));
    }

    const run = async () => {
      const listed = get().sessions.filter((s) => s.kind === "terminal" && s.status !== "killed");
      const listedIds = listed.map((s) => s.id);
      const sessionIds = listed
        .filter((s) => includeExited || s.status === "active")
        .map((s) => s.id);
      if (listedIds.length === 0) {
        set({ gitDiffStats: {} });
        return;
      }
      // Only exited sessions are listed and this is the fast, active-only
      // tick: nothing to ask for, and their last stats stay. Anything killed
      // since is still dropped.
      if (sessionIds.length === 0) {
        const pruned = prunedTo(get().gitDiffStats, listedIds);
        if (pruned) set({ gitDiffStats: pruned });
        return;
      }

      try {
        const stats = await api.getSessionGitDiffStats(sessionIds);
        set({
          gitDiffStats: {
            ...Object.fromEntries(listedIds.map((id) => [id, get().gitDiffStats[id] ?? null])),
            ...stats,
          },
        });
      } catch (err) {
        console.warn("[git] refreshGitDiffStats batch failed", err);
      }
    };

    gitDiffStatsInFlightIncludesExited = includeExited;
    gitDiffStatsRefreshInFlight = run().finally(() => {
      gitDiffStatsRefreshInFlight = null;
      gitDiffStatsInFlightIncludesExited = false;
    });
    return gitDiffStatsRefreshInFlight;
  },

  // Branches + worktrees + open-PR list per project (issue #202). Batched
  // into a single GET /api/projects/git-refs request (issue #1007) —
  // formerly one request pair per project, `Promise.all`ed across
  // projects, which at 11 projects was already 22 requests on one page
  // load. Deliberately run on a slower cadence than the 4s git-status tick
  // (called from refreshProjects, plus a throttled call from
  // SessionsSlice's startLiveRefresh) — branch/worktree lists change rarely
  // (git-refs.ts's own on-demand-fetch reasoning) and the PR list already
  // rides its own 60s-ish server-side cache/poller, so refetching it every
  // 4s would just be wasted round trips for data that hasn't moved.
  //
  // `projectIds` (optional): scopes the refetch to just these projects
  // instead of every project, merging the result into the existing maps
  // rather than replacing them wholesale. github.ts's WS-event debounce
  // uses this — a project's own webhook activity only needs to refresh
  // THAT project's branches/PRs, not every other project's too. Before this
  // scoping existed (and before the batching this comment now describes),
  // a single project's CI check-suite burst (each event debounced 250ms,
  // but a busy suite fires far more often than that) refetched all N
  // projects' git-branches + github/prs on every debounce tick, which —
  // production incident — blew through git-branches' 30/min rate limit
  // within seconds and left an unrelated dialog's own branches fetch caught
  // in the resulting 429 storm. That incident recurred at the 0.3.8 update
  // (issue #1005/#1007) via a different trigger (repeated page reloads, not
  // a check-suite burst) — batching fixes both, since a project no longer
  // costs its own pair of requests against those 30/min buckets. Omitted
  // (the `refreshProjects` caller, and a fresh/deleted project) still does
  // the full unscoped fetch + replace, since that path also needs to prune
  // projects that no longer exist.
  refreshGitRefs: (projectIds) => {
    if (gitRefsRefreshInFlight) {
      // Queue this call's scope rather than dropping it — see
      // gitRefsRequeue's own doc comment above.
      if (projectIds === undefined) {
        gitRefsRequeue = { scoped: false, ids: new Set() };
      } else if (gitRefsRequeue?.scoped !== false) {
        const ids = gitRefsRequeue?.ids ?? new Set<number>();
        for (const id of projectIds) ids.add(id);
        gitRefsRequeue = { scoped: true, ids };
      }
      // Deliberately the CURRENTLY RUNNING promise, not one that resolves
      // once this call's own ids are actually fetched — same eventual-
      // consistency character the unscoped dedup already had. Every call
      // site here is fire-and-forget (`void get().refreshGitRefs(...)`),
      // so nothing depends on this awaiting its own scope.
      return gitRefsRefreshInFlight;
    }

    const run = async (scopeIds: number[] | undefined) => {
      const allProjects = get().projects;
      if (allProjects.length === 0) {
        set({
          gitBranchesByProject: {},
          gitRefsLoadedIds: {},
          prsByProject: {},
          defaultBranchCiByProject: {},
        });
        return;
      }
      const scoped = scopeIds !== undefined;
      const projectList = scoped ? allProjects.filter((p) => scopeIds.includes(p.id)) : allProjects;
      if (projectList.length === 0) return;

      const gitBranchesByProject: Record<number, GitBranchesResult | undefined> = scoped
        ? { ...get().gitBranchesByProject }
        : {};
      const gitRefsLoadedIds: Record<number, true> = scoped ? { ...get().gitRefsLoadedIds } : {};
      const prsByProject: Record<number, GitHubPRsStatus | undefined> = scoped
        ? { ...get().prsByProject }
        : {};
      const defaultBranchCiByProject: DashboardState["defaultBranchCiByProject"] = scoped
        ? { ...get().defaultBranchCiByProject }
        : {};
      try {
        const result = await api.getProjectGitRefsBatch(projectList.map((p) => p.id));
        for (const p of projectList) {
          // `null` (durably nothing to show, e.g. not a repo / no open
          // PRs) becomes `undefined` here — this slice's own long-standing
          // map convention — while an id absent from the batch response
          // (transiently unavailable) simply keeps whatever was already in
          // the spread base above, same last-known-good posture as
          // refreshGitStatuses.
          if (p.id in result.branches) {
            gitBranchesByProject[p.id] = result.branches[p.id] ?? undefined;
            gitRefsLoadedIds[p.id] = true;
          }
          if (p.id in result.prs) prsByProject[p.id] = result.prs[p.id] ?? undefined;
          if (p.id in result.defaultBranchCi)
            defaultBranchCiByProject[p.id] = result.defaultBranchCi[p.id] ?? undefined;
        }
      } catch (err) {
        console.warn("[git] refreshGitRefs batch failed", err);
      }
      set({ gitBranchesByProject, gitRefsLoadedIds, prsByProject, defaultBranchCiByProject });
    };

    gitRefsRefreshInFlight = run(projectIds).finally(() => {
      gitRefsRefreshInFlight = null;
      if (gitRefsRequeue) {
        const queued = gitRefsRequeue;
        gitRefsRequeue = null;
        void get().refreshGitRefs(queued.scoped ? Array.from(queued.ids) : undefined);
      }
    });
    return gitRefsRefreshInFlight;
  },

  // Manual git fetch for a project — runs `git fetch origin` now.
  fetchProjectGit: async (projectId: number, sessionId?: number, hostId?: string) => {
    await api.postProjectGitFetch(
      projectId,
      hostId === undefined ? sessionTarget(sessionId) : { hostId },
    );
    get().bumpGitRefreshTrigger();
  },

  // Issue #1851 — a READ-ONLY health check on a project's clone: has a
  // background `git gc` damaged it? Never mutates anything.
  checkProjectGitHealth: async (projectId: number, target?: CheckoutTarget) => {
    return await api.postProjectGitHealth(projectId, target);
  },

  // Issue #1896 — the PLAN of what the repair would do. Read-only: the
  // server computes it from reads and touches nothing, so the panel can
  // show it before the user confirms anything.
  planProjectGitRepair: async (projectId: number, target?: CheckoutTarget) => {
    return (await api.postProjectGitRepair(projectId, {}, target)) as RepairPlan;
  },

  // Issue #1896 — the repair itself. It moves files inside .git/objects and
  // rewrites the worktree indexes, so it only ever runs behind the panel's
  // explicit confirmation.
  repairProjectGitRepair: async (projectId: number, target?: CheckoutTarget) => {
    return (await api.postProjectGitRepair(projectId, { confirm: true }, target)) as RepairOutcome;
  },

  // Issue #745 — Manual fast-forward git pull for a project.
  // `deferRefresh`: a pull of several checkouts bumps the trigger itself, once,
  // after its last answer (#4519).
  pullProjectGit: async (
    projectId: number,
    sessionId?: number,
    hostId?: string,
    deferRefresh?: boolean,
  ) => {
    if (sessionId !== undefined && hostId !== undefined) {
      throw new Error("Choose either a session checkout or a host checkout.");
    }
    const res = await api.postProjectGitPull(
      projectId,
      hostId === undefined ? sessionTarget(sessionId) : { hostId },
    );
    if (!deferRefresh) get().bumpGitRefreshTrigger();
    return res;
  },

  // Toggle auto-fetch for a project (null = inherit from global setting).
  toggleAutoFetch: async (projectId: number, value: boolean | null) => {
    await api.updateProject(projectId, { autoFetch: value });
    await get().refreshProjects();
  },
});
