import type { ApproveTaskOptions } from "../api/tasks.js";
import type { SavedTaskView } from "../../../src/shared/saved-task-views.js";
import type { CheckoutTarget } from "../api/target.js";
import type { TaskBucket } from "../github/taskMasterSummary.js";
import type { ProjectPreviewConfig } from "../api/types.js";
import type { ClaimPrompt } from "../claimPrerequisites.js";
import type { BrowserPanelParams } from "../lib/browserPanelParams.js";
import type { BrowserMode } from "../lib/browserTitles.js";
import type { TaskStatus } from "../api/index.js";
import type { HandoffSessionOptions } from "../api/sessions.js";
import type {
  ExistingInstructionsMode,
  ScaffoldConflict,
  ScaffoldGenerateJob,
} from "../api/projects.js";
import type { HostSettingsState, HostValues } from "../../../src/shared/types.js";
import type { HostEditableRole } from "../../../src/shared/constants.js";
import type {
  AppSettings,
  CodexHookTrust,
  CreateProjectDirOptions,
  CreateProjectPlacementOptions,
  CreateProjectResult,
  Device,
  DiscoveredDevice,
  GitBranchesResult,
  GitDiffStats,
  GitHubCiStatus,
  GitHubPRsStatus,
  GitStatus,
  GitStatusProblem,
  GitPullResult,
  CloneHealth,
  RepairOutcome,
  RepairPlan,
  Group,
  Host,
  NotificationEvent,
  PairAndConnectBody,
  Preview,
  Project,
  ProjectUrl,
  PromoteSessionResponse,
  RestoreSessionResponse,
  ServerInfo,
  Session,
  SettingsPatch,
  Task,
  TaskPrerequisiteList,
  ClearDoneResult,
  UpdateCheckResult,
  Workspace,
} from "../api/index.js";
import type { GithubIssueUi } from "./githubResources.js";
import type { ReorderUpdate } from "../reorder.js";
import type { StatusEntry as BoardStatusEntry } from "../unified-board/stackLayout.js";
import type { KanbanColumnId } from "../kanban.js";
import type { FoldHalvesState, Half, LastUsed } from "../lib/foldHalves.js";

// "list" is today's per-project sidebar tree (Sidebar.tsx); "kanban" is the
// unified task/session board (UnifiedBoard.tsx — originally issue #211's
// session-only Working/Needs Attention/Finished/Idle/Exited board, later
// merged with 6.5/#218's TasksPanel), rendered as an overlay over the
// dockview grid area (App.tsx) — see that file's own comment for why it
// lives there rather than inside the sidebar (a global, cross-project board
// needs more width than the sidebar's SIDEBAR_MAX_WIDTH affords). Client-only
// UI preference (localStorage, no backend field).
//
// The two values are also the app's two first-level modes (#3009): "list" is
// Workspace mode (the grid, the left sidebar, the Dock) and "kanban" is Tasks
// mode (the board full size beside the right sidebar). The names predate the
// modes and every entry point already writes them, so they were kept rather
// than renamed. The value is remembered per device (crs.viewMode) and restored
// at start.
export type ViewMode = "list" | "kanban";

/** Where the right sidebar's Back goes after a cross-link between the Tasks
 * view and the GitHub view (epic #2847): a task's PR link and a PR's "Open
 * task" both land on a detail whose own Back would otherwise be the list. */
export type SidebarBack =
  | { kind: "task"; taskId: number }
  | { kind: "pr"; projectId: number; number: number }
  | { kind: "issue"; projectId: number; number: number }
  // #4381 — the Tasks view's list, of the project it was showing.
  | { kind: "tasks"; projectId: number };

/** The Tasks list's status chip and search text, kept while a PR or an issue
 * has replaced the list (#4381). */
export interface TasksListUi {
  projectId: number;
  filter: TaskBucket | "all";
  search: string;
}

/** One step of the right sidebar's navigation history: Back from `to` returns
 * to `back`. Entries are tagged with their destination so a stale one never
 * reroutes a Back from somewhere else. */
export interface SidebarHistoryEntry {
  to: SidebarBack;
  back: SidebarBack;
}

// The *resolved* theme — what's actually painted (dockview class, root
// `.light` class, xterm palette). Distinct from `AppSettings["theme"]`
// (imported as `ThemePreference` in store/helpers.ts, where resolveTheme()
// converts one to the other), which additionally allows `"system"` — this
// is always one of the two concrete values that preference resolves to.
// Named ResolvedTheme, not Theme, so it cannot be mistaken for the shared
// settings `Theme` it is resolved from (#2412).
export type ResolvedTheme = "dark" | "light";

// Back-compat alias other files already import from store.ts.
export interface TerminalPrefs {
  fontSize: number;
  cursorStyle: AppSettings["terminal"]["cursorStyle"];
  scrollback: number;
}

// Issue #3013 — an open New session launcher (SessionLauncher.tsx). `target`
// is where the session should land: `projectId` preselects the project (a
// sidebar project's "+", a pane's split, a palette entry); `half` is the
// fold's left or right half. Null while the launcher is closed.
export interface LauncherTarget {
  half?: "left" | "right";
  projectId?: number;
  // #3054 — a launcher entry chosen in the command palette (an agent, a
  // shell or a script, by its `Launcher.id`): preselected, and the launch
  // button takes focus so Enter launches it.
  launcherId?: string;
  // #3054 — a pane's "Split right"/"Split down": the session lands next to
  // this pane instead of through the normal open path.
  split?: SplitRequest;
}

export interface LauncherRequest {
  target: LauncherTarget | null;
  // Distinct per open, so a surface that stays mounted between opens (the
  // touch sheet) can start each one with fresh choices.
  seq: number;
}

// A pane's split-right/split-down action (PaneHeaderActions.tsx, a dockview
// `rightHeaderActionsComponent`, and PaneActionsMenu.tsx) can't receive
// custom props from App.tsx — dockview owns that component's render — so it
// opens the launcher through the store with this as its target (#3054); App's
// launch handler places the session beside `referencePanelId`.
export interface SplitRequest {
  referencePanelId: string;
  direction: "right" | "below";
}

export interface ProjectsSlice {
  projects: Project[];
  // Per-project saved URLs (issue #109), keyed by project id.
  projectUrls: Record<number, ProjectUrl[]>;
  // Separates the three states an empty project list can be in: still
  // loading, loaded-and-genuinely-empty, and failed. Before these existed
  // the sidebar's first-run empty state covered all three, so a failed
  // fetch looked like a fresh install (audit finding 14).
  projectsLoaded: boolean;
  // The failure message from the last failed listProjects(), or null. Set
  // on failure and cleared on the next success.
  projectsError: string | null;
  refreshProjects: () => Promise<void>;
  createProject: (
    name: string,
    cwd: string,
    hostId?: string,
    // Issue #1723 / roadmap 8.9 — the placement opt-in rides in the same
    // bag (see CreateProjectPlacementOptions).
    opts?: CreateProjectDirOptions & CreateProjectPlacementOptions,
  ) => Promise<CreateProjectResult>;
  updateProject: (
    id: number,
    patch: Partial<
      Pick<
        Project,
        | "name"
        | "cwd"
        | "devServerUrl"
        | "defaultAgent"
        | "defaultReviewAgent"
        | "mergeOnApprove"
        | "autoApprove"
        | "pushTaskBranchOnFailure"
        | "allowCrossProjectSpawn"
        | "crossProjectTargets"
        | "acceptsChildrenFrom"
        | "acceptsChildrenFromList"
        | "acceptsMessagesFrom"
        | "acceptsMessagesFromList"
        | "maxAutoReturnRounds"
        | "autoClaim"
        | "maxConcurrentTasks"
        | "priority"
        | "conventionalCommitTitles"
        | "autoTagRelease"
        | "injectAgentGuide"
        | "injectProjectBriefing"
        | "injectWorkflowConventions"
        | "suppressConventionsInjectionAfterScaffold"
        // Issue #1723 / roadmap 8.9 — the placement mode is writable too.
        | "placement"
        // Issue #1951 follow-up — per-host paths of the project's checkout.
        | "hostCwds"
        // Issue #2241 — the placement steering flags are writable too.
        | "placementConstraints"
        | "preProvision"
        // The per-project git identity override is writable too.
        | "gitIdentity"
        // Issue #2245 — the worktree/clone setup recipe is writable too.
        | "setupRecipe"
      >
    > &
      CreateProjectDirOptions,
  ) => Promise<CreateProjectResult>;
  deleteProject: (id: number) => Promise<void>;
  refreshProjectUrls: (projectId: number) => Promise<void>;
  addProjectUrl: (
    projectId: number,
    label: string,
    url: string,
    favorite?: boolean,
  ) => Promise<ProjectUrl>;
  updateProjectUrl: (
    projectId: number,
    urlId: number,
    patch: Partial<Pick<ProjectUrl, "label" | "url" | "favorite">>,
  ) => Promise<void>;
  deleteProjectUrl: (projectId: number, urlId: number) => Promise<void>;
}

