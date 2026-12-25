// Centralized `localStorage` key registry + typed read/write helpers for
// this app's client-only UI preferences — sidebar width, collapse flags,
// last-picked view, etc. Distinct from AppSettings (server-persisted via
// api.ts/store.ts's hydrateSettings): everything read/written through this
// module is a per-browser preference with no backend field at all.
//
// Consolidates what were previously ~36 direct `localStorage.*` call sites
// and 8 bespoke reader functions spread across 6 files, each with its own
// (sometimes absent) error handling. `STORAGE_KEYS` below is the ONLY place
// a "crs.*" key string is written literally in application code — every
// call site imports the constant instead. Every helper's `key` parameter is
// typed as `StorageKey` (not a bare `string`), so a typo'd/unregistered key
// is a compile error at the call site, not a silent read/write-to-nowhere
// nobody notices.
//
// Deliberately NOT one serialization scheme: store.ts and (pre-existing)
// Sidebar.tsx already used different encodings for their own persisted
// values (plain equality strings vs JSON), so this ships small
// general-purpose primitives (`readJSON`/`readNumber`/`readBool`/
// `readString` + their `write*` counterparts) rather than forcing every
// call site through one shape. Each mirrors the validation/fallback
// behavior its pre-extraction call sites already had — see the individual
// helpers below for the specific edge cases preserved.

