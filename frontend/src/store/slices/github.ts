import type { StateCreator } from "zustand";
// GitHubWSEvent physically lives in src/shared/ws-protocol.ts (repo root,
// NOT this frontend workspace — see src/services/github-ws-broadcast.ts's
// own re-export), the backend's /ws/github push-event shape. Used below to
// narrow connectGitHubWS's incoming message instead of hand-inspecting an
// `unknown`-typed parse.
import { currentSidebarLocation, pruneSidebarHistory } from "../sidebarHistory.js";
import type { GitHubWSEvent } from "../../../../src/shared/ws-protocol.js";
import type { DashboardState, GithubCacheEntry, GithubSlice } from "../types.js";
import { registerGithubCacheReset } from "../githubCacheReset.js";
import { connectReconnectingSocket, type ReconnectingSocket } from "../../reconnectingSocket.js";
import {
  DEFAULT_ISSUE_UI,
  fetchIssuesPage,
  fetchPrDetail,
  fetchPrs,
  fetchStatus,
  issueFilterKey,
  issueQueryUi,
  issuesKey,
  prDetailKey,
  prsKey,
  statusKey,
} from "../githubResources.js";

// How long a cached entry is served without a refetch. Matches the server's
// own ~30s GitHub cache — fetching faster only returns the same answer.
export const GITHUB_CACHE_FRESH_MS = 30_000;