export interface SessionsSlice {
  sessions: Session[];
  // Independent review finding (PR #430) — the auto-open-child-panel effect
  // in App.tsx needs to distinguish "sessions is [] because nothing has
  // loaded yet" from "sessions is [] because there are none," the same
  // reason settingsLoaded exists. Without it, that effect's one-time
  // seed could latch against an empty list on the very first render (before
  // the initial GET /api/sessions resolves), then treat every real
  // pre-existing child as newly-arrived on the next tick and force-open all
  // of their panels.
  sessionsLoaded: boolean;
  // Design's "whole backend down" state (States doc section 04) — flips
  // false after BACKEND_UNREACHABLE_THRESHOLD consecutive session-fetch
  // failures, true again the moment one succeeds. See
  // consecutiveSessionFetchFailures (slices/sessions.ts) for why this lives
  // outside any one specific call site.
  backendReachable: boolean;
  // Distinct from backendReachable — a gateway forward-auth session expiry
  // (api/client.ts's AuthExpiredError) is neither "backend down" nor
  // something a plain retry can fix, so App.tsx renders a different banner
  // for it (correct copy, a real recovery action) instead of folding it
  // into the generic unreachable state. Set on the first AuthExpiredError
  // that reaches refreshSessions() *after* the reload guard has already
  // fired once this session — before that, client.ts's own top-level
  // reload handles recovery invisibly and this never becomes visible UI.
  sessionExpired: boolean;
  refreshSessions: () => Promise<void>;
  createSession: (
    projectId: number,
    command: string,
    opts?: {
      name?: string;
      nameLocked?: boolean;
      cwd?: string;
      kind?: "terminal" | "dock";
      // #2494 — which dock control a `kind: "dock"` session runs.
      dockControlId?: string;
      worktree?: { baseRef: string; branchName?: string } | { branch: string };
      worktreeRefresh?: boolean;
      skipPermissions?: boolean;
      // Issue #822 — a dock control's own env, forwarded verbatim.
      env?: Record<string, string>;
      // Issue #1424 — see api/sessions.ts's createSession opts for the full
      // doc comment; kept in sync with it by convention, not by import (this
      // interface is the store slice's own contract, api/sessions.ts is the
      // HTTP layer's).
      model?: string;
      // See api/sessions.ts's createSession opts.
      seedPrompt?: string;
      // Issue #2237 — the launcher's host target; see api/sessions.ts.
      targetHostId?: string;
      placement?: "auto";
      isolate?: boolean;
    },
  ) => Promise<Session>;
  renameSession: (id: number, name: string) => Promise<void>;
  handoffSession: (id: number, options: HandoffSessionOptions) => Promise<Session>;
  setSessionWatchPr: (id: number, watchPr: boolean) => Promise<void>;
  deleteSession: (id: number, cascade?: "kill" | "detach") => Promise<void>;
  promoteSession: (
    id: number,
    opts: { baseRef: string; branchName?: string; seedPrompt?: string },
  ) => Promise<PromoteSessionResponse>;
  declinePromote: (id: number, reason?: string) => Promise<void>;
  restoreSession: (id: number) => Promise<RestoreSessionResponse>;
  // Restored in this tab: the old session id → its replacement's.
  restoredAs: Record<number, number>;
  // Starts the ~4s session-status poll (paused while the tab is hidden) and
  // returns a cleanup function — called once from App.tsx's mount effect.
  // Kept as a store action (rather than plain App.tsx setInterval) so any
  // consumer of `sessions` gets the same live-refresh guarantee. Also
  // throttles the git-refs and tasks refreshes onto this same tick (see the
  // implementation's own doc comment) — cross-slice, but the session-status
  // poll is the natural owner of "what runs on every tick."
  startLiveRefresh: () => () => void;
}

export interface GitSlice {
  // Per-project git status (issue #76), keyed by project id — powers the
  // Source Control's own live re-poll plus the sidebar dirty badge and pane-tab
  // branch label's dirty ("*") marker. `null` means "fetched, not
  // applicable" (not a repo, or an unreachable remote host); a missing key
  // means "not fetched yet" (e.g. right after a project is created, before
  // the next tick). Absent entirely from the "whole backend down" failure
  // counter (SessionsSlice's own consecutiveSessionFetchFailures) — a
  // single project's git status being unavailable is routine, not a signal
  // the backend itself is down.
  gitStatuses: Record<number, GitStatus | null>;
  // Why a project's git status is unavailable although it is a repo (issue
  // #1602). Replaced wholesale by every batch refresh — a project that
  // recovers drops out of it.
  gitProblems: Record<number, GitStatusProblem>;
  // Per-session git status (issue #202) — same semantics as gitStatuses
  // above, keyed by session id instead of project id. Most sessions share
  // their project's own cwd (and therefore its status); a session running
  // in a distinct worktree gets its own entry here, computed against its
  // own effective cwd server-side (routes/projects.ts's
  // resolveSessionCwdTargets). Powers SessionRow's row 3.
  sessionGitStatuses: Record<number, GitStatus | null>;
  // Per-session diff stats (issue #202, greenfield) — files-changed +
  // insertions/deletions against HEAD for a session's own effective cwd.
  // Same "missing key = not fetched yet, null = fetched but nothing to
  // show" convention as gitStatuses/sessionGitStatuses above.
  gitDiffStats: Record<number, GitDiffStats | null>;
  // Branches + worktrees per project (issue #162/#202), keyed by project
  // id — fetched on the slower refreshGitRefs cadence (see that action's
  // own doc comment), not the 4s git-status tick, since a worktree/branch
  // list changes far less often than working-tree status (git-refs.ts's
  // own on-demand-fetch comment). Powers SessionRow's worktree label:
  // matching a session's effective cwd against this project's own
  // `worktrees` array. `undefined` means "not fetched yet, or genuinely not
  // a git repo" — this feature only ever treats both as "nothing to show,"
  // so unlike gitStatuses there's no need for a separate `null` state here.
  gitBranchesByProject: Record<number, GitBranchesResult | undefined>;
  // Project ids whose git-refs batch entry has been answered (including
  // `null` for non-repos), distinguishing "not fetched yet" from
  // "fetched, durably nothing to show" since `gitBranchesByProject` maps
  // `null` to `undefined`.
  gitRefsLoadedIds: Record<number, true>;
  // Per-project open-PR list (issue #102/#202), same refreshGitRefs cadence
  // as gitBranchesByProject above. SessionRow matches a session's own
  // branch (from its GitStatus) against this array's `headBranch` fields
  // client-side, rather than firing one filtered `?branch=` request per
  // session (see api.ts's getProjectGitHubPRs doc comment).
  prsByProject: Record<number, GitHubPRsStatus | undefined>;
  // Default-branch CI per project, filled by the same refreshGitRefs batch
  // (computed server-side by the GitHub poller). `undefined` covers both "not
  // known yet" and "no CI signal"; the right-sidebar GitHub rail badge reads it.
  defaultBranchCiByProject: Record<number, NonNullable<GitHubCiStatus> | undefined>;
  // `includeExited` also requests exited sessions (the slow cadence, #2991).
  refreshGitStatuses: (opts?: { includeExited?: boolean }) => Promise<void>;
  // Issue #202's other two git-refresh actions — see their own
  // implementations for the cadence each runs on.
  refreshGitDiffStats: (opts?: { includeExited?: boolean }) => Promise<void>;
  // `projectIds` omitted refreshes every project (and prunes ones that no
  // longer exist); passed, it scopes the refetch to just those — see this
  // action's own implementation in slices/git.ts for why.
  refreshGitRefs: (projectIds?: number[]) => Promise<void>;
  fetchProjectGit: (projectId: number, sessionId?: number, hostId?: string) => Promise<void>;
  pullProjectGit: (
    projectId: number,
    sessionId?: number,
    hostId?: string,
    deferRefresh?: boolean,
  ) => Promise<GitPullResult>;
  // Issue #1851 — the read-only clone health check.
  checkProjectGitHealth: (projectId: number, target?: CheckoutTarget) => Promise<CloneHealth>;
  // Issue #1896 — the read-only PLAN of what the repair would do, and the
  // repair itself. The plan touches nothing; the repair moves files inside
  // .git/objects and rewrites the worktree indexes, so it is a separate,
  // explicitly-confirmed call.
  planProjectGitRepair: (projectId: number, target?: CheckoutTarget) => Promise<RepairPlan>;
  repairProjectGitRepair: (projectId: number, target?: CheckoutTarget) => Promise<RepairOutcome>;
  toggleAutoFetch: (projectId: number, value: boolean | null) => Promise<void>;
  gitRefreshTrigger: number;
  bumpGitRefreshTrigger: () => void;
}

export interface GithubCacheEntry {
  data: unknown;
  /** 0 marks the entry stale (a WS event for its project) — refetched on next use. */
  fetchedAt: number;
  error: string | null;
}