// Keys as they exist in browsers TODAY. Do not change any value here —
// that would silently reset every user's persisted UI state on next load.
export const STORAGE_KEYS = {
  // Sidebar kit SidebarSection open/closed state: Record<persistKey, boolean>.
  sidebarKitSections: "crs.sidebarKitSections",
  lastLaunchProjectId: "crs.lastLaunchProjectId",
  // Issue #2237 — launcher host target per project: JSON map of project id ->
  // "auto" | a host id. Absent = the project's own host (the default).
  lastLaunchHostByProject: "crs.lastLaunchHostByProject",
  activeWorkspaceId: "crs.activeWorkspaceId",
  sidebarCollapsed: "crs.sidebarCollapsed",
  // Sidebar declutter (issue #1465) — collapses WorkspaceSwitcher.tsx's own
  // WORKSPACES section header, same as every other sidebar section
  // (Devices, each Project) already can. A plain boolean, not a per-group
  // Record like `projectCollapsed` below — there's exactly one WORKSPACES
  // header, not one per item.
  workspacesSectionCollapsed: "crs.workspacesSectionCollapsed",
  sidebarWidth: "crs.sidebarWidth",
  // Right sidebar (icon rail + view panel): which view was last active,
  // whether it is open, and the panel width. The panel is always docked, so
  // it reopens on load as it was left. `crs.rightSidebarPinned` was the old
  // dock-or-float choice; a stored value is ignored (#3006).
  rightSidebarView: "crs.rightSidebarView",
  rightSidebarOpen: "crs.rightSidebarOpen",
  rightSidebarWidth: "crs.rightSidebarWidth",
  themeHint: "crs.themeHint",
  dismissedUpdateVersion: "crs.dismissedUpdateVersion",
  dismissedCodexHookTrustVersion: "crs.dismissedCodexHookTrustVersion",
  // Issue #1979 — the generated conventions text whose "differs" notice was
  // dismissed; the notice returns only once the generator's output changes.
  dismissedConventionsNotice: "crs.dismissedConventionsNotice",
  viewMode: "crs.viewMode",
  // #3010 — which panes show on which half between 800 and 1099px, per
  // workspace (lib/foldHalves.ts). Device-local: never in the saved layout.
  foldHalves: "crs.foldHalves",
  dockCollapsed: "crs.dockCollapsed",
  dockHeight: "crs.dockHeight",
  dockManualProjects: "crs.dockManualProjects",
  // Dock master-detail rework — width of the per-column rail (left side of
  // `.dock-split`, dock.css), dragged via `.dock-rail-divider`. One global
  // width for every column, not per-column: the column SET itself is
  // derived and drifts (see `widths` in Dock.tsx, deliberately NOT
  // persisted for that reason), but the rail width is a stable per-user
  // preference independent of which projects happen to be tiled.
  dockRailWidth: "crs.dockRailWidth",
  // Dock master-detail rework, issue #1238 — which rail row is selected per
  // column, keyed by `String(projectId)` (a column's identity — see
  // DockColumn's own `projectId` prop). Value shape:
  // `Record<string, { selected: string | null; pinned?: string | null }>`.
  // `pinned` is included in the type now, even though nothing writes it
  // yet, so a later issue (#1239) can extend this additively without a
  // storage migration.
  dockSelectedRows: "crs.dockSelectedRows",
  // Issue #1244 — the primary pane's share (0,1) of the two-log-pane area,
  // dragged via `.dock-pane-divider`. Value shape `Record<string, number>`
  // keyed by `String(activeWorkspaceId)`, NOT `projectId` — a dedicated key
  // (like `dockRailWidth` above), not folded into `dockSelectedRows`, because
  // a workspace can hold several projects and this ratio applies uniformly
  // across all of that workspace's columns, the same "one shared value" shape
  // `dockRailWidth` already uses for a different axis. `activeWorkspaceId` can
  // be `null` (no active workspace) — callers use 0.5 and skip persisting
  // rather than writing under a `"null"` key.
  dockPaneSplitRatio: "crs.dockPaneSplitRatio",
  // Unified-rail dock rework — which project's rail section drives the
  // dock's single primary log pane. Value shape `Record<string, number>`
  // keyed by `String(activeWorkspaceId)`, same "one shared value per
  // workspace" pattern as `dockPaneSplitRatio` above (not `projectId`,
  // since this key's whole VALUE is a projectId).
  dockActiveProject: "crs.dockActiveProject",
  // Unified-rail dock rework — the dock's single pinned (second) log pane
  // can now point at a row in ANY tiled project, not just the active one,
  // so a plain `dockRowKey` string (the old per-project `pinned` field in
  // `dockSelectedRows`) is no longer enough to resolve it — this also
  // records which project the row belongs to. Value shape
  // `Record<string, { projectId: number; rowKey: string } | null>`, keyed
  // by `String(activeWorkspaceId)` like `dockActiveProject` above. The old
  // per-project `pinned` field inside `dockSelectedRows` goes stale (never
  // read again) rather than migrated — same "add a field, don't migrate"
  // posture `dockSelectedRows`'s own doc comment already established for
  // `pinned` itself.
  dockPinnedRow: "crs.dockPinnedRow",
  // Unified-rail dock rework — which project sections are collapsed in the
  // single shared rail. Value shape `Record<string, number[]>` (an array of
  // collapsed projectIds), keyed by `String(activeWorkspaceId)`. Expanded
  // (not present in the array) is the default for a project not yet seen.
  dockCollapsedGroups: "crs.dockCollapsedGroups",
  // Issue #3230 — per-control selected worktree/branch value in the Dock,
  // keyed by `String(projectId)` then `controlId`. Survives stop, remount,
  // and page reload so stopping a dev server keeps its branch selected.
  // Entries for removed controls or projects are left unpruned (harmless).
  dockControlWorktrees: "crs.dockControlWorktrees",
  projectCollapsed: "crs.projectCollapsed",
  expandedSessionRows: "crs.expandedSessionRows",
  expandedSubagentRows: "crs.expandedSubagentRows",
  // Sidebar now-line — separate from expandedSubagentRows above: that key
  // tracks each individual finished chip's own summary expand, this tracks
  // whether the "N done" summary toggle itself is open, revealing that list
  // at all. Keyed by bare sessionId, not the `${sessionId}:${agentId}`
  // composite expandedSubagentRows uses — there's exactly one toggle per
  // session, not one per subagent (see Chips.tsx).
  expandedSubagentHistory: "crs.expandedSubagentHistory",
  sourceControlCollapsed: "crs.sourceControlCollapsed",
  taskProjectFilter: "crs.taskProjectFilter",
  // Legacy (pre-#2840) filter keys. Read once by unified-board/useTaskFilters.ts to
  // migrate into taskQuickView / taskEpicFilter, then removed.
  taskBlockedOnlyFilter: "crs.taskBlockedOnlyFilter",
  // #701 (the "Phase" select, now the epic filter)
  taskParentFilter: "crs.taskParentFilter",
  // #2840 — the board's quick view tab, epic and agent filters (JSON string[]),
  // the facets panel setting, and the last projects picked (most recent first).
  taskQuickView: "crs.taskQuickView",
  taskEpicFilter: "crs.taskEpicFilter",
  taskAgentFilter: "crs.taskAgentFilter",
  // The board's host filter (JSON string[] of host ids / "__unplaced__"). Absent in
  // state saved before it existed, which loads as [] (every host).
  taskHostFilter: "crs.taskHostFilter",
  // #4224 — the "Waiting for", Type and Area filters (JSON string[]) and the
  // "Unblocks others" switch.
  taskWaitFilter: "crs.taskWaitFilter",
  taskTypeFilter: "crs.taskTypeFilter",
  taskAreaFilter: "crs.taskAreaFilter",
  taskUnblocking: "crs.taskUnblocking",
  taskFacets: "crs.taskFacets",
  // Which filter sections are open in the board's facets panel (#4289).
  taskFacetSections: "crs.taskFacetSections",
  taskRecentProjects: "crs.taskRecentProjects",
  // #2841 — how the board groups its columns (none / epic / project) and card density.
  taskGroupBy: "crs.taskGroupBy",
  taskDensity: "crs.taskDensity",
  // #4387 — the order the board shows each status in (JSON {by, dir}).
  taskSort: "crs.taskSort",
  // #4226 — the saved view chosen on this browser (JSON {id, filters, text}).
  taskSavedView: "crs.taskSavedView",
  // #4495 — the column groups folded or opened here (JSON {groupId: folded}).
  taskGroupFolds: "crs.taskGroupFolds",
  // #2858 — the board's project filter follows the project the right sidebar follows
  // (default off).
  taskFollowSidebar: "crs.taskFollowSidebar",
  // #746
  taskHideDone: "crs.taskHideDone",
  // #1015
  taskShowArchived: "crs.taskShowArchived",
  // Legacy, see taskBlockedOnlyFilter above.
  taskAwaitingMergeOnly: "crs.taskAwaitingMergeOnly",
  // Making notifications relevant/scannable — SessionTimeline.tsx's kind
  // filter and "Only attention" quick toggle previously reset to their
  // defaults on every panel remount (plain useState); persisting them here
  // is what makes them survive closing and reopening the panel.
  timelineKinds: "crs.timelineKinds",
  timelineOnlyAttention: "crs.timelineOnlyAttention",
  // The same two filters for the task-detail surface (SessionTimeline's
  // `surface="task"`), kept apart from the session timeline panel's.
  timelineKindsTask: "crs.timelineKindsTask",
  timelineOnlyAttentionTask: "crs.timelineOnlyAttentionTask",
  // #719 — per-session mute / do-not-disturb. A `number[]` of muted session
  // ids (not a Set, so it round-trips through JSON cleanly): read/written in
  // one place each (store/slices/ui.ts's state init + toggleSessionMute),
  // same localStorage-only, no-backend-field posture as every other key
  // above. Survives reload/reconnect like the rest; not shared across
  // devices (web-push to other subscribers is untouched — see the issue).
  mutedSessions: "crs.mutedSessions",
  // MobileKeyBar.tsx — whether the second key row (⋯) is expanded.
  mobileKeyBarMore: "crs.mobileKeyBarMore",
  deviceFrame: "crs.deviceFrame",
  // #3748 — the right sidebar's Devices view mode (the list, or one device's
  // screen), so a reload or a fold crossing tiers comes back to the same
  // device; and each device's last-seen orientation, which decides whether
  // opening it shows its screen in that view or as a grid pane.
  devicesView: "crs.devicesView",
  deviceOrientations: "crs.deviceOrientations",
  // Issue #1427 — dismissed notification-event keys (EventsSlice's
  // dismissedEventKeys), so a dismissed event stays dismissed across a
  // reload. Unlike lastSeenSeq (the read cursor, server-owned as of this
  // same issue — see store/types.ts's EventsSlice doc comment), a dismiss
  // is purely local UI state with no server counterpart, so it round-trips
  // through localStorage the same way mutedSessions does, not through the
  // WS `cursors`/`seen` frames.
  dismissedEventKeys: "crs.dismissedEventKeys",
  // #3003 — the Browser pane quick pick's "Recent" group: the addresses each
  // mode last opened, newest first (lib/browserRecents.ts). Device-local.
  browserRecents: "crs.browserRecents",
} as const;