export const createGithubSlice: StateCreator<DashboardState, [], [], GithubSlice> = (set, get) => {
  let gitHubWS: ReconnectingSocket | null = null;
  // Ref-counted: GitHubPanel, the sidebar's project rows and the right
  // sidebar's GitHub view can all watch the same project at once, and a plain
  // Set let whichever unmounted first cancel everyone else's live updates.
  const gitHubWSSubscriptions: Map<number, number> = new Map();
  // Hermes review, PR #577/#580 — connectGitHubWS's onmessage below calls
  // refreshGitRefs() on every /ws/github event with a projectId (push, PR
  // sync, CI started/completed); a single check suite can fire several in
  // quick succession. Debounced so a burst collapses into one refetch.
  let gitRefsEventRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const GIT_REFS_EVENT_REFRESH_DEBOUNCE_MS = 250;
  // Accumulates project ids touched since the last debounce fire, so the
  // eventual refetch stays scoped to those projects instead of every
  // project — see refreshGitRefs' own doc comment (slices/git.ts) for the
  // production incident an unscoped refetch here caused (a busy check
  // suite's rapid-fire events kept re-triggering, each one refetching ALL
  // projects' git-branches + github/prs and exhausting git-branches' 30/min
  // rate limit within seconds).
  let gitRefsEventProjectIds: Set<number> = new Set();
  // In-flight dedup: concurrent callers for one key (a hover prefetch and the
  // panel's own mount fetch) share a single request.
  const inFlight = new Map<string, Promise<unknown>>();
  // A request only writes its result while it is still the registered one for
  // its key: dropping it from `inFlight` (a project invalidation, or the test
  // reset) means a response that lands later cannot overwrite newer state or
  // be served as fresh.
  registerGithubCacheReset(() => {
    inFlight.clear();
    set({ githubCache: {}, githubOpenIssueByProject: {}, githubIssueUiByProject: {} });
  });

  const putEntry = (key: string, entry: GithubCacheEntry) =>
    set((s) => ({ githubCache: { ...s.githubCache, [key]: entry } }));

  return {
    prsRefreshTriggerByProject: {},
    githubCache: {},
    githubOpenIssueByProject: {},
    githubIssueUiByProject: {},

    githubFetch: <T>(key: string, fetcher: () => Promise<T>, force = false): Promise<T> => {
      const cached = get().githubCache[key];
      if (
        !force &&
        cached &&
        cached.fetchedAt > 0 &&
        Date.now() - cached.fetchedAt < GITHUB_CACHE_FRESH_MS
      ) {
        return Promise.resolve(cached.data as T);
      }
      const pending = inFlight.get(key);
      if (pending) return pending as Promise<T>;
      const request = new Promise<T>((resolve) => resolve(fetcher()))
        .then((data) => {
          if (inFlight.get(key) === request) {
            putEntry(key, { data, fetchedAt: Date.now(), error: null });
          }
          return data;
        })
        .catch((err: unknown) => {
          // Keep the last good data (and its staleness) so the view degrades
          // to "stale + an error" instead of blanking.
          const prev = get().githubCache[key];
          if (inFlight.get(key) === request) {
            putEntry(key, {
              data: prev?.data,
              fetchedAt: 0,
              error: err instanceof Error ? err.message : "Request failed",
            });
          }
          throw err;
        })
        .finally(() => {
          if (inFlight.get(key) === request) inFlight.delete(key);
        });
      inFlight.set(key, request);
      return request;
    },

    githubInFlight: (projectId: number) => {
      const prefix = `${projectId}:`;
      return [...inFlight].filter(([key]) => key.startsWith(prefix)).map(([, request]) => request);
    },

    prefetchGithubProject: (projectId: number) => {
      const { githubFetch, githubCache, githubIssueUiByProject } = get();
      const quiet = () => undefined;
      void githubFetch(statusKey(projectId), () => fetchStatus(projectId)).catch(quiet);
      void githubFetch(prsKey(projectId), () => fetchPrs(projectId)).catch(quiet);
      // Issues in parallel with status, not after it — unless we already know
      // the token can't list them.
      const status = githubCache[statusKey(projectId)]?.data as { issuesHidden?: boolean } | null;
      if (!status?.issuesHidden) {
        const ui = issueQueryUi(
          githubIssueUiByProject[projectId] ?? DEFAULT_ISSUE_UI,
          get().taskMasterEnabled,
        );
        const filterKey = issueFilterKey(ui, ui.query.trim());
        void githubFetch(issuesKey(projectId, filterKey, 1), () =>
          fetchIssuesPage(projectId, ui, ui.query.trim(), 1),
        ).catch(quiet);
      }
    },

    prefetchGithubPr: (projectId: number, number: number) => {
      void get()
        .githubFetch(prDetailKey(projectId, number), () => fetchPrDetail(projectId, number))
        .catch(() => undefined);
    },

    setGithubOpenIssue: (projectId, number) =>
      set((s) => {
        const githubOpenIssueByProject = { ...s.githubOpenIssueByProject, [projectId]: number };
        // Same as setGithubOpenPr: a moved drill-in leaves stale history entries behind.
        return {
          githubOpenIssueByProject,
          sidebarHistory: pruneSidebarHistory(
            s.sidebarHistory,
            currentSidebarLocation({ ...s, githubOpenIssueByProject }),
          ),
        };
      }),

    patchGithubIssueUi: (projectId, patch) =>
      set((s) => ({
        githubIssueUiByProject: {
          ...s.githubIssueUiByProject,
          [projectId]: { ...(s.githubIssueUiByProject[projectId] ?? DEFAULT_ISSUE_UI), ...patch },
        },
      })),

    refreshGithubProject: (projectId: number) => {
      // Requests already in flight predate this refresh: unregister them so
      // their (pre-refresh) responses are dropped, and the views'
      // revalidation below starts a fresh fetch.
      const prefix = `${projectId}:`;
      for (const key of [...inFlight.keys()]) {
        if (key.startsWith(prefix)) inFlight.delete(key);
      }
      // Scoped to one project, and its cached entries are marked stale so
      // every mounted view (list, release status, open PR/issue detail)
      // revalidates.
      set((state) => {
        const githubCache: Record<string, GithubCacheEntry> = {};
        for (const [key, entry] of Object.entries(state.githubCache)) {
          githubCache[key] = key.startsWith(prefix) ? { ...entry, fetchedAt: 0 } : entry;
        }
        return {
          githubCache,
          prsRefreshTriggerByProject: {
            ...state.prsRefreshTriggerByProject,
            [projectId]: (state.prsRefreshTriggerByProject[projectId] ?? 0) + 1,
          },
        };
      });
      // prsRefreshTrigger alone only reaches GitHubPanel (its own
      // effect dependency) — prsByProject itself, which every OTHER
      // consumer (Sidebar's SessionRow, UnifiedBoard's TaskCard,
      // TaskDetail) reads directly, stays on refreshGitRefs' own
      // ~60s throttle otherwise. Refreshing it here too means a real
      // GitHub push (a check completing, a new PR) reaches every
      // consumer within one WS round trip, not up to a minute later.
      // Debounced (not called directly) — refreshGitRefs itself has
      // no time throttle of its own, only in-flight dedup, so a check
      // suite's burst of started/completed events would otherwise
      // fire one refetch per event. Scoped to the project ids seen
      // since the last fire (see gitRefsEventProjectIds' own doc
      // comment above) — an event about one project's CI run has no
      // reason to refetch every OTHER project too.
      gitRefsEventProjectIds.add(projectId);
      if (gitRefsEventRefreshTimer) clearTimeout(gitRefsEventRefreshTimer);
      gitRefsEventRefreshTimer = setTimeout(() => {
        gitRefsEventRefreshTimer = null;
        const projectIds = Array.from(gitRefsEventProjectIds);
        gitRefsEventProjectIds = new Set();
        void get().refreshGitRefs(projectIds);
      }, GIT_REFS_EVENT_REFRESH_DEBOUNCE_MS);
    },

    githubWSConnected: false,

    connectGitHubWS: () => {
      set({ githubWSConnected: false });
      const connection = connectReconnectingSocket("/ws/github", {
        onOpen: (socket, reopened) => {
          set({ githubWSConnected: true });
          for (const projectId of gitHubWSSubscriptions.keys()) {
            socket.send(JSON.stringify({ type: "subscribe", projectId }));
            // Events pushed during the gap are gone: refetch instead.
            if (reopened) get().refreshGithubProject(projectId);
          }
        },
        onDrop: () => {
          if (gitHubWS === connection) set({ githubWSConnected: false });
        },
        onMessage: (message) => {
          try {
            // An unchecked type assertion, not a runtime-validated narrowing
            // — JSON.parse still returns `unknown` underneath; this just
            // documents the shape this handler expects from the backend
            // (every arm of GitHubWSEvent carries `projectId: string`). The
            // `!= null` guard below is kept precisely because the assertion
            // proves nothing at runtime: a malformed/unexpected frame from a
            // version-skewed backend still parses fine, just without a real
            // `projectId`, and that guard is what actually protects against
            // it.
            const data = JSON.parse(message) as GitHubWSEvent;
            if (data.projectId != null) {
              const projectId = Number(data.projectId);
              get().refreshGithubProject(projectId);
            }
          } catch (err) {
            console.warn("[GitHubWS] failed to parse message:", err);
          }
        },
      });
      gitHubWS = connection;

      return () => {
        connection.close();
        if (gitRefsEventRefreshTimer) {
          clearTimeout(gitRefsEventRefreshTimer);
          gitRefsEventRefreshTimer = null;
        }
        gitRefsEventProjectIds = new Set();
        if (gitHubWS === connection) {
          gitHubWS = null;
          set({ githubWSConnected: false });
        }
      };
    },

    subscribeToGitHubProject: (projectId: number) => {
      gitHubWSSubscriptions.set(projectId, (gitHubWSSubscriptions.get(projectId) ?? 0) + 1);
      if (gitHubWS?.isOpen()) {
        gitHubWS.socket().send(JSON.stringify({ type: "subscribe", projectId }));
      }
    },

    unsubscribeFromGitHubProject: (projectId: number) => {
      // Another subscriber still watching this project — keep it live.
      const remaining = (gitHubWSSubscriptions.get(projectId) ?? 0) - 1;
      if (remaining > 0) {
        gitHubWSSubscriptions.set(projectId, remaining);
        return;
      }
      gitHubWSSubscriptions.delete(projectId);
      // P12 — this used to be local-cleanup-only: the server kept pushing
      // events for a project whose UI section had already unmounted,
      // because nothing ever told it to stop. Mirrors subscribeToGitHubProject
      // above (same guard, same frame shape, same send mechanism);
      // `src/routes/ws-github.ts` drops this socket from the project's
      // subscriber set and leaves its other projects live (issue #1672).
      if (gitHubWS?.isOpen()) {
        gitHubWS.socket().send(JSON.stringify({ type: "unsubscribe", projectId }));
      }
    },
  };
};