export interface GithubSlice {
  // Counter bumped by GitHub WS onmessage so components can re-fetch
  // PR/CI data when an event arrives from the backend.
  // Per project (issue #1970): an event for one project no longer re-fetches
  // every other mounted project's panels.
  prsRefreshTriggerByProject: Record<number, number>;
  // Keyed stale-while-revalidate cache for the GitHub views (status, PRs, PR
  // detail, CI jobs, issues), see store/slices/github.ts and githubResources.ts.
  githubCache: Record<string, GithubCacheEntry>;
  /** The project's GitHub requests currently in flight (settle when each finishes). */
  githubInFlight: (projectId: number) => Promise<unknown>[];
  // Resolves the cached value when fresh, else fetches (deduped per key).
  // `force` skips the freshness check; a failure keeps the previous data.
  githubFetch: <T>(key: string, fetcher: () => Promise<T>, force?: boolean) => Promise<T>;
  // Warm the cache for a project's panel (status, PRs, first issues page).
  prefetchGithubProject: (projectId: number) => void;
  // Drop a project's in-flight requests, mark its cache stale and bump its
  // refresh trigger. The WS handler and the sidebar Refresh button share it.
  refreshGithubProject: (projectId: number) => void;
  // Warm one PR's detail (PR row hover).
  prefetchGithubPr: (projectId: number, number: number) => void;
  // The Issues view's filters/paging and open issue, kept across drill-in/back.
  githubOpenIssueByProject: Record<number, number | null>;
  setGithubOpenIssue: (projectId: number, number: number | null) => void;
  githubIssueUiByProject: Record<number, GithubIssueUi>;
  patchGithubIssueUi: (projectId: number, patch: Partial<GithubIssueUi>) => void;
  // Phase 2 — GitHub WebSocket connection and project subscription for
  // real-time PR/CI updates.
  githubWSConnected: boolean;
  connectGitHubWS: () => () => void;
  subscribeToGitHubProject: (projectId: number) => void;
  unsubscribeFromGitHubProject: (projectId: number) => void;
}

export interface TaskViewsSlice {
  /** A view the board has yet to apply: the command palette asked for it. */
  taskViewRequest: string | null;
  requestTaskView: (id: string | null) => void;
  /** Re-reads the saved views, which another device may have changed. */
  refreshTaskViews: () => Promise<void>;
  /** Applies `change` to the server's list and saves it. Rejects on failure. */
  saveTaskViews: (change: (views: SavedTaskView[]) => SavedTaskView[]) => Promise<SavedTaskView[]>;
}

export interface TasksSlice {
  // Phase 6 Task Master (6.5/#218) — the full task board's backing list.
  // taskMasterEnabled (settings.taskMaster.enabled) no longer gates whether this is
  // fetched at all (6.9/#233: the local board works regardless — see the
  // roadmap's Flag semantics decision); it only gates whether Claim/
  // Approve/Reject render as enabled in the UI.
  tasks: Task[];
  taskMasterEnabled: boolean;
  // The deploy-time MULLION_TASK_LABEL; `null` until the first refreshTasks()
  // call's server-info fetch lands.
  taskMasterEnv: ServerInfo["taskMasterEnv"] | null;
  // Same "distinguish not-yet-loaded from genuinely empty" reasoning as
  // sessionsLoaded, for UnifiedBoard.tsx's task board specifically:
  // without it, its "No tasks yet." empty state (tasks.length === 0) flashed
  // on every single board open, since refreshTasks() is called fresh on
  // mount and tasks starts as []. Flips true on the first refreshTasks()
  // ATTEMPT, not the first success — see that function's own comment for
  // why that has to differ from sessionsLoaded's success-only semantics.
  tasksLoaded: boolean;
  // The failure message from the last failed listTasks(), or null.
  //
  // A failed task fetch used to be indistinguishable from an empty task
  // list: the board rendered "No tasks yet." and invited the user to
  // create one, which is actively misleading when the real cause is that
  // the fetch failed (audit finding 15). This is what lets the board say
  // what actually happened.
  tasksError: string | null;
  // Phase 6 Task Master (6.5/#218) — refreshes the task list (always) and,
  // once per page load, taskMasterEnv (slices/tasks.ts says why only once).
  refreshTasks: () => Promise<void>;
  // Local-board CRUD (6.9/#233) — works regardless of taskMasterEnabled.
  createTask: (
    projectId: number,
    title: string,
    body?: string | null,
    opts?: { agent?: string | null; reviewAgent?: string | null },
  ) => Promise<Task>;
  updateTask: (
    id: number,
    patch: {
      title?: string;
      body?: string | null;
      status?: "backlog" | "ready";
      boardOrder?: number;
      agent?: string | null;
      reviewAgent?: string | null;
      // The host the worker must run on; null clears the choice.
      hostOverride?: string | null;
      // #2491 — task-level model choices; null clears one.
      model?: string | null;
      smallModel?: string | null;
      reviewerModel?: string | null;
    },
    undo?: string,
  ) => Promise<Task>;
  deleteTask: (id: number, opts?: { force?: boolean }) => Promise<void>;
  // #1015 (archive)
  archiveTask: (id: number) => Promise<Task>;
  unarchiveTask: (id: number) => Promise<Task>;
  // #746 — a single call (server-capped at 20 rows); the caller loops on
  // `result.remaining > 0` to finish a larger sweep. See TasksToolbar.tsx's
  // own "Clear done" handler.
  clearDoneTasks: (opts?: {
    projectIds?: number[];
    deleteBranches?: boolean;
  }) => Promise<ClearDoneResult>;
  // Task-claim queueing (rate-limit-storm fix) — queues a ready task
  // (status stays `ready`, `queuedAt` set) and returns the updated Task row. Dispatch (the
  // actual worktree/session spawn) happens asynchronously; watch the task's
  // status via refreshTasks()/the /ws/tasks channel for when it starts.
  claimTask: (
    id: number,
    opts?: { agent?: string | null; reviewAgent?: string | null },
  ) => Promise<Task | null>;
  // #4218 — the question claimTask is waiting on (claimPrerequisites.ts).
  claimPrompt: ClaimPrompt | null;
  // The same question once for a whole batch of `count` claims.
  askBatchPrerequisites: (
    count: number,
    list: TaskPrerequisiteList | null,
    loadError: string | null,
  ) => Promise<number[] | null>;
  // Takes a queued task out of the queue.
  unclaimTask: (id: number, undo?: string) => Promise<Task>;
  // A drop in Ready or among the queued cards; resolves to why the card did not
  // land where it was dropped, else null.
  placeTask: (
    id: number,
    target: { beforeTaskId?: number | null; afterTaskId?: number | null },
    undo?: string,
  ) => Promise<string | null>;
  // Sets or removes the "Do next" mark.
  setDoNext: (id: number, on: boolean, undo?: string) => Promise<void>;
  // reviewing -> done: pushes the branch, opens a PR, closes the issue.
  // #1020 — `force` bypasses the tracking-epic warning (#1020 advisory,
  // server returns 409 for an approve that would close a tracking epic with
  // open sub-issues; the UI re-prompts and re-issues with `force: true`).
  approveTask: (id: number, opts?: ApproveTaskOptions) => Promise<Task>;
  // "Merge now" / "Retry merge" — re-arms the merge sweep for a `done` task
  // with a linked PR.
  mergeTask: (id: number, opts?: { overrideNonRequiredChecks?: boolean }) => Promise<Task>;
  approveWorkflowChange: (id: number, sha: string) => Promise<void>;
  dismissWorkflowChange: (id: number) => Promise<void>;
  adoptRemoteHead: (id: number) => Promise<Task>;
  // reviewing -> in_progress: optional feedback, re-seeds the worker if its
  // session already exited.
  rejectTask: (id: number, feedback?: string) => Promise<Task>;
  // #483 — failed -> ready: queues a resume on the preserved branch; it
  // starts when a slot is free. Same return shape as claimTask.
  retryTask: (
    id: number,
    opts?: { agent?: string | null; reviewAgent?: string | null },
  ) => Promise<Task>;
  // #3194 — abandons a retry that is waiting for its original host (the
  // preserved branch is there and not on origin) and re-queues the task as a
  // new claim. The branch stays on that host, with its commits.
  startFreshTask: (id: number) => Promise<Task>;
  approveProposal: (id: number, seen: { title: string; body: string | null }) => Promise<Task>;
  dismissProposal: (id: number) => Promise<Task>;
  // #483 — reviewing -> failed: the other resolver of a reviewing task.
  giveUpTask: (id: number, reason?: string) => Promise<Task>;
  // Issue #1345 — reviewing -> reviewing: re-arms a task stuck on
  // lastReviewVerdict === "inconclusive", the operator-facing counterpart
  // to #1346's automatic rearm sweep.
  reReviewTask: (id: number) => Promise<Task>;
  rerunFailedJobsTask: (id: number) => Promise<void>;
  // #488 — connects the single /ws/tasks channel once (App.tsx's mount
  // effect, alongside startEventsStream), triggering a debounced
  // refreshTasks() on every live transition event. Not a data channel like
  // startEventsStream — see tasksClient.ts's own doc comment.
  startTasksStream: () => () => void;
}