export type StorageKey = (typeof STORAGE_KEYS)[keyof typeof STORAGE_KEYS];

// `localStorage` can throw on get/set/remove (private browsing + Safari
// ITP, storage quota exceeded, disabled by policy, ...) — every helper
// below treats that the same as "value absent" / "write silently dropped"
// rather than letting it propagate and crash a render or a module-load-time
// `useState` initializer. Most pre-extraction call sites didn't guard
// against this at all (only the JSON.parse step was try/caught); wrapping
// storage access itself here is a strict improvement, not a behavior
// change any test depends on.
function readRaw(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeRaw(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Best-effort — a failed write just means this preference doesn't
    // survive reload; nothing else in the app depends on it succeeding.
  }
}

export function removeItem(key: StorageKey): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Same best-effort posture as writeRaw above.
  }
}

// Plain string round-trip. `fallback` is generic so callers needing
// `string | null` (e.g. a dismissed-version marker with no default value)
// and callers needing a definite string default (e.g. an enum-like
// preference) both get the right return type without a cast.
export function readString<T extends string | null>(key: StorageKey, fallback: T): string | T {
  const raw = readRaw(key);
  return raw === null ? fallback : raw;
}

export function writeString(key: StorageKey, value: string): void {
  writeRaw(key, value);
}