export interface EventsSlice {
  // Phase 1's notification event model (issue #166) — accumulated events
  // from the /ws/events push channel (eventsClient.ts), keyed by sessionId
  // and bounded per session (EVENTS_PER_SESSION_CAP). Deduped by `seq` so a
  // reconnect's replay batch (which can re-deliver events this store
  // already has — see startEventsStream) never double-counts. Fed
  // independently of, and in addition to, the existing 4s poll — see
  // SessionsSlice's startLiveRefresh, which stays exactly as-is.
  events: Record<number, NotificationEvent[]>;
  // Client-side half of the 1.1 read cursor (issue #166's `lastSeenSeq`,
  // server-side in pty-manager.ts). Keyed by sessionId; a missing key means
  // "nothing seen yet" (unread = every buffered event). Advanced via
  // markEventSeen (a local user action, echoed to the server), and also via
  // two server-driven paths added by issue #1427 (store/helpers.ts):
  // mergeCursorsFrame, applied once per session whenever the `cursors` frame
  // arrives right after (re)connect, and applyLiveSeen, applied to every
  // live cross-client "seen" broadcast for the rest of the connection's
  // life. Never decremented directly, but a `cursors` frame CAN move this
  // backward for one session — see mergeCursorsFrame's own doc comment for
  // why that's correct, not a regression, when the backend has restarted.
  //
  // Deliberately NOT persisted to localStorage: issue #1427 made the read
  // cursor server-owned instead (the whole point of the `cursors`/`seen`
  // frames), so a device's own local value is only ever a cache of what the
  // server already knows — persisting it here would just be a second,
  // redundant source of truth to keep in sync. `dismissedEventKeys` below
  // IS persisted, because a dismiss has no server counterpart at all.
  lastSeenSeq: Record<number, number>;
  // Issue #169's other half of per-event state: an explicit "dismiss" —
  // remove from the notification panel's feed, never resurface — which is
  // deliberately NOT the same operation as "read". `lastSeenSeq` above
  // answers "has the user seen this" (monotonic, coexists with the tab
  // badge); this answers "should this even still be listed" and can flag an
  // individual event anywhere in a session's history, in any order, without
  // touching the read cursor. Keyed by `eventKey(sessionId, seq, ts)` since
  // `seq` alone isn't unique across sessions, and — since issue #1427 —
  // isn't even unique within one session across a backend restart (the
  // server's own seq counter resets then; `ts` breaks the tie). Persisted
  // to localStorage (lib/persistedState.ts's readDismissedEventKeys/
  // writeDismissedEventKeys, issue #1427) and capped at
  // DISMISSED_EVENT_KEYS_CAP (store/helpers.ts) — unlike `events`/
  // `lastSeenSeq`, a dismiss has no server counterpart to fall back on
  // (the underlying event itself isn't persisted past the backend's own
  // ring buffer + replay-on-connect window either), so it would otherwise
  // be lost on every reload.
  dismissedEventKeys: Record<string, true>;
  // Connects the single /ws/events channel once (App.tsx's mount effect,
  // alongside startLiveRefresh/startThemeWatch) and returns a cleanup
  // function. Not per-pane — one connection covers every session.
  startEventsStream: () => () => void;
  // Advances a session's read cursor — both the local `lastSeenSeq` (so
  // unread counts recompute immediately, even while the events channel is
  // momentarily disconnected) and the server's own cursor via the "seen" WS
  // message (a no-op while disconnected — see eventsClient.ts's sendSeen doc
  // comment). The shared primitive 1.3's tab badges (PaneTab.tsx) and 1.4's
  // event feed both consume; only ever advances (a smaller `seq` than what's
  // already recorded is ignored), mirroring the server's own monotonic
  // `lastSeenSeq`.
  markEventSeen: (sessionId: number, seq: number) => void;
  // Issue #1429 — advances a session's read cursor to its own current max
  // buffered seq (events[sessionId] is kept seq-ascending by addEvent, so
  // the last entry IS the max — PaneTab.tsx's own mark-seen effect already
  // relies on this same invariant). The one shared "mark this session as
  // fully read" primitive every explicit-open call site now uses (the
  // desktop/phone notification rows, "Mark all read", the push/deep-link/
  // requestOpenSession session openers) instead of each duplicating its own
  // `.reduce(Math.max...)`. A no-op when the session has no buffered
  // events (nothing to mark). Deliberately just `markEventSeen` under the
  // hood — it does NOT touch server-side session.attention (issue #1430's
  // separate acknowledge concept); a passive view (PaneTab's own active-tab
  // effect, SessionTimeline while visible) advancing the read cursor is not
  // the same as a user's explicit action, so #1430 hangs its own ack calls
  // off the explicit call sites directly, not off this shared primitive.
  markSessionRead: (sessionId: number) => void;
  // Issue #169's "dismiss" action — flags one event as permanently removed
  // from the notification feed (see `dismissedEventKeys` above for why this
  // is deliberately separate from markEventSeen/lastSeenSeq). Idempotent;
  // dismissing an already-dismissed (sessionId, seq) is a no-op re-set.
  dismissEvent: (sessionId: number, seq: number) => void;
  // Hermes review, PR #717 — batched sibling of dismissEvent() for
  // NotificationBell.tsx's folded-row dismiss (a collapsed ×N row shares one
  // dismiss action across all its seqs). A single `set()` call instead of N
  // sequential ones, each of which would otherwise re-spread the whole
  // `dismissedEventKeys` map.
  dismissEvents: (sessionId: number, seqs: number[]) => void;
  // Issue #1430 — the server-side "acknowledge" call every EXPLICIT read
  // action fires alongside its own markSessionRead/markEventSeen/
  // dismissEvents call (row open, Mark read, Read all, Dismiss —
  // NotificationBell.tsx, useSessionDeepLink.ts, useOpenSessionRequest.ts,
  // App.tsx's push-open path). Clears non-blocking attention only — a 409
  // for a still-blocking kind (its own dedicated resolve route is what's
  // actually needed) is an expected, silent outcome, not surfaced to the
  // caller. Fire-and-forget: see AttentionTracker.acknowledgeAttention's
  // own doc comment (backend) for the exact semantics, and this file's
  // markSessionRead doc comment above for why this is a SEPARATE action
  // rather than folded into it.
  ackAttention: (sessionId: number) => void;
}

export interface WorkspacesSlice {
  workspaces: Workspace[];
  groups: Group[];
  refreshWorkspaces: () => Promise<void>;
  refreshGroups: () => Promise<void>;
  createWorkspace: (name: string) => Promise<Workspace>;
  renameWorkspace: (id: number, name: string) => Promise<void>;
  deleteWorkspace: (id: number) => Promise<void>;
  setWorkspaceGroup: (id: number, groupId: number | null, position?: number) => Promise<void>;
  // Batched drag-and-drop commit (Phase 4d) — one PATCH per row that
  // actually changed (see reorder.ts's computeReorder), applied
  // optimistically to local state before the PATCHes resolve so a dropped
  // row doesn't visually snap back to its pre-drop order for the
  // round-trip duration, then a single refresh once every PATCH settles.
  // Deliberately NOT implemented by looping setWorkspaceGroup — that would
  // refetch once per row instead of once total.
  reorderWorkspaces: (updates: ReorderUpdate[]) => Promise<void>;
  // Fire-and-forget from App.tsx's debounced autosave — saves the layout
  // and patches the local workspaces array with the server's response so
  // the restore effect (App.tsx:281) reads fresh data on workspace switch.
  // Does NOT trigger a full workspaces refresh (called frequently).
  // Sends the revision adopted or last saved (#4427), one save per workspace
  // at a time. A 409 is kept in layoutConflicts until the user chooses.
  saveWorkspaceLayout: (
    id: number,
    layout: Record<string, unknown>,
  ) => Promise<"saved" | "conflict" | "failed">;
  // #4427 — the server's copy, after this tab's own saves of it have landed;
  // the copy in memory if that fails or takes too long.
  fetchWorkspaceForRestore: (id: number) => Promise<Workspace | undefined>;
  // The grid now shows this copy: later saves start from its revision.
  adoptLayoutRevision: (workspace: Workspace) => void;
  // Workspace id -> the rejected layout.
  layoutConflicts: Record<number, Record<string, unknown>>;
  // Set to make the restore effect load that workspace again.
  layoutReload: { id: number } | null;
  // Restores that workspace's layout again if it is the one on screen.
  reloadLayout: (id: number) => void;
  // The server's copy, only when its revision is not the one on screen.
  fetchNewerLayout: (id: number) => Promise<Workspace | undefined>;
  resolveLayoutConflict: (id: number, choice: "load" | "keep") => Promise<void>;
  // #3537 — replaces a workspace's pinned projects. Applied optimistically,
  // then the server's row; rolled back and rethrown on failure.
  setWorkspacePinnedProjects: (id: number, pinnedProjectIds: number[]) => Promise<void>;
  createGroup: (name: string, color?: string) => Promise<Group>;
  updateGroup: (
    id: number,
    patch: Partial<Pick<Group, "name" | "icon" | "color" | "collapsed" | "position">>,
  ) => Promise<void>;
  deleteGroup: (id: number) => Promise<void>;
}

export interface HostsSlice {
  /** A fetch of the host list has succeeded, so an unknown id is a deleted host. */
  hostsLoaded: boolean;
  // Registered hosts (issue #26) — includes the always-present "local" row.
  // Fetched independently of projects/sessions since it's needed wherever a
  // host picker renders (CreateProjectModal, Sidebar's discovery flow),
  // not just Settings -> Hosts.
  hosts: Host[];
  refreshHosts: () => Promise<void>;
  /** Issue #2568 — revokes the host's machine identity for good. */
  revokeHost: (id: string) => Promise<void>;
  /** Issue #2622 — unbinds the host from the outbound channel. */
  unbindHost: (id: string) => Promise<void>;
  /** Issue #3435 — acknowledges open `replaced` identity events for a host. */
  acknowledgeHostIdentityReplacement: (id: string) => Promise<void>;
  updateHost: (
    id: string,
    // Issue #1725 / roadmap 8.11 — `drained` parks the host (it takes no
    // new work) or un-parks it. A flag, not an action: nothing is
    // terminated.
    patch: Partial<{
      name: string;
      drained: boolean;
      role: HostEditableRole;
      // Issue #4016 — per-host Task Master worker cap; null = no limit.
      maxConcurrentTasks: number | null;
      backgroundCpuPercent: number | null;
      backgroundMemoryPercent: number | null;
      backgroundCpuBorrowPercent: number | null;
    }>,
  ) => Promise<void>;
  // Rejects with the same conflict Error api.deleteHost throws (still-owns-
  // projects) unless `cascade` is passed — the caller (Settings -> Hosts) is
  // responsible for catching that and offering the cascade retry, matching
  // the design of the underlying DELETE /api/hosts/:id endpoint.
  deleteHost: (id: string, opts?: { cascade?: boolean }) => Promise<void>;
  /** Issue #4988 — shown at once; rejects, and reloads, when it was not saved. */
  updateHostSettings: (id: string, change: HostValues) => Promise<HostSettingsState>;
  pingHost: (id: string) => Promise<boolean>;
}

export interface DevicesSlice {
  // Android device panel rows (issue #1326) — host-global like Host above,
  // fetched independently of projects/sessions. Unfiltered: a stopped row
  // (`status: "killed"`) is still a real device you can start again, so it
  // stays listed — only deleteDevice removes a row, and then it's gone
  // from every surface. Consumers filter as their own surface requires.
  devices: Device[];
  // True once the first refreshDevices() has resolved. `devices` starting
  // as `[]` is ambiguous ("nothing loaded yet" vs "genuinely empty"), and
  // useWorkspacePersistence's stale-panel sweep needs the distinction to
  // prune a restored device panel whose row was DELETED without
  // mass-closing every device panel while the list is still loading.
  devicesLoaded: boolean;
  // When the request behind the last APPLIED devices list was issued
  // (Date.now(), 0 = never). An open DevicePane skips its own poll tick when
  // some poller requested the list this recently, so N panes and the sidebar
  // cost about one host fan-out per tick between them, not one each (#3540).
  // Issue time, not arrival time: a lone pane on a slow host must not skip
  // its own next tick because its last answer arrived late.
  devicesFetchedAt: number;
  refreshDevices: () => Promise<void>;
  createDevice: (avdName: string, name?: string, hostId?: string) => Promise<Device>;
  createIosDevice: (udid: string, name?: string, hostId?: string) => Promise<Device>;
  // GET /api/devices/discovered (issue #1378) — not stored in the slice,
  // PairDeviceFlow keeps the scan results in its own local state.
  listDiscovered: (hostId?: string) => Promise<DiscoveredDevice[]>;
  // Atomic pair + connect + insert (issue #1378), the physical-device
  // counterpart to createDevice.
  pairAndConnect: (body: PairAndConnectBody) => Promise<Device>;
  // A QR pairing session created a device (#3745): refresh the list as a
  // mutation here would, so the new row shows without waiting for a poll.
  notePhonePaired: () => void;
  // Makes sure a device is running: flips a stopped row back to "active"
  // and spawns/reconnects/reattaches behind it (POST /api/devices/:id/start).
  startDevice: (id: number) => Promise<Device>;
  // Stops a device WITHOUT dropping its row (POST /api/devices/:id/stop) —
  // the reversible half of the lifecycle.
  stopDevice: (id: number) => Promise<void>;
  // Tears the device down AND removes its row (DELETE /api/devices/:id) —
  // irreversible, hence its own verb rather than an option on stopDevice.
  deleteDevice: (id: number) => Promise<void>;
  // Edits a physical device's stored adb address in place (issue #1347) —
  // reconnects against the new address without losing the row's id/name/
  // history, unlike deleteDevice+createDevice. A stopped row's edit is
  // persisted only (no implicit start).
  updateDeviceAddress: (id: number, address: string) => Promise<Device>;
  /** Each device's orientation when its pane or view last decoded a frame
   *  (#3748), by device id. Opening a device reads it: a portrait one shows
   *  its screen in the right sidebar's Devices view, a landscape one opens as
   *  a grid pane. Persisted, so a reload keeps it. */
  deviceOrientations: Record<number, DeviceOrientation>;
  noteDeviceOrientation: (id: number, orientation: DeviceOrientation) => void;
}

export type DeviceOrientation = "portrait" | "landscape";

// What the right sidebar's Devices view shows (#3744). App-wide, not local to
// the view: switching rail views, or a fold crossing layout tiers, remounts
// it, and must not drop a pairing in progress. Closing the sidebar ends a
// pairing or an emulator form (closeRightSidebar), as it does the other
// drill-ins, but keeps a device's screen (#3748), which is also persisted so a
// reload comes back to it. A union: each mode the view can show is a member.
export type DevicesViewState =
  { mode: "list" } | { mode: "pair" } | { mode: "emulator" } | { mode: "screen"; deviceId: number };