// Treats a missing OR empty-string value as absent (mirrors the
// pre-extraction `raw ? Number(raw) : NaN` readers), and any parse that
// isn't finite as invalid — both collapse to `fallback`.
export function readNumber(key: StorageKey, fallback: number): number {
  const raw = readRaw(key);
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function writeNumber(key: StorageKey, value: number): void {
  writeRaw(key, String(value));
}

// The two boolean encodings already in use before this extraction differ in
// which value is the "explicit" one: most keys are opt-IN ("1" means true,
// anything else — including absence — means false), but
// sourceControlCollapsed is opt-OUT ("0" means false, anything else —
// including absence — means true, since that section collapses by
// default). `fallback` selects which comparison applies, since it's always
// exactly the value "absence" should resolve to: `fallback: false` reads
// as `raw === "1"`, `fallback: true` reads as `raw !== "0"`.
export function readBool(key: StorageKey, fallback: boolean): boolean {
  const raw = readRaw(key);
  if (raw === null) return fallback;
  return fallback ? raw !== "0" : raw === "1";
}

export function writeBool(key: StorageKey, value: boolean): void {
  writeRaw(key, value ? "1" : "0");
}

// JSON round-trip. Missing key OR malformed JSON both collapse to
// `fallback` — callers that need to validate the parsed *shape* (e.g. "is
// this an array of numbers") still do that themselves afterward, same as
// before this extraction; this only absorbs the "is there valid JSON here
// at all" step every one of those readers hand-rolled independently.
export function readJSON<T>(key: StorageKey, fallback: T): T {
  const raw = readRaw(key);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function writeJSON(key: StorageKey, value: unknown): void {
  writeRaw(key, JSON.stringify(value));
}

// #719 — per-session mute set, stored as a plain `number[]` so it survives a
// JSON round-trip (a Set would silently serialize to `{}`). A malformed or
// non-array value collapses to `[]` (same defensive posture as readJSON's
// other callers), and any non-number entries are dropped on read so a stale/
// hand-edited blob can't later poison an `includes()` lookup with a cast that
// lies about its element type.
export function readMutedSessionIds(): number[] {
  const raw = readRaw(STORAGE_KEYS.mutedSessions);
  if (raw === null) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is number => typeof id === "number");
  } catch {
    return [];
  }
}

export function writeMutedSessionIds(ids: number[]): void {
  writeJSON(STORAGE_KEYS.mutedSessions, ids);
}

// Issue #1427 — dismissed-event keys, same defensive-read posture as
// readMutedSessionIds above (a malformed/hand-edited blob collapses to
// empty rather than poisoning a later lookup): every key must be present
// with value `true` exactly, matching EventsSlice's `Record<string, true>`
// shape, and anything else is dropped rather than trusted as-is.
export function readDismissedEventKeys(): Record<string, true> {
  const raw = readRaw(STORAGE_KEYS.dismissedEventKeys);
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const next: Record<string, true> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value === true) next[key] = true;
    }
    return next;
  } catch {
    return {};
  }
}

export function writeDismissedEventKeys(keys: Record<string, true>): void {
  writeJSON(STORAGE_KEYS.dismissedEventKeys, keys);
}