export interface UiSlice {
  // The full server-persisted preferences blob (Settings modal's "Everything
  // wired now" rework — see .claude/plans/i-want-to-rework-delegated-bonbon.md).
  // Seeded with DEFAULT_SETTINGS synchronously at store creation so every
  // consumer has a sane value immediately; hydrateSettings() overwrites it
  // with the server's copy once GET /api/settings resolves.
  settings: AppSettings;
  settingsLoaded: boolean;
  /** A whole round of initial loads failed; only meaningful while not loaded. */
  settingsLoadFailed: boolean;
  settingsLoadNonce: number;
  retrySettingsLoad: () => void;
  // Derived read-only slices of `settings`, kept as real state fields (not
  // getters) so existing `useDashboardStore((s) => s.theme)`-style reactive
  // selectors across the app keep working unchanged.
  theme: ResolvedTheme;
  terminalPrefs: TerminalPrefs;
  hideEndedSessions: boolean;
  // #9 — off by default: a task-linked session (a "killed" one is already
  // filtered out unconditionally, before this check even runs — see
  // Sidebar.tsx's own filter) stays hidden from the sidebar unless toggled.
  showTaskSessions: boolean;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  // Right sidebar: `rightSidebarView` is the last-active view id (kept while
  // closed so toggling reopens it), `rightSidebarOpen` whether the panel is
  // showing. The panel is always docked (#3006).
  rightSidebarView: string;
  rightSidebarProjectRequest: { projectId: number; nonce: number } | null;
  /** The rail's Browser view (#3372): its mode and preview, kept here so a
   *  close, another view or crossing 1100px does not lose them. */
  railBrowser: RailBrowserState;
  /** The right sidebar's Devices view: its list, the pairing flow (#3744) or
   *  a device's screen (#3748). */
  devicesView: DevicesViewState;
  /** A one-shot "show History scoped to this" request (Source Control's View
   *  in History); the History view applies it, then clears it. */
  rightSidebarHistoryRequest: { projectId: number; scope: string; nonce: number } | null;
  /** A one-shot "show this branch's detail" request ("Reveal in Git" from a
   *  session row); the Source Control view applies it, then clears it. */
  rightSidebarBranchRequest: { projectId: number; branch: string; nonce: number } | null;
  /** Same one-shot shape, for the Source Control view's prune preview (palette). */
  rightSidebarPruneRequest: { projectId: number; nonce: number } | null;
  /** The PR open in each project's GitHub view drill-in (absent/null = the
   *  list). In the store, not the panel, so it survives switching sidebar
   *  views and so a session row can open it before the panel is mounted. */
  githubOpenPrByProject: Record<number, number | null>;
  rightSidebarOpen: boolean;
  rightSidebarWidth: number;
  // Issue #211 — see ViewMode's own doc comment.
  viewMode: ViewMode;
  /** Set when "Open session in Workspace" switched from Tasks to Workspace
   *  (#3014): the phone's back gesture then returns to Tasks, reopening the
   *  task the switch came from. Cleared by any other mode change. */
  crossLinkReturn: { taskId: number | null } | null;
  /** The notification bell's section and status filter as they were when one
   *  of its rows opened a target (#3463). The next opening of the bell
   *  restores them, once; on the phone the back gesture from the target
   *  reopens the bell (App.tsx). Cleared by a real mode change, like
   *  crossLinkReturn. In memory only: a reload closes the panel. */
  bellReturn: BellPanelState | null;
  /** Bumped to ask the bell to open itself (the phone's back from a target). */
  bellReopenSeq: number;
  /** Whether the Tasks board's new-task form is open (#3288). In the store,
   *  not the board, so the phone's tab bar "New" entry and the board's own
   *  New task button reach the same form. */
  newTaskFormOpen: boolean;
  /** Whether the factory stats page covers the Tasks board (#4484). In the
   *  store so the phone's "More" sheet can open it. */
  taskStatsOpen: boolean;
  // Local-only presentation order for Kanban cards within a column (issue
  // #211) — there's no backend field for card order in Phase 1 (a session
  // has no `position` column, unlike workspaces/groups), so this is kept as
  // in-memory UI state only, not persisted to localStorage or the server: a
  // reload legitimately re-shows a column's sessions in their natural order,
  // the same tradeoff `lastSeenSeq` already accepts (see EventsSlice's own
  // doc comment — that one now syncs from the server instead, but neither
  // touches localStorage). Keyed by KanbanBoard's column id
  // ("working" | "attention" | "finished" | "idle" | "exited"), each value
  // an ordered array of session ids — sessions not yet present in the array
  // (new arrivals) are appended at the end by KanbanBoard's own ordering
  // helper, not stored here until the user actually drags them.
  kanbanOrder: Partial<Record<KanbanColumnId, number[]>>;
  currentVersion: string | null;
  updateCheck: UpdateCheckResult | null;
  dismissedUpdateVersion: string | null;
  checkForUpdates: () => Promise<void>;
  dismissUpdate: () => void;
  // Codex `/hooks` trust status (issue #259) — null until the first check
  // resolves, same "haven't looked yet" convention as updateCheck above.
  codexHookTrust: CodexHookTrust | null;
  dismissedCodexHookTrustVersion: string | null;
  checkCodexHookTrust: () => Promise<void>;
  dismissCodexHookTrust: () => void;
  // Panel id to show a brief highlight flash on (set via triggerPanelHighlight,
  // auto-clears after HIGHLIGHT_DURATION_MS). Both the tab (PaneTab.tsx) and
  // the panel body (TerminalPanelWrapper) read this to apply the flash.
  highlightedPanelId: string | null;
  triggerPanelHighlight: (id: string) => void;
  // #3122 — panels a fold or phone open added to this desktop's workspace
  // (useApplyPendingOpens) that have not been shown here yet. PaneTab draws
  // a "new" dot on them and clears it on first activation; the hook clears
  // it when the panel is closed. Client state for this device only: never
  // written into workspaces.layout, and a reload forgets it.
  newPanelIds: string[];
  markPanelNew: (id: string) => void;
  clearPanelNew: (id: string) => void;
  activePanelId: string | null;
  setActivePanelId: (id: string | null) => void;
  // Session ids whose own pane (terminal or timeline) had focus, newest
  // first, deduplicated and capped. The Browser pane (#3371) fixes "the
  // project's last-focused session" from this when it switches to Agent's
  // browser after focus already moved to the pane itself. Client state only.
  recentSessionIds: number[];
  /** Issue #3230 — per-project, per-control selected worktree/branch value
   *  for Dock monitors, persisted in localStorage so stopping a control,
   *  remounting the Dock, or reloading the page keeps the selection. */
  dockControlWorktrees: Record<string, Record<string, string>>;
  setDockControlWorktree: (projectId: number, controlId: string, value: string) => void;
  // May reference a workspace that no longer exists (deleted in another
  // tab, or a stale localStorage value) — App.tsx is responsible for
  // falling back to first-available/create-default when that happens. Kept
  // in the ui slice (not workspaces) — it's a client-only preference
  // (localStorage-backed set/read, no server round trip), the same shape as
  // sidebarWidth/viewMode below rather than the
  // workspaces slice's server-backed CRUD.
  activeWorkspaceId: number | null;
  setActiveWorkspaceId: (id: number | null) => void;
  // The user-navigation entry point (sidebar/command-palette workspace
  // selection) — sets activeWorkspaceId AND resets viewMode to "list", so
  // switching workspaces from inside Tasks is actually visible instead of
  // happening behind the Tasks overlay. setActiveWorkspaceId itself stays
  // viewMode-agnostic on purpose — see its own call sites in App.tsx (boot/
  // repair paths, not user navigation) and this action's own doc comment in
  // store/slices/ui.ts.
  showWorkspace: (id: number) => void;
  // U4 — same "bump a counter, let subscribers refetch" shape as
  // prsRefreshTrigger (GithubSlice), just component- rather than WS-triggered:
  // DockConfigPanel calls bumpDockConfigRefreshTrigger() after a successful
  // save, and Dock.tsx's own per-project column effect (which otherwise
  // only re-fetches GET .../dock on its own ~15s poll — see docs/dock.md's
  // troubleshooting note) includes this value in its dependency array so a
  // save takes effect immediately, without waiting out the poll or a page
  // reload. Deliberately a single global counter, not a per-project map:
  // prsRefreshTrigger already establishes "one shared counter, every
  // mounted consumer re-fetches its own project's data" as this app's
  // precedent, and a dock save is rare enough that every OTHER mounted
  // column doing one harmless extra fetch isn't worth a per-project map's
  // added complexity. Kept in ui (not workspaces/hosts) as a generic
  // cross-cutting UI refresh signal, the same bucket
  // notificationsPanelOpenRequest live in.
  dockConfigRefreshTrigger: number;
  bumpDockConfigRefreshTrigger: () => void;
  // Fetches GET /api/settings once (App.tsx's mount effect, alongside
  // startLiveRefresh) and merges it into `settings` + the derived fields
  // above. Safe to call more than once — always just re-syncs from the
  // server's current copy.
  hydrateSettings: () => Promise<void>;
  /** #4376 — reads the settings again; keeps the current ones on failure. */
  refetchSettings: () => Promise<void>;
  // The one write path for every preference: deep-merges `patch` into local
  // `settings` optimistically (so the UI reflects it immediately), then
  // fires a debounced PATCH /api/settings so a slider/number-field drag
  // sends one request instead of one per tick. setTerminalPrefs/
  // etc. below are thin wrappers over this for call sites that predate the
  // unified settings object.
  updateSettings: (patch: SettingsPatch) => void;
  setTerminalPrefs: (patch: Partial<TerminalPrefs>) => void;
  setHideEndedSessions: (value: boolean) => void;
  setShowTaskSessions: (value: boolean) => void;
  setSidebarCollapsed: (value: boolean) => void;
  setSidebarWidth: (value: number) => void;
  // Opens `view` (or, when it is already the open view, closes the drawer).
  toggleRightSidebarView: (view: string) => void;
  // Asks the drawer to show `projectId` (pins its project picker); the nonce
  // makes a repeat request for the same project still fire.
  openRightSidebarView: (view: string, projectId?: number) => void;
  /** Switches the Devices view between its list, the pairing flow and a
   *  device's screen. A screen is persisted (crs.devicesView). */
  setDevicesView: (view: DevicesViewState) => void;
  /** The rail Browser view's switch. */
  setRailBrowserMode: (mode: BrowserMode) => void;
  /** BrowserPanel's address write-back, in the rail's Browser view. */
  setRailBrowserPreview: (preview: BrowserPanelParams) => void;
  /**
   * Opens the rail's Browser view in Preview on `preview` (null: the rail
   * project's own preview), moving the rail to `projectId` when given. What
   * every preview entry point does below 1100px (#3372).
   */
  openRailBrowserPreview: (preview: BrowserPanelParams | null, projectId?: number) => void;
  /** Opens the rail's Browser view in Agent's browser on `projectId`. */
  openRailBrowserAgent: (projectId: number) => void;
  setGithubOpenPr: (projectId: number, number: number | null) => void;
  /** Shows a PR's drill-in in the right sidebar's GitHub view. */
  openRightSidebarPr: (projectId: number, number: number, back?: SidebarBack | null) => void;
  openRightSidebarIssue: (projectId: number, number: number, back?: SidebarBack | null) => void;
  /** Opens the History rail view scoped to `scope` (`branch:<name>`, `all`, `head`). */
  openRightSidebarHistory: (projectId: number, scope: string) => void;
  clearRightSidebarHistoryRequest: () => void;
  /** Opens the Source Control view on `branch`'s detail page. */
  openRightSidebarBranch: (projectId: number, branch: string) => void;
  clearRightSidebarBranchRequest: () => void;
  /** Opens the Source Control view on its prune preview. */
  openRightSidebarPrune: (projectId: number) => void;
  clearRightSidebarPruneRequest: () => void;
  // Palette / shortcut entry point: close if open, else reopen the last view.
  toggleRightSidebar: () => void;
  closeRightSidebar: () => void;
  /** #2461 — moves a stored Tasks list off the drawer once Task Master is
   *  known to be off (see `guardTasksView`), without opening or closing it
   *  and without overwriting the stored view. */
  settleRightSidebarView: () => void;
  setRightSidebarWidth: (value: number) => void;
  setViewMode: (value: ViewMode) => void;
  /** The mode switch's keyboard path (#3009): Workspace to Tasks and back. */
  toggleViewMode: () => void;
  /** "Open session in Workspace" from a task (#3009): switch to Workspace mode
   *  and open the session there. The right sidebar's task stays selected;
   *  useClearTaskSelectionOnProjectChange keeps a task whose project the
   *  sidebar moves to. */
  openSessionInWorkspace: (sessionId: number) => void;
  /** Back from a cross-link (#3014): Tasks mode again, with the task the
   *  switch came from opened in the right sidebar. A no-op without one. */
  returnFromCrossLink: () => void;
  /** Remembers the bell's panel state for the return from a target (#3463). */
  setBellReturn: (state: BellPanelState | null) => void;
  /** Asks the bell to open itself, restoring bellReturn. */
  requestBellReopen: () => void;
  /** #3010 — per workspace, which panes show on which half between 800 and
   *  1099px. Device-local (crs.foldHalves), never in the saved layout. */
  foldHalves: Record<number, FoldHalvesState>;
  /** Which half has focus there: what the key bar and keyboard address. */
  focusedHalf: Half;
  /** Moves a pane of the active workspace to a half; `openIds` are its open
   *  tiled panes (a move that would empty the left half is refused). */
  moveToHalf: (panelId: string, half: Half, openIds: readonly string[]) => void;
  /** A right-rail session as a view tab: show it, or hide it if showing. */
  toggleRightPane: (panelId: string) => void;
  /** Shows a right-half pane, or closes the right half (null). */
  showRightPane: (panelId: string | null) => void;
  /** Records the pane shown on the left half; `used` (default) also makes
   *  it the one used last. */
  noteLeftPane: (panelId: string, used?: boolean) => void;
  noteHalfUsed: (used: LastUsed) => void;
  /** Forgets panes of the active workspace that were closed. */
  forgetFoldPanes: (closedIds: readonly string[]) => void;
  /** Remembers the terminal panes open while the halves show. */
  noteFoldOpen: (openIds: readonly string[]) => void;
  /** Drops a deleted workspace's halves assignment. */
  forgetFoldHalvesWorkspace: (workspaceId: number) => void;
  setFocusedHalf: (half: Half) => void;
  /** Whether the halves are on screen right now (800-1099px). Runtime only:
   *  App sets it; the terminal pane wrapper reads it so a session shown on
   *  the right half is not also mounted in the grid. */
  foldHalvesActive: boolean;
  setFoldHalvesActive: (active: boolean) => void;
  setNewTaskFormOpen: (open: boolean) => void;
  setTaskStatsOpen: (open: boolean) => void;
  // Replaces one severity sub-group's whole order array (UnifiedBoard.tsx's
  // ad-hoc lane computes the new array via kanban.ts's computeKanbanReorder,
  // reusing reorder.ts's computeReorder for the actual reindex math) —
  // mirrors setSidebarWidth's "component computes, store just stores" shape
  // above.
  setKanbanColumnOrder: (columnId: KanbanColumnId, order: number[]) => void;
  // #3054 — opens the launcher with the pane's project preselected and a
  // split target (see SplitRequest).
  requestSplit: (
    referencePanelId: string,
    direction: "right" | "below",
    projectId?: number,
  ) => void;
  // Issue #3013 — the New session launcher. The store cannot import
  // `canLaunchTerminal` (panelUtils.ts imports the store), so the view-mode
  // gate is applied where the launcher renders (SessionLauncherHost).
  launcherRequest: LauncherRequest | null;
  openLauncher: (target?: LauncherTarget) => void;
  // With a `seq`, closes only that open (a stale launch must not close a
  // launcher opened after it); without one, closes whatever is open.
  closeLauncher: (seq?: number) => void;
  // Issue #1429 — a desktop OS notification's onclick opens the session
  // directly (same destination the bell row/phone sheet/push click/deep
  // link all converged on) — but useAttentionNotifications.ts has no
  // direct access to onOpenSession (App.tsx's usePanelOpener owns it), so
  // it goes through this store-level "intent" instead. Replaces issue
  // #170's `notificationsPanelOpenRequest`/`openNotificationsPanel` (opened
  // the bell rather than a specific session; removed once this had no more
  // producers). `nonce` (not a plain sessionId) so App.tsx's resolver
  // effect can tell two requests for the SAME session apart — otherwise
  // re-clicking a notification for a session that's already open would be
  // indistinguishable from the request that already resolved. Resolved in
  // App.tsx via the same dockviewApi/workspace-restored/sessionsLoaded
  // gates the push-message and `?session=` deep-link effects use, then
  // calls markSessionRead.
  openSessionRequest: { sessionId: number; nonce: number } | null;
  requestOpenSession: (sessionId: number) => void;
  // Hermes review, PR #1456 — cosmetic (the nonce check already prevents a
  // resolved request from re-firing on its own), but a resolved request
  // otherwise sits in the store forever, one stale object per session ever
  // opened via notification. A clear that
  // takes the nonce being cleared and only actually clears when the
  // store's current request still has that exact nonce — a bare
  // unconditional clear could otherwise wipe out a BRAND NEW request that
  // arrived in the narrow gap between useOpenSessionRequest.ts's own
  // setTimeout(0) being scheduled and it firing (two notifications clicked
  // in quick succession).
  clearOpenSessionRequest: (nonce: number) => void;
  // Issue #2020 — the same intent shape as openSessionRequest above, for a
  // task: the right-sidebar views (a PR row's task chip, a branch's owning
  // task) have no dockview API of their own, so a click asks the app shell
  // to open the task's detail panel. Resolved by hooks/useOpenTaskRequest.ts
  // (App.tsx), which owns usePanelOpener's onOpenTask. Same nonce-guarded
  // clear as clearOpenSessionRequest.
  // Epic #2847 — the task the right sidebar's Tasks view shows in detail
  // (null = the list), and the board rings that task's card. Transient: not
  // persisted. selectTask only sets it; openRightSidebarTask also opens the
  // drawer on the Tasks view, for callers outside it (the board, notifications, the
  // GitHub views' task chips).
  selectedTaskId: number | null;
  // Bumped on every selection call, even for the same id, so a consumer can tell "the
  // same task selected again" from "the selection that was already there".
  taskSelectionSeq: number;
  selectTask: (taskId: number | null) => void;
  openRightSidebarTask: (
    taskId: number,
    back?: SidebarBack | null,
    // `persist: false` updates the open drawer without writing the saved
    // sidebar view. Restore uses that so a legacy task panel does not
    // overwrite the preference (#2963).
    options?: { persist?: boolean },
  ) => void;
  // The destination a cross-link opened and where its Back returns; every
  // other navigation clears it, so a stale entry never reroutes a Back.
  sidebarHistory: SidebarHistoryEntry[];
  // Consumes the Back target recorded for `to`, or null when none applies.
  takeSidebarBack: (to: SidebarBack) => SidebarBack | null;
  // Back to the Tasks list of `projectId` (#4381).
  openRightSidebarTasksList: (projectId: number) => void;
  tasksListUi: TasksListUi | null;
  setTasksListUi: (ui: TasksListUi | null) => void;
  // The project the right sidebar is showing, fallback and pin included
  // (unlike followedProjectId below, which names only an "active" project).
  sidebarProjectId: number | null;
  setSidebarProjectId: (projectId: number | null) => void;
  // The project the right sidebar currently follows (useFollowedProject's
  // effectiveProjectId), published by RightSidebar so the Task Master board can follow
  // it too (#2858). Null while no project exists, or on phone while no panel has focus
  // (#2864: there the first-project fallback is not an "active" project).
  followedProjectId: number | null;
  setFollowedProjectId: (projectId: number | null) => void;
  openTaskRequest: { taskId: number; nonce: number } | null;
  requestOpenTask: (taskId: number) => void;
  clearOpenTaskRequest: (nonce: number) => void;
  // Tasks mode (#3026): the board's statuses with their counts under its
  // current filters, published by UnifiedBoard so the left rail lists the same
  // entries (it cannot reach the board's filtered tasks), and the one-shot
  // request to jump to one of them. Each board layout consumes the request:
  // stacked opens and scrolls to the section, lanes scrolls the lane in. The
  // nonce lets the same status be requested twice in a row.
  boardStatuses: BoardStatusEntry[];
  setBoardStatuses: (entries: BoardStatusEntry[]) => void;
  statusJumpRequest: { status: TaskStatus; nonce: number } | null;
  requestStatusJump: (status: TaskStatus) => void;
  // Re-resolves `theme` whenever the OS-level color-scheme preference
  // changes, but only while settings.theme === "system" — a no-op the rest
  // of the time. Returns a cleanup function; called once from App.tsx
  // alongside startLiveRefresh.
  startThemeWatch: () => () => void;
  // #719 — per-session mute / do-not-disturb. A `number[]` of muted session
  // ids, seeded from localStorage (persistedState.ts's readMutedSessionIds)
  // at store creation so every consumer has a sane value immediately.
  // Client-only (no backend field): mute silences that session's OS desktop
  // notification + sound + in-app unread badge on THIS browser, surviving
  // reload/reconnect. Does NOT suppress web-push to other devices — that
  // would need per-session server state, deliberately out of scope.
  mutedSessionIds: number[];
  // Flips a session's membership in `mutedSessionIds` and writes the new list
  // through to localStorage (persistedState.ts's writeMutedSessionIds), so
  // the preference survives reload like every other per-browser UI pref.
  toggleSessionMute: (sessionId: number) => void;
}

// The app's one shared channel for telling the user something went wrong.
// Before this existed, every failure improvised its own surface — a
// `title` tooltip, a console.error, an unhandled rejection, or a catch that
// set the same state a success would have set. See slices/toasts.ts.
export interface Toast {
  id: number;
  // "error" is the one that matters for this slice's purpose; "info" and
  // "success" exist so a surface that wants a transient confirmation does
  // not need a second mechanism.
  kind: "info" | "success" | "error";
  message: string;
  /** A button on the toast; taking it dismisses the toast. */
  action?: { label: string; run: () => void };
  /** How long it stays, when its kind's default is not right. */
  durationMs?: number;
}

export interface ToastsSlice {
  toasts: Toast[];
  // Returns the new toast's id so a caller can dismiss it early.
  pushToast: (input: { message: string; kind?: Toast["kind"] }) => number;
  dismissToast: (id: number) => void;
  // #4490 — "Undo" for the last board action; it replaces the one before.
  pushUndo: (message: string, undo: () => void) => number;
  clearToasts: () => void;
  // `message` is the actionable headline; `detail` is the raw error text,
  // appended only when it says something the headline does not.
  reportError: (message: string, detail?: string) => number;
}

// Stays one store object, so every `useDashboardStore(s => s.x)` selector
// is unchanged — see slices/index (store/index.ts)'s own doc comment for
// why this is what caps the risk of the slice split. Cross-slice `get()`/
// `set()` calls inside any one slice's actions type-check against this
// full combined shape, not just that slice's own piece of it — that's the
// whole point of threading DashboardState (not e.g. ProjectsSlice) as the
// first generic parameter of every `StateCreator<DashboardState, [], [],
// XSlice>` in slices/*.ts.
export interface PreviewsSlice {
  previewPickerProjectId: number | null;
  requestPreviewPicker: (projectId: number | null) => void;
  projectPreviewConfigs: Record<number, ProjectPreviewConfig>;
  refreshProjectPreviewConfig: (projectId: number) => Promise<void>;

  previews: Preview[];
  /** Re-lists previews; throttled unless `force` (after starting one). */
  refreshPreviews: (force?: boolean) => Promise<void>;
  // Issues #2016/#2018 — "open this preview in the dock's browser pane",
  // resolved by App.tsx (useOpenPreviewRequest). Same nonce shape as
  // openSessionRequest above.
  openPreviewRequest: {
    projectId: number;
    slug: string;
    branch: string | null;
    targetName?: string;
    nonce: number;
  } | null;
  requestOpenPreview: (preview: {
    projectId: number;
    slug: string;
    branch: string | null;
    targetName?: string;
  }) => void;
  clearOpenPreviewRequest: (nonce: number) => void;
}

/** A scaffold preview as the Scaffold panel shows it (issue #2478). */
export interface ScaffoldPreview {
  previewId: string;
  diff: string;
  files: string[];
  // Issue #1201 — true when the target repo already has its own
  // AGENTS.override.md. computeScaffold never writes to that path (codex
  // reads it INSTEAD OF AGENTS.md), so the committed Workflow Conventions
  // would never reach codex sessions for this project.
  hasAgentsOverride: boolean;
  // Issue #2473 — scaffold targets the project's .gitignore matches (with the
  // matching rule). The server force-added them; absent when none are ignored.
  ignoredPaths?: Array<{ path: string; rule: string }>;
  // Issue #4422 — an earlier setup branch with unpushed commits, renamed to
  // this so the preview could start over.
  keptBranch?: string;
  // Only set by the agent-assisted path (/setup/generate). `sandboxed`
  // false means the host ran the turn without bwrap; `possiblyGeneric`
  // means the turn finished without evidence it actually read the repo.
  generated?: boolean;
  // The agent that wrote a generated preview, for the result header.
  agent?: string;
  sandboxed?: boolean;
  // false: a remote agent build that predates the read canary ran the turn.
  canary?: boolean;
  possiblyGeneric?: boolean;
  missingCitedPaths?: { missing: number; cited: number };
  // What the generation turn was asked to do with existing instructions, and
  // what came back: a conflicts list (report) or a lossy-rewrite signal
  // (restructure).
  instructionsMode?: ExistingInstructionsMode;
  conflicts?: ScaffoldConflict[];
  droppedConflictLines?: number;
  possiblyLossy?: boolean;
  agentsMdSize?: { before: number; after: number };
}

export interface ScaffoldApplyResult {
  ok: boolean;
  mode?: "pull-request" | "local-branch";
  prUrl?: string;
  prNumber?: number;
  branch?: string;
  detail?: string;
}

/** One project's Scaffold panel form and result, kept in the store so it
 * survives the panel unmounting (issue #2478). */
export interface ScaffoldDraft {
  path: "agent" | "template";
  slug: string;
  includeContributingPointer: boolean;
  symlinkAgentsSkills: boolean;
  includeDockConfig: boolean;
  // Issue #2473 — write the project's skill and reviewer agent (and the
  // AGENTS.md pointer to them). Off = conventions only.
  includeSkillAndReviewer: boolean;
  existingInstructions: ExistingInstructionsMode;
  preview: ScaffoldPreview | null;
  // When the server created `preview` (epoch ms); the server drops it after
  // its TTL (15 min for a template, 24 h for an agent-generated one), so a
  // restore older than that discards it.
  previewCreatedAt: number | null;
  applyResult: ScaffoldApplyResult | null;
  // The background generation job for this project, while one is running
  // (issue #2429). Kept here so the panel can pick the same run back up
  // after it was unmounted, and null once the job is done or failed.
  generateJob: ScaffoldGenerateJob | null;
  offerRefresh: boolean;
  refreshSkill: boolean;
  refreshReviewer: boolean;
  error: string | null;
}

export interface ScaffoldSlice {
  scaffoldDrafts: Record<number, ScaffoldDraft>;
  /** Merges `patch` into the project's draft, creating it from defaults. */
  patchScaffoldDraft: (projectId: number, patch: Partial<ScaffoldDraft>) => void;
  clearScaffoldDraft: (projectId: number) => void;
}

// #3406 — the Project settings dialog and the Project view's Skills drill-in
// (slices/projectSettings.ts).
export type ProjectSettingsSection = "agent-rules" | "briefing" | "scaffold" | "dock";

export interface ProjectSettingsTarget {
  projectId: number;
  section: ProjectSettingsSection;
  /** Dock opened straight on its Previews list. */
  dockView?: "previews";
  /** Bumped by every open, so asking again for the section already shown
   * (after the user moved to another) switches back to it. */
  rev: number;
}

export interface ProjectSettingsSlice {
  /** The open dialog, or null. */
  projectSettings: ProjectSettingsTarget | null;
  /** An editor in the dialog holds an unsaved draft. */
  projectSettingsDirty: boolean;
  /** Leaving was asked for while a draft is unsaved: the dialog asks first.
   * `next` is where to go once confirmed: another project's dialog, or null
   * to close. */
  projectSettingsLeave: { next: ProjectSettingsTarget | null } | null;
  /** A one-shot "show Skills" request for the sidebar's Project view; the
   * view applies it, then clears it. */
  projectSkillsRequest: { projectId: number; nonce: number } | null;
  openProjectSettings: (
    projectId: number,
    section: ProjectSettingsSection,
    dockView?: "previews",
  ) => void;
  /** Every way out of the dialog (close button, backdrop, Escape, phone
   * back) goes through here: closes, or asks first over an unsaved draft. A
   * second request while asking keeps editing. */
  requestCloseProjectSettings: () => void;
  /** Confirms the pending leave: drops the drafts. */
  confirmLeaveProjectSettings: () => void;
  /** Keeps editing. */
  cancelLeaveProjectSettings: () => void;
  setProjectSettingsDirty: (dirty: boolean) => void;
  openProjectSkills: (projectId: number) => void;
  clearProjectSkillsRequest: () => void;
}

export type DashboardState = ProjectsSlice &
  TaskViewsSlice &
  SessionsSlice &
  GitSlice &
  GithubSlice &
  TasksSlice &
  EventsSlice &
  WorkspacesSlice &
  HostsSlice &
  DevicesSlice &
  UiSlice &
  ToastsSlice &
  PreviewsSlice &
  ScaffoldSlice &
  ProjectSettingsSlice;

/**
 * The rail's Browser view (#3372). `mode` is the mode it was last in, Agent's
 * browser before any. `preview` is what Preview shows: null for the rail
 * project's own preview, else a target an entry point opened, kept up to date
 * by BrowserPanel's address write-back. `rev` is bumped by every entry point
 * that opens a target, so the view loads it even when it is already open.
 * Client state only, not persisted.
 */
export interface RailBrowserState {
  mode: BrowserMode;
  preview: BrowserPanelParams | null;
  rev: number;
}

/** The bell's section and status filter (#3461, #3463). */
export interface BellPanelState {
  section: "sessions" | "tasks";
  filter: string;
}
