import type {
  AddPanelPositionOptions,
  DockviewApi,
  DockviewGroupPanel,
  IDockviewGroupPanel,
  IDockviewPanel,
  Position,
  SerializedDockview,
} from "dockview";
import type { CheckoutRef } from "./api/target.js";
import type { Task, Workspace, CodexHookTrust } from "./api/index.js";
import { positionToDirection } from "dockview";
import type { Session, Device } from "./api/index.js";
import { initialPaneTitle } from "./paneTitle.js";
import { sessionPaneTitle } from "./lib/sessionDisplay.js";
import type { SessionTitleContext } from "./lib/sessionDisplay.js";
import type { LayoutContext, LayoutTier } from "./lib/layoutTier.js";
import { browserAgentTitle } from "./lib/browserTitles.js";
import { toRatios } from "./lib/layoutArrangement.js";
import { sessionIdFromSessionPaneId } from "./lib/panelIds.js";

// U9 — App.tsx's global Escape handler's own action list, extracted here
// (App.tsx itself can only export components — react-refresh/only-export-
// components) so it's directly unit-testable. App.tsx's effect calls this
// directly, so this IS the real code path. The launcher (a split's, too,
// #3054) closes through its own dialog or sheet.
export function handleGlobalEscape(actions: {
  clearPalette: () => void;
  closeSettings: () => void;
  // Asks rather than closes over an unsaved draft (#3406).
  closeProjectSettings: () => void;
  // The palette or Settings is open: it sits above Project settings, so this
  // Escape is theirs and the project dialog stays (one Escape, one close).
  overlayOpen: boolean;
}): void {
  actions.clearPalette();
  actions.closeSettings();
  if (!actions.overlayOpen) actions.closeProjectSettings();
}

// Issue #1189 — same "extracted here so it's directly unit-testable"
// rationale as handleGlobalEscape above. App.tsx's codex `/hooks` trust
// banner (issue #259) gates its own render behind this exact three-clause
// AND — `codexSessionActive` (a currently-active session actually looks
// like a codex launch), `codexHookTrust === "pending"` (the one-time grant
// genuinely hasn't happened, as opposed to "trusted" or "not-installed"),
// and not already dismissed for the CURRENT app version (a stale dismissal
// from a prior version re-arms the banner, since a fresh release could be
// exactly what fixed a codex/mullion incompatibility this was pending on).
// #882's closing comment split this out rather than covering it in place,
// same App.test.tsx-doesn't-exist reasoning as handleGlobalEscape's own
// docstring.
export function shouldShowCodexHookTrustBanner(input: {
  codexSessionActive: boolean;
  codexHookTrust: CodexHookTrust | null;
  dismissedCodexHookTrustVersion: string | null;
  currentVersion: string | null;
}): boolean {
  return (
    input.codexSessionActive &&
    input.codexHookTrust === "pending" &&
    input.dismissedCodexHookTrustVersion !== input.currentVersion
  );
}

// A workspace's `layout` is an opaque dockview blob — this walks it
// generically looking for any `sessionId` value, without assuming dockview's
// exact panel-tree shape.
export function extractSessionIds(layout: Record<string, unknown> | null): Set<number> {
  const ids = new Set<number>();
  if (!layout) return ids;

  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value && typeof value === "object") {
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        if (key === "sessionId" && typeof val === "number") ids.add(val);
        // Phase 6 (6.5/#218) — SessionTimeline's params carry `sessionIds`
        // (plural, an array) since its own prop was widened to support a
        // task's multiple sessions (worker + optional review). Matched here
        // too so a workspace's timeline panel still counts toward
        // findSessionWorkspaces/cross-workspace lookups.
        else if (key === "sessionIds" && Array.isArray(val)) {
          for (const v of val) if (typeof v === "number") ids.add(v);
        } else visit(val);
      }
    }
  };
  visit(layout);
  return ids;
}

// Issue #1883 — a session can be tiled into MORE THAN ONE workspace's saved
// layout, so "which workspace is this session in?" has no single answer. The
// old `findSessionWorkspace` returned the FIRST match and stopped, which made
// every caller's answer depend on the order the workspaces happened to
// arrive in — the server's own row order (`select().from(workspaces).all()`
// with no ORDER BY), not the user's. Two workspaces claiming the same
// session therefore produced a coin flip the user could neither predict nor
// influence.
//
// This returns EVERY workspace that claims the session, so a caller can
// state which one it means (see usePanelOpener.ts's cross-workspace branch)
// instead of inheriting an arbitrary one.
export function findSessionWorkspaces(sessionId: number, workspaces: Workspace[]): number[] {
  return buildSessionWorkspaceIndex(workspaces).get(sessionId) ?? [];
}

// The same question for every session at once: session id → the ids of the
// workspaces whose saved layout holds it.
//
// The index exists because asking per session is O(sessions × workspaces):
// the phone session picker asks this for every session it lists, on a memo
// that re-runs on every `events` change, and the measured cost of the
// per-session form was 214× the one-pass form on a realistic shape (5
// workspaces × 200 sessions × 12-panel layouts). One pass over the layouts
// answers it for all of them.
//
// The claimants are listed in the workspaces' own order, which is NOT
// significant — issue #1883's rule is that no caller may read positionally.
export function buildSessionWorkspaceIndex(workspaces: Workspace[]): Map<number, number[]> {
  const index = new Map<number, number[]>();
  for (const ws of workspaces) {
    for (const sessionId of extractSessionIds(ws.layout)) {
      const claimants = index.get(sessionId);
      if (claimants) claimants.push(ws.id);
      else index.set(sessionId, [ws.id]);
    }
  }
  return index;
}

// Issue #730 — a terminal can only be launched from a workspace (list view),
// where there is a live dockview to open it in (the active workspace, whose
// id is `activeWorkspaceId`). From the Task view (Kanban — `viewMode ===
// "kanban"`) there is no terminal/workspace to receive a newly launched
// terminal, so both the project-row "+" and the global launcher (⌘K) must be
// inert there: launching would otherwise drop the panel into the unrelated
// last-used workspace.
//
// Allow-list (not a denylist) of the view modes that ARE a workspace: if a
// new non-workspace mode is ever added it fails CLOSED (no launch) rather
// than silently passing the gate. Pure so it's unit-testable without mounting
// App.tsx (there is no App.test.tsx in this codebase).
const WORKSPACE_VIEW_MODES = ["list"];

export function canLaunchTerminal(viewMode: string): boolean {
  return WORKSPACE_VIEW_MODES.includes(viewMode);
}

// Issue #95 prerequisite — this app has no client-side router (no router
// dependency, no history.pushState/hash usage anywhere in frontend/src),
// and src/plugins/static.ts serves the built frontend with no SPA rewrite,
// so a path segment like /session/3 would 404 while /?session=3 is still
// "/". This is the minimum viable deep-link scheme: a push notification's
// notificationclick handler (or any external link) can point at "/" plus
// this query param to have App.tsx open a specific session on load. Pure
// parse, no DOM/location access, so it's unit-testable without mounting App.
export function parseDeepLinkSessionId(search: string): number | null {
  return parseDeepLinkId(search, "session");
}

// `?task=<id>`: the task-notification twin of `?session=<id>` — push-sw.js
// opens "/?task=<id>" when no window is open, so the Unified Board's drawer
// can open from a cold start.
export function parseDeepLinkTaskId(search: string): number | null {
  return parseDeepLinkId(search, "task");
}

function parseDeepLinkId(search: string, param: string): number | null {
  const raw = new URLSearchParams(search).get(param);
  if (raw === null) return null;
  // Number()'s grammar accepts hex/octal/binary/scientific-notation strings
  // (e.g. "0x2A", "1e2") — restrict to plain decimal digits so a deep link
  // can't silently resolve to a different-looking session id.
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const id = Number(trimmed);
  // isSafeInteger, not isInteger: a 20+ digit string still passes the
  // decimal-only regex above but Number() silently rounds it to an
  // imprecise float once it exceeds 2^53 — isSafeInteger rejects that
  // rather than returning a session id that doesn't match what was typed.
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

// Resolves which project a dockview `activePanelId` string belongs to —
// there's no other "currently selected project" concept in the sidebar
// (issue #433's Source Control section). Mirrors BrowserPanel.tsx's own
// `activeSessionId` regex for the session-scoped panel ids (session/
// timeline/browserPane), plus the project-scoped ones (git/github/
// agent-rules/dock-config) that App.tsx opens with a bare `-<projectId>`
// suffix.
export function resolveActiveProjectId(
  activePanelId: string | null,
  sessions: Session[],
): number | null {
  if (!activePanelId) return null;
  const projectMatch = activePanelId.match(/^(?:git|github|agent-rules|dock-config)-(\d+)$/);
  if (projectMatch) return parseInt(projectMatch[1], 10);
  const sessionId = sessionIdFromSessionPaneId(activePanelId);
  if (sessionId != null) return sessions.find((s) => s.id === sessionId)?.projectId ?? null;
  return null;
}

export interface DropTarget {
  group: DockviewGroupPanel | undefined;
  location: "tab" | "header_space" | "content" | "edge";
  position: Position;
}

// Floating panels report `location.type === "floating"`; everything actually
// placed in the grid (including edge/split groups) reports "grid". Shared by
// hasTiledPanels/maximizeIfTiled below and App.tsx's tiledPaneCount/
// mobilePanels (Hermes review, PR #727 — those two used to each inline this
// same `p.api.location.type === "grid"` check).
export function isTiledPanel(panel: Pick<IDockviewPanel, "api">): boolean {
  return panel.api.location.type === "grid";
}

// Issue #1555 — columns, not panels. Two tabs in one tiled group are one
// column, matching tabletPositioning's cap. Floating panels are not columns.
export function tiledColumnCount(
  panels: readonly (Pick<IDockviewPanel, "api"> & { group: { id: string } })[],
): number {
  const ids = new Set<string>();
  for (const panel of panels) {
    if (isTiledPanel(panel)) ids.add(panel.group.id);
  }
  return ids.size;
}

// A panel opened from the sidebar/launcher should only ever *peek* (float)
// when there's already a tiled layout to peek across — the first panel in an
// empty workspace should dock full-screen instead (issue #121). Checking
// live `panel.api.location` rather than a cached count keeps this correct as
// panels are closed/docked/floated during the session.
export function hasTiledPanels(api: DockviewApi): boolean {
  return api.panels.some(isTiledPanel);
}

// Bug fix (independent review) — this used to walk `group.panels` on the
// theory that DockviewGroupPanel had no direct location accessor of its
// own. Verified against the installed dockview-core:
// `DockviewGroupPanelApiImpl.get location()` reads `this._group.model.
// location` directly off the group, and `DockviewPanelApiImpl.get
// location()` (a panel's own) just proxies `this.group.api.location` right
// back — the group-level value was always the source of truth. That matters
// for `onDidAddGroup`: `DockviewComponent._doAddPanel` fires
// `_onDidAddGroup` immediately after `createGroup`/`createGroupAtLocation`,
// *before* `group.model.openPanel(...)` ever attaches a panel — so
// `group.panels` was reliably `[]` at the exact moment
// useMobileLayout.ts's onDidAddGroup handler read it, making the old
// `isTiledGroup` return `false` unconditionally for every brand-new group,
// tiled or floating. Reading `group.api.location.type` directly is correct
// at that same moment, since the group's location is set at creation time.
export function isTiledGroup(group: Pick<DockviewGroupPanel, "api">): boolean {
  return group.api.location.type === "grid";
}

// Bug fix (independent review) — every open-or-focus-by-stable-id helper
// below (and usePanelOpener.ts's onOpenBrowserUrl/onOpenBlankBrowser) calls
// `api.maximizeGroup(panel)` on mobile, same as applyMobilePresentation
// used to before its own fix — and the same throw applies here: an
// "existing" panel being refocused may have floated on desktop before a
// breakpoint change into mobile (applyMobilePresentation deliberately never
// re-tiles a floating panel), and even a freshly-added panel with no
// explicit position lands in `api.activeGroup` (verified in dockview-core's
// `_doAddPanel`), which is itself a floating group whenever the *previously*
// active panel was one (e.g. a workspace with no tiled panels at all).
// Mirrors applyMobilePresentation's own floating-skip rather than crashing.
export function maximizeIfTiled(
  api: DockviewApi,
  panel: ReturnType<DockviewApi["getPanel"]> | undefined,
): void {
  if (panel && isTiledPanel(panel)) api.maximizeGroup(panel);
}

// Activate a panel and, on phone, also bring its group to the front. Phone
// shows one maximized group at a time, so a bare `setActive()` on a panel in
// a non-maximized group leaves the user looking at a different pane than the
// one they asked for; the phone paths that used to do exactly that
// (auto-focus on attention, re-opening an already-open session, the
// post-workspace-switch highlight) go through here. Desktop/tablet behave
// exactly as a bare `setActive()` always did.
export function focusPanelForTier(api: DockviewApi, panel: IDockviewPanel, tier: LayoutTier): void {
  if (halvesRouter?.(api, panel)) return;
  panel.api.setActive();
  if (tier === "phone") maximizeIfTiled(api, panel);
}

// #3010 — between 800 and 1099px a workspace shows two panes, one per half.
// App registers this while that layout is on screen: it shows the pane on the
// half it belongs to (maximizing its group for the left half, the way the
// phone shows one pane; rendering it beside the grid for the right half) and
// returns true. Every focus and open path below goes through focusPanelForTier
// or presentNewPanel, so they all land on the right half without each knowing
// about halves. Null everywhere else.
export type HalvesRouter = (api: DockviewApi, panel: IDockviewPanel) => boolean;
let halvesRouter: HalvesRouter | null = null;
export function setHalvesRouter(router: HalvesRouter | null): void {
  halvesRouter = router;
}
export function halvesActive(): boolean {
  return halvesRouter !== null;
}

/** After adding a panel: phone shows it alone; the halves place it. */
export function presentNewPanel(
  api: DockviewApi,
  panel: IDockviewPanel | undefined,
  tier: LayoutTier,
): void {
  if (!panel) return;
  if (halvesRouter?.(api, panel)) return;
  if (tier === "phone") maximizeIfTiled(api, panel);
}

// dockview's own DEFAULT_FLOATING_GROUP_POSITION is a bare 300x300
// (constants.js) — comfortably enough for chrome-only panels, but a
// terminal panel's xterm instance fits fewer than the server's 40
// minimum columns at that width even at the
// terminal settings' default fontSize (14px, AppearanceSection.tsx), and
// gets worse at any larger size the fontSize slider allows (10-20px). Below
// that floor the pty keeps running at the floored size regardless — see
// GeometryMessage's own doc comment (ws-protocol.ts) — so the visible
// xterm grid silently drifts from what the pty is actually drawing, and
// input from a viewport smaller than that grid reads as "the terminal
// stopped responding" (issue: small panes/floating windows ignoring
// input). 720x460 clears 40x4 with margin at every allowed fontSize.
// Applied to every panel kind opened via desktopPositioning below, not
// just terminal ones — a timeline/task-detail panel squeezed into
// 300x300 is unusable too, even though only a terminal pane is actually
// broken by it.
const DEFAULT_FLOATING_PANEL_SIZE = { width: 720, height: 460 };

// The float-if-tiled-else-dock desktop positioning shared by every
// open-or-focus-by-stable-id helper below (openSessionPanel,
// openTimelinePanel, openBrowserPanePanel, openTaskDetailPanel, and
// openOrFocusProjectPanel via its own applyDesktopPositioning gate): float
// only when there's a tiled panel to peek across, giving the floating group
// an explicit size (see DEFAULT_FLOATING_PANEL_SIZE above) rather than
// dockview's cramped default; otherwise dock into the grid via `position:
// { direction: "right" }` (see openSessionPanel's own comment on why this
// is needed even without an existing floating group — a bare `addPanel`
// would land back inside one).
function desktopPositioning(
  api: DockviewApi,
): { floating: { width: number; height: number } } | { position: { direction: "right" } } {
  return hasTiledPanels(api)
    ? { floating: DEFAULT_FLOATING_PANEL_SIZE }
    : { position: { direction: "right" } };
}

// The tablet bands that keep a grid (700-799px and 1100-1279px, #3010) still
// never float a panel on a touch-first width: a new panel docks as a column
// while fewer than two are tiled, and joins a tiled group as a tab after
// that. This was the "tablet pane cap" setting (2 or 3); the 800-1099px band
// now shows two halves instead, so the setting is gone and the limit is 2.
const TABLET_COLUMN_LIMIT = 2;

// Tablet tier plan, PR 4 — the capped-grid policy that gives tablet real
// layout work of its own, rather than being a relabeled desktop. Docks as
// its own column (`position: { direction: "right" }`) while fewer than
// `cap` columns are tiled; once the cap is reached, a new panel opens as a
// tab in a tiled group instead — never as a float, so no floating-window
// touch interaction is introduced on tablet at all.
//
// Grouped by `group.id`, not by panel count: a tablet group that already
// holds two tabs (from a user manually tabbing panels together, or PR 1's
// now-scrollable strip) still counts as ONE column against the cap, not
// two — the cap limits simultaneously visible columns, not open panels.
//
// Independent review — the at-cap branch used to return a bare `{}`,
// relying on dockview's own default of attaching to `api.activeGroup`.
// That's an ambiguity, not a determinism: desktopPositioning floats every
// panel opened once a tiled one exists, so a workspace that started at
// desktop width and was later narrowed into tablet range can have a
// floating group as `activeGroup` (applyLayoutPresentation's tablet branch
// only exits stale maximize and restores headers — it doesn't close or
// re-tile pre-existing floats). A bare add there would tab the new panel
// into that FLOATING group, reintroducing exactly the floating-window
// touch interaction this function's own contract says tablet must never
// have. Targeting a tiled panel explicitly (preferring the active one when
// it's tiled, else the first tiled panel — same fallback
// applyLayoutPresentation itself already uses to pick a maximize target)
// removes the ambiguity instead of relying on it resolving the way this
// function needs.
function tabletPositioning(
  api: DockviewApi,
):
  | { position: { direction: "right" } }
  | { position: { referencePanel: IDockviewPanel; direction: "within" } }
  | Record<string, never> {
  const tiledPanels = api.panels.filter(isTiledPanel);
  if (tiledColumnCount(api.panels) < TABLET_COLUMN_LIMIT)
    return { position: { direction: "right" } };
  const target =
    api.activePanel && isTiledPanel(api.activePanel) ? api.activePanel : tiledPanels[0];
  if (!target) return {};
  return { position: { referencePanel: target, direction: "within" } };
}

// #1440 (b) — a bare add (phone's usual `{}`) lands in `api.activeGroup`
// (verified in dockview-core's `_doAddPanel`), which is only ever the
// group phone actually shows when it's tiled. `activeGroup` can still be a
// floating one — e.g. a desktop/tablet layout that shrank into phone
// without re-tiling its float, or the group `onOpenSession`'s
// stranded-float branch just closed — and a bare add there reopens the
// panel right back into (or behind) that same floating group, invisible
// under the "one maximized tiled group" phone model. Target the first
// tiled group explicitly whenever `activeGroup` isn't one; every phone
// open helper that actually routes through `positioningForTier` shares
// this fix, not just the stranded-float path that surfaced it — session,
// timeline, task detail, device, and the project GitHub/Git/Agent Rules/
// Dock Config/Skills panels. The project Browser pane used to be the one
// exception — `openOrFocusProjectPanel`'s `applyDesktopPositioning` gate (a
// pre-existing quirk, see that config's own doc comment) skipped this
// function entirely for it, on every tier, so this fix never reached it
// (issue #1452). `openOrFocusProjectPanel` now routes phone through here
// regardless of that gate — which still governs desktop/tablet only — so
// the Browser pane gets the same float-avoidance as every other panel kind.
function phonePositioning(
  api: DockviewApi,
): { position: { referencePanel: IDockviewPanel; direction: "within" } } | Record<string, never> {
  const activeGroup = api.activeGroup;
  if (!activeGroup || isTiledGroup(activeGroup)) return {};
  const target = api.panels.find(isTiledPanel);
  if (!target) return {};
  return { position: { referencePanel: target, direction: "within" } };
}

// Single switch every open-or-focus-by-stable-id helper below routes
// through: phone never positions explicitly (bare add, single-pane via
// maximizeGroup — see each caller's own `layout.tier === "phone"` check),
// unless the active group isn't tiled (phonePositioning above); tablet uses
// the capped grid above; desktop is unchanged.
function positioningForTier(
  api: DockviewApi,
  layout: LayoutContext,
):
  | { floating: { width: number; height: number } }
  | { position: { direction: "right" } }
  | { position: { referencePanel: IDockviewPanel; direction: "within" } }
  | Record<string, never> {
  // The halves show one grid pane at a time on the left, like the phone: a
  // new panel must land in a tiled group, never float (a float cannot be
  // maximized).
  if (halvesActive()) return phonePositioning(api);
  switch (layout.tier) {
    case "phone":
      return phonePositioning(api);
    case "tablet":
      return tabletPositioning(api);
    case "desktop":
      return desktopPositioning(api);
  }
}

// A dockview panel's `params` is untyped (Parameters = Record<string,
// unknown> | undefined) from the group/board's point of view — only a
// `terminal` component panel's params are actually `{ sessionId: number }`;
// a sibling panel could in principle be a GitHubPanel/BrowserPanel
// with no sessionId at all, so every caller must guard rather than assume.
// Shared by PaneTab.tsx (the tab-group attention accent) and
// MobileSessionBar.tsx (the phone session switcher) so the two don't
// carry two copies of the same narrowing.
export function panelSessionId(panel: IDockviewPanel): number | undefined {
  const id = panel.params?.sessionId;
  return typeof id === "number" ? id : undefined;
}

/**
 * Issue #1877 — which projects have a session open in the active workspace.
 * App.tsx's `workspaceProjectIds` memo is this function. The Dock and the
 * sidebar both start from that one array. Workspace pins and "+ Add project"
 * pins are unioned on afterwards by `scopedProjectIds` (dockHelpers.ts) — the
 * membership both surfaces render (#3537, #4014). Folding the pins into this
 * walk would hide the distinction the Dock's remove button depends on (a
 * Dock-pin-only column versus one that is tiled or pinned to the workspace).
 *
 * Walks every panel, not only tiled ones: a project whose only open
 * session is a floating peek still belongs here (the same reason App.tsx
 * does not reuse the phone switcher's tiled-only list). First-seen order
 * is kept so the Dock's columns don't reshuffle on every render.
 */
export function workspaceProjectIdsFromPanels(
  panels: ReadonlyArray<{ params?: { sessionId?: unknown } | undefined }>,
  sessions: ReadonlyArray<{ id: number; projectId: number }>,
): number[] {
  const ids: number[] = [];
  for (const panel of panels) {
    const sessionId = panel.params?.sessionId;
    if (typeof sessionId !== "number") continue;
    const session = sessions.find((s) => s.id === sessionId);
    if (!session) continue;
    if (!ids.includes(session.projectId)) ids.push(session.projectId);
  }
  return ids;
}

/**
 * Issue #1877 — terminal panes already in the live layout. Activating one
 * of these focuses that pane (openSessionPanel / onOpenSession look the
 * panel up by `session-<id>`) instead of adding a second one. A timeline
 * or browser pane for the same session is a different panel and does not
 * count: the sidebar row opens the terminal.
 */
export function openTerminalSessionIds(panels: ReadonlyArray<{ id: string }>): number[] {
  const ids: number[] = [];
  for (const panel of panels) {
    if (!panel.id.startsWith("session-")) continue;
    const sessionId = sessionIdFromPanelId(panel.id);
    if (sessionId == null || ids.includes(sessionId)) continue;
    ids.push(sessionId);
  }
  return ids;
}

/**
 * The session id encoded in a dockview panel id, or null.
 *
 * Panel ids are `<kind>-<sessionId>` for the kinds that belong to a
 * session — `session-12`, `timeline-12`, `browserPane-12` — and an editor-only
 * file panel opened from a session-rooted file tree is
 * `file-<projectId>-@<sessionId>-<path>` (see filePanelId). Used to answer
 * "is this session the one currently open?" without needing the panel
 * object, which the sidebar's rows do not have.
 *
 * Same shape as BrowserPanel.tsx's own `activePanelId` parse; extracted here
 * so both read the one definition of the id format.
 */
export function sessionIdFromPanelId(panelId: string | null | undefined): number | null {
  if (!panelId) return null;
  const own = sessionIdFromSessionPaneId(panelId);
  if (own != null) return own;
  const match = panelId.match(/^file-\d+-@(\d+)-/);
  return match ? parseInt(match[1]!, 10) : null;
}

// #98 item 4's auto-focus-on-attention effect (App.tsx) — which panel ids
// should be brought into view for a live-refresh poll tick, given the set
// of session ids that already had `attention` the *previous* tick (so this
// only fires on the transition, not every tick attention stays true — same
// shape as the existing seenAttentionRef/seenExitedRef notification
// effects). Pulled out as its own pure function (rather than inlined in the
// effect, like those two are) so the transition logic itself — independent
// of the separate Settings gate and the dockviewApi.getPanel/setActive
// calls, both of which need a live DockviewApi to test — has a unit test
// that doesn't need to mount App.tsx's dockview tree. Panel ids are
// deterministic (`session-${id}`, matching openSessionPanel above).
export function attentionTransitionPanelIds(
  sessions: Pick<Session, "id" | "attention">[],
  previouslyAttention: ReadonlySet<number>,
): string[] {
  return sessions
    .filter((s) => s.attention && !previouslyAttention.has(s.id))
    .map((s) => `session-${s.id}`);
}

// Phase 5 (Track B, issue #194 5.4) — same shape as attentionTransitionPanelIds
// above: a pure "what's new since last tick" detector, so the transition
// logic (which live children have just appeared) is unit-testable without a
// live DockviewApi. Only LIVE children (parentSessionId set, status
// "active") are candidates — a child that appeared and was already killed
// between poll ticks has nothing worth opening a panel for.
export function newChildSessionIds(
  sessions: Pick<Session, "id" | "parentSessionId" | "status">[],
  previouslySeen: ReadonlySet<number>,
): number[] {
  return sessions
    .filter((s) => s.parentSessionId !== null && s.status === "active" && !previouslySeen.has(s.id))
    .map((s) => s.id);
}

// Given a live DockviewApi and a child session's parentSessionId, returns
// the dockview `position` for opening the child's NEW panel next to its
// parent's — the same reference-panel placement App.tsx's split-launch
// effect already uses (`position: { referencePanel, direction }`), not a
// new `addGroup`-based layout engine. Returns undefined when the parent's
// own panel isn't part of the CURRENT dockview instance (a different or
// inactive workspace, or a parent the user never opened) — the caller must
// skip auto-opening entirely in that case rather than falling back to a
// position-less addPanel(), which would silently land the child's terminal
// in whatever group is currently active (independent review finding, PR #430).
export function childPanelPosition(
  api: DockviewApi,
  parentSessionId: number,
  direction: "right" | "below" | "within" = "right",
): { referencePanel: IDockviewPanel; direction: "right" | "below" | "within" } | undefined {
  const referencePanel = api.getPanel(`session-${parentSessionId}`);
  return referencePanel ? { referencePanel, direction } : undefined;
}

// Issue #1624 — whether a newly appeared child's panel should auto-open: the
// global setting opts every child in, and a spawn-time `open` hint (the
// agent's explicit request, carried on the child's row) opts that one child
// in even when the setting is off.
export function childWantsAutoOpen(
  child: Pick<Session, "openHint" | "createdAt">,
  autoOpenChildPanels: boolean,
  now: number,
): boolean {
  // The hint is only actionable inside its freshness window, checked here at
  // the decision point so a stale never-opened child can't be re-armed by a
  // later hint widening the gate.
  return autoOpenChildPanels || (Boolean(child.openHint) && isFreshHint(child.createdAt, now));
}

// How long a spawn-time `open` hint stays actionable. The hint is never
// cleared server-side, so without a bound an active hinted child whose parent
// panel isn't open would be retried (and could pop open) for the tab's whole
// lifetime, and a page reload would replay every old hint.
const FRESH_HINT_WINDOW_MS = 60_000;

function isFreshHint(createdAt: string, now: number): boolean {
  // max(0, …): a server clock ahead of the client reads as "just spawned".
  return Math.max(0, now - Date.parse(createdAt)) < FRESH_HINT_WINDOW_MS;
}

/** Ids of active, hinted children spawned within FRESH_HINT_WINDOW_MS — the
 * ones the auto-open effect must keep "unseen" so a later tick still opens
 * them (seeding tick, parent panel not open yet). */
export function freshHintedChildIds(
  sessions: ReadonlyArray<Pick<Session, "id" | "openHint" | "status" | "createdAt">>,
  now: number,
): Set<number> {
  const ids = new Set<number>();
  for (const s of sessions) {
    if (
      s.openHint &&
      s.status === "active" &&
      now - Date.parse(s.createdAt) < FRESH_HINT_WINDOW_MS
    ) {
      ids.add(s.id);
    }
  }
  return ids;
}

type ChildPosition = NonNullable<ReturnType<typeof childPanelPosition>>;

/** One tick of the auto-open-child-panel effect (App.tsx), as a pure function
 * so the seed / retry / opened bookkeeping is unit-tested instead of probed.
 * `toOpen` are the panels to add; `nextSeen` is the seen set to store —
 * fresh hinted children that were NOT opened this tick (seeding tick, or the
 * parent's panel isn't open yet) stay out of it so a later tick retries them. */
export function planAutoOpenChildren(opts: {
  sessions: Session[];
  previouslySeen: ReadonlySet<number>;
  seeded: boolean;
  autoOpenChildPanels: boolean;
  now: number;
  hasPanel: (panelId: string) => boolean;
  positionFor: (child: Session) => ChildPosition | undefined;
}): { toOpen: { child: Session; position: ChildPosition }[]; nextSeen: Set<number> } {
  const retry = freshHintedChildIds(opts.sessions, opts.now);
  // A child already handled (opened, or found open) stays seen for good: the
  // retry is only for hinted children that were never opened. Without this,
  // a hinted child opened on one tick fell back out of the seen set on the
  // next (it is still fresh), so closing its panel inside the freshness
  // window reopened it on the following poll.
  for (const id of opts.previouslySeen) retry.delete(id);
  const toOpen: { child: Session; position: ChildPosition }[] = [];
  if (opts.seeded) {
    for (const childId of newChildSessionIds(opts.sessions, opts.previouslySeen)) {
      const child = opts.sessions.find((s) => s.id === childId);
      if (!child || child.parentSessionId === null) continue;
      if (opts.hasPanel(`session-${child.id}`)) {
        retry.delete(child.id);
        continue;
      }
      if (!childWantsAutoOpen(child, opts.autoOpenChildPanels, opts.now)) continue;
      // No position = the parent's panel isn't in the current dockview (PR
      // #430): skip rather than add a position-less panel to a random group.
      const position = opts.positionFor(child);
      if (!position) continue;
      toOpen.push({ child, position });
      retry.delete(child.id);
    }
  }
  return {
    toOpen,
    nextSeen: new Set(opts.sessions.filter((s) => !retry.has(s.id)).map((s) => s.id)),
  };
}

// Pure gate for the auto-open-child-panel effect (App.tsx) — pulled out so
// each of its five independent conditions has its own unit test without a
// live DockviewApi (there is no App.test.tsx in this codebase). `restoring`
// is the fix for a same-tick workspace-switch race: `workspaceRestored`
// (computed by the caller) can read true for one render before that same
// workspace-restore effect's own `restoringRef.current` flips to false
// (deferred via setTimeout) — a child arriving in that exact tick would
// otherwise get its panel opened right before the restore's own autosave
// effect discards the change as the restore's "echo", so it never persists.
// Blocking here is safe to no-op: the caller only marks a child "seen" from
// inside its own gated branch, so a child skipped by `restoring` is still
// correctly detected as new the next tick once restoring flips false.
export function shouldAutoOpenChildPanels(input: {
  workspaceRestored: boolean;
  hasDockviewApi: boolean;
  autoOpenChildPanels: boolean;
  sessionsLoaded: boolean;
  restoring: boolean;
}): boolean {
  return (
    input.workspaceRestored &&
    input.hasDockviewApi &&
    input.autoOpenChildPanels &&
    input.sessionsLoaded &&
    !input.restoring
  );
}

// #3033 — where a desktop client adds a session opened on the fold or the
// phone (the owner's placement rule, issue #3033). The user's own column
// count is the limit for width; each column may be split once into two rows;
// after that, tabs:
//   1. one pane in the workspace: the new one opens to its right, 50/50;
//   2. two or more columns: no column is added; a column with a single row is
//      split `below` (so two columns fill to 2x2, three to 3x2);
//   3. every column has two rows, or a split would break the size floor: tab;
//   4. the pane split, or tabbed into, is the reference session's when rule 2
//      allows it, else the largest one rule 2 allows; a tab goes to the
//      reference session's pane, else the pane last active;
//   5. size floor: a split only happens when the axis it halves keeps at
//      least PENDING_OPEN_MIN_COLS (a `right` split) or PENDING_OPEN_MIN_ROWS
//      (a `below` split) terminal cells in both resulting panes. Only the
//      halved axis is checked; the other one does not change. The floor
//      (40 x 10) only stops slivers in a small window: 2x2 must fill on a
//      1440px laptop with both sidebars open (a grid about 900 x 700px), so
//      it never shapes a normal layout (#3033 review);
//   6. focus: not decided here. The caller adds the pane inactive; the
//      issue's "attention marker until first activated" is not implemented,
//      because no such marker exists yet (the pane shows the session's own
//      status badge only);
//   7. an empty workspace: the caller adds the session as its only pane
//      (null here).
// A "column" is a top-level horizontal division of the grid, found from the
// groups' rects: a vertical line no group straddles. A layout whose columns
// are not each a plain stack of rows (nested the other way) counts its leaf
// panes instead: fewer than 2 x columns and room above the floor splits the
// largest pane `below`, anything else is a tab. Pure: the hook
// (useApplyPendingOpens) measures the rects and adds the panel.

export const PENDING_OPEN_MIN_COLS = 40;
export const PENDING_OPEN_MIN_ROWS = 10;
// Sub-pixel slack when comparing edges of rects dockview laid out.
const RECT_EPSILON_PX = 1;

export interface GroupRect {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One terminal cell, in px, at the desktop's terminal font. */
export interface CellMetrics {
  cellWidth: number;
  cellHeight: number;
}

export type PendingOpenPlacement =
  { referenceGroup: string; direction: "right" | "below" } | { referenceGroup: string; tab: true };

/** Whether halving `rect` along `direction` keeps the floor on that axis. */
function canSplit(rect: GroupRect, direction: "right" | "below", metrics: CellMetrics): boolean {
  return direction === "right"
    ? rect.width / 2 + RECT_EPSILON_PX >= PENDING_OPEN_MIN_COLS * metrics.cellWidth
    : rect.height / 2 + RECT_EPSILON_PX >= PENDING_OPEN_MIN_ROWS * metrics.cellHeight;
}

function area(rect: GroupRect): number {
  return rect.width * rect.height;
}

function largest(rects: readonly GroupRect[]): GroupRect | undefined {
  let best: GroupRect | undefined;
  for (const rect of rects) if (!best || area(rect) > area(best)) best = rect;
  return best;
}

/** The grid's top-level columns: groups between vertical lines no group
 * straddles, left to right. */
export function columnsOfGroups(groups: readonly GroupRect[]): GroupRect[][] {
  const cuts = [...new Set(groups.map((g) => g.x + g.width))]
    .sort((a, b) => a - b)
    .filter((cut) =>
      groups.every((g) => g.x + g.width <= cut + RECT_EPSILON_PX || g.x >= cut - RECT_EPSILON_PX),
    );
  const columns: GroupRect[][] = [];
  let left = -Infinity;
  for (const cut of cuts) {
    const members = groups.filter(
      (g) => g.x >= left - RECT_EPSILON_PX && g.x + g.width <= cut + RECT_EPSILON_PX,
    );
    if (members.length > 0) columns.push(members);
    left = cut;
  }
  return columns;
}

/** A column that is a plain vertical stack: every member spans its width. */
function isStackOfRows(column: readonly GroupRect[]): boolean {
  const x = Math.min(...column.map((g) => g.x));
  const right = Math.max(...column.map((g) => g.x + g.width));
  return column.every(
    (g) =>
      Math.abs(g.x - x) <= RECT_EPSILON_PX && Math.abs(g.x + g.width - right) <= RECT_EPSILON_PX,
  );
}

export function placePendingOpen(input: {
  /** The workspace's tiled groups (floating ones left out). */
  groups: readonly GroupRect[];
  /** The group holding the reference session's pane, if it is open. */
  referenceGroupId: string | null;
  /** The group last active on this desktop, for a tab without a reference. */
  activeGroupId: string | null;
  metrics: CellMetrics;
}): PendingOpenPlacement | null {
  const { groups, metrics } = input;
  if (groups.length === 0) return null;
  const byId = (id: string | null) => (id === null ? undefined : groups.find((g) => g.id === id));
  const reference = byId(input.referenceGroupId);
  const tab = (): PendingOpenPlacement => ({
    referenceGroup: (reference ?? byId(input.activeGroupId) ?? largest(groups)!).id,
    tab: true,
  });

  if (groups.length === 1) {
    const only = groups[0]!;
    return canSplit(only, "right", metrics)
      ? { referenceGroup: only.id, direction: "right" }
      : tab();
  }

  const columns = columnsOfGroups(groups);
  if (columns.every(isStackOfRows)) {
    // Rule 2: only a column still holding a single row may be split.
    const splittable = columns
      .filter((column) => column.length === 1)
      .map((column) => column[0]!)
      .filter((rect) => canSplit(rect, "below", metrics));
    const target =
      (reference && splittable.find((r) => r.id === reference.id)) ?? largest(splittable);
    return target ? { referenceGroup: target.id, direction: "below" } : tab();
  }

  // Nested the other way: count leaf panes.
  const big = largest(groups)!;
  if (groups.length < 2 * columns.length && canSplit(big, "below", metrics)) {
    return { referenceGroup: big.id, direction: "below" };
  }
  return tab();
}

// Where a NEW panel lands: dockview's own placement options. A panel either
// floats (with an explicit size, so it is big enough to use) or is positioned
// relative to another panel/group — never both, and neither at all means "a
// bare add into the active group". The union mirrors dockview's own
// AddPanelOptions, which takes one or the other.
type PanelPlacement =
  | { floating: { width: number; height: number } }
  | { position: AddPanelPositionOptions }
  | Record<string, never>;

/**
 * What a panel open-or-focus needs to know: what the panel IS (its
 * component, title and params), and the two ways the eleven openers below
 * used to differ from each other.
 *
 * The two differences are the point of the extraction (issue #2410) — they
 * are spelled out here rather than left to each caller's own copy:
 *
 *  - `retargetParams`: two of the openers (openFileEditorPanel,
 *    openExternalFilePanel) re-target an ALREADY-OPEN
 *    panel through `updateParameters` — a fresh `rev`, so the panel switches
 *    to what was just asked for instead of showing its previous target. The
 *    others leave the open panel exactly as it is.
 *  - `applyDesktopPositioning`: the project-panel opener applies the tier
 *    positioning only conditionally — phone always (phonePositioning's own
 *    float-avoidance, issue #1452), desktop and tablet only when the panel's
 *    config says so. The Browser pane's config is the one that says no
 *    (ProjectPanelKindConfig's own doc comment). Every other opener applies
 *    the tier positioning on every tier, which is what the default here
 *    means.
 */
export interface OpenOrFocusPanelSpec {
  /** The registered dockview component (panels/registry.tsx). */
  component: string;
  /** A separate tab component, for the panels that render their own tab. */
  tabComponent?: string;
  /** The panel's title. */
  title?: string;
  /** The panel's params — what a newly created panel is opened with. */
  params: Record<string, unknown>;
  /**
   * The params an already-open panel is re-targeted with (through
   * `updateParameters`). Left out, an open panel is focused exactly as it
   * is.
   */
  retargetParams?: Record<string, unknown>;
  /**
   * Whether the desktop and tablet tiers apply the tier positioning.
   * Defaults to true; phone always applies it (see phonePositioning's own
   * comment on the float-avoidance fix, issue #1452).
   */
  applyDesktopPositioning?: boolean;
  /**
   * An explicit placement for the new panel, instead of the tier
   * positioning — how a drag-and-drop picks its own target.
   */
  position?: AddPanelPositionOptions;
}

/**
 * Opens the panel `panelId` — or focuses it when it is already open.
 *
 * The one place every open-or-focus-by-stable-id opener below routes
 * through. Each of them used to carry its own copy of the same preamble
 * (`const existing = api.getPanel(panelId)` … `api.addPanel({...})`), and
 * the copies had drifted; OpenOrFocusPanelSpec carries the two differences
 * explicitly so no opener has to re-derive them.
 *
 * `layout` is the tier context every opener has. It is optional only for
 * the drag-and-drop path (dropSessionPanel), which places the panel itself
 * — there is no tier to position for, and that path has never maximized the
 * panel it opened.
 */
export function openOrFocusPanel(
  api: DockviewApi,
  panelId: string,
  spec: OpenOrFocusPanelSpec,
  layout?: LayoutContext,
): void {
  const existing = api.getPanel(panelId);
  if (existing) {
    if (spec.retargetParams) existing.api.updateParameters(spec.retargetParams);
    // The activate-and-maximize-on-phone rule lives in exactly one place:
    // focusPanelForTier, the helper the sidebar's own focus paths already go
    // through (auto-focus on attention, the post-workspace-switch
    // highlight). Without a tier there is nothing to maximize for — the
    // drag-and-drop path just activates the panel.
    if (layout) focusPanelForTier(api, existing, layout.tier);
    else existing.api.setActive();
    return;
  }

  // Where the new panel lands. An explicit placement (a drag-and-drop's own
  // target) wins; otherwise the tier positioning — on every tier, unless the
  // panel's spec opts out of the desktop/tablet tiers. See
  // positioningForTier's own comment for the tier switch: phone keeps its
  // existing bare add + maximizeGroup — it never has floating groups and
  // relies on the single-group + session-switcher model, which an explicit
  // position would break.
  const placement: PanelPlacement =
    spec.position !== undefined
      ? { position: spec.position }
      : layout &&
          (layout.tier === "phone" || halvesActive() || (spec.applyDesktopPositioning ?? true))
        ? positioningForTier(api, layout)
        : {};

  const panel = api.addPanel({
    id: panelId,
    component: spec.component,
    ...(spec.tabComponent ? { tabComponent: spec.tabComponent } : {}),
    title: spec.title,
    params: spec.params,
    ...placement,
  });
  if (layout) presentNewPanel(api, panel, layout.tier);
}

export function openSessionPanel(
  api: DockviewApi,
  session: Session,
  layout: LayoutContext,
  projects: { id: number; name: string | null }[],
  position?: AddPanelPositionOptions,
): void {
  const projectName = projects.find((p) => p.id === session.projectId)?.name ?? undefined;
  openOrFocusPanel(
    api,
    `session-${session.id}`,
    {
      component: "terminal",
      tabComponent: "terminal",
      title: initialPaneTitle(session, projectName),
      params: { sessionId: session.id },
      position,
    },
    layout,
  );
}

// Thin wrapper around openSessionPanel for callers that don't otherwise
// need the panel/project bookkeeping split out (e.g. PaneActionsMenu.tsx's
// promote flow) — same shape as openSessionPanel itself now that both take
// an explicit LayoutContext rather than either one resolving it internally.
export function openOrFocusSessionPanel(
  api: DockviewApi,
  session: Session,
  layout: LayoutContext,
  projects: { id: number; name: string | null }[],
): void {
  openSessionPanel(api, session, layout, projects);
}

// Issue #212 — opens (or focuses) a session's structured-event timeline
// panel (SessionTimeline.tsx). Same open-or-focus-by-stable-id and
// tier-positioned shape as openSessionPanel above, just a distinct
// `timeline-<id>` panel id/component so it can coexist with that session's
// own terminal panel (and be opened/closed independently of it).
export function openTimelinePanel(
  api: DockviewApi,
  session: Session,
  layout: LayoutContext,
  // The session's task title and number (#3285), as for the browser pane.
  titleCtx?: SessionTitleContext,
): void {
  openOrFocusPanel(
    api,
    `timeline-${session.id}`,
    {
      component: "timeline",
      title: `Timeline: ${sessionPaneTitle(session, titleCtx)}`,
      params: { sessionIds: [session.id] },
    },
    layout,
  );
}

// Phase 3 (#181) — opens (or focuses) a session's CDP-controlled browser
// pane (BrowserPane.tsx, distinct from the iframe-based BrowserPanel/
// `browser` component above). Same open-or-focus-by-stable-id and
// tier-positioned shape as openTimelinePanel above; a `browserPane-
// <sessionId>` panel id lets it coexist with that session's own terminal
// and timeline panels. The pane connects over /ws/browser/:sessionId
// (routes/browser.ts, #180), which resolves the session's *project*
// browser — there's no separate project lookup needed here.
export function openBrowserPanePanel(
  api: DockviewApi,
  session: Session,
  layout: LayoutContext,
  // The session's task title and number (#3285), so the pane is named the
  // way the sidebar names the session.
  titleCtx?: SessionTitleContext,
): void {
  openOrFocusPanel(
    api,
    `browserPane-${session.id}`,
    {
      component: "browserPane",
      title: browserAgentTitle(sessionPaneTitle(session, titleCtx)),
      params: { sessionId: session.id },
      // The pane can show Preview by now (#3371): focusing it to open the
      // session's browser switches it back, to this session, and attaches
      // (a fresh openRev, so a pane already in Agent's browser still does).
      retargetParams: { mode: "agent", agentSessionId: undefined, openRev: nextRev() },
    },
    layout,
  );
}

/**
 * Focuses a Browser pane already open in the workspace: an agent's-browser
 * `browserPane`, or a preview/legacy `browser` panel (#3403). A pane `prefer`
 * accepts (the followed session's, or its project's) wins over any other, so
 * a rail following one project does not land on another project's pane while
 * its own is open. Returns whether there was one, so the caller opens one
 * only when there was not.
 */
export function focusOpenBrowserPane(
  api: DockviewApi,
  layout: LayoutContext,
  prefer: (params: Record<string, unknown>) => boolean,
): boolean {
  const panes = api.panels.filter(
    (p) => p.api.component === "browserPane" || p.api.component === "browser",
  );
  const panel = panes.find((p) => prefer(p.api.getParameters?.() ?? {})) ?? panes[0];
  if (!panel) return false;
  focusPanelForTier(api, panel, layout.tier);
  return true;
}

// Opens (or focuses) a device's video/input panel (DevicePane.tsx, routes/
// device.ts) — same open-or-focus-by-stable-id and tier-positioned shape as
// openBrowserPanePanel above. A `device-<id>` panel id, not tied to any
// session (a device is host-global, unlike a browser pane's per-project
// binding — see the `devices` table's own schema.ts comment).
function devicePanelOptions(device: Device) {
  return {
    component: "device",
    title: device.name || device.avdName || device.serial || undefined,
    // The platform rides in the params (and so in the saved layout) so the
    // pane picks the right toolbar and input profile before its row is in
    // the store (#3540) — the devices list only loads while a poller runs.
    params: { deviceId: device.id, platform: device.platform },
  };
}

export function openDevicePanel(api: DockviewApi, device: Device, layout: LayoutContext): void {
  openOrFocusPanel(api, `device-${device.id}`, devicePanelOptions(device), layout);
}

// Desktop pop-out (#3011). Its own component key (`task-popout`) so a
// workspace switch does not sweep it: closeLegacyPanels only retires the
// legacy `task-detail` kind (#2963). The pop-out renders the sidebar's
// TaskDetailView; a saved `task-detail-<id>` is a redirect stub, closed
// before it is ever painted, and that task opens in the sidebar.
export function openTaskDetailPanel(api: DockviewApi, task: Task, layout: LayoutContext): void {
  openOrFocusPanel(
    api,
    `task-popout-${task.id}`,
    {
      component: "task-popout",
      title: `Task: ${task.title}`,
      params: { taskId: task.id },
    },
    layout,
  );
}

// PR 34h of the hook-extraction series — App.tsx used to declare six
// near-identical `onOpen*` callbacks inline (Git, Agent Rules, Dock
// Config, Skills, Browser, and formerly GitHub), each opening (or focusing) a single project-
// scoped tooling panel: same open-or-focus-by-`<kind>-<projectId>` shape as
// openSessionPanel/openTimelinePanel/openBrowserPanePanel/openTaskDetailPanel
// above, just keyed by project id instead of session/task id, and with a
// project-derived title instead of a session/task-derived one. Generalized
// here (usePanelOpener.ts, hooks/usePanelOpener.ts, wraps each call in its
// own useCallback) rather than separate copies.
export interface ProjectPanelKindConfig {
  // Both the dockview panel-id prefix (`<kind>-<projectId>`) and the
  // registered `component` name in panels/registry.tsx — identical for
  // every one of these panel kinds today, so one field covers both.
  kind: string;
  // Prefixed to the matching project's name for the panel's title (e.g.
  // "Skills" -> "Skills: my-project"), and used verbatim as the title when
  // no matching project is found (deleted project, or a stale/racing
  // lookup) — every one of the original callbacks used the identical
  // label for both cases (e.g. onOpenBrowser's "Browser" prefix), so a
  // single field covers both rather than two.
  titleLabel: string;
  // Whether to apply tier-based positioning (positioningForTier above) when
  // creating a NEW panel, on desktop and tablet. True for every kind except
  // `browser`: App.tsx's pre-existing onOpenBrowser never carried this
  // spread — a genuine asymmetry from the other five, not an oversight in
  // this generalization — so usePanelOpener.ts's onOpenBrowser passes
  // `false` here specifically to preserve that exact (surprising but
  // load-bearing "zero behavior change") quirk. See that hook's own
  // onOpenBrowser doc comment. Gates desktop and tablet positioning only —
  // a `browser` panel opened on tablet still stays a bare add, same
  // reasoning — but NOT phone: `openOrFocusProjectPanel` always routes
  // phone through `positioningForTier` regardless of this flag, so
  // `phonePositioning`'s float-avoidance fix (issue #1450) reaches the
  // Browser pane too (issue #1452) rather than leaving it able to bare-add
  // into a stranded floating group the way this flag would otherwise allow.
  applyDesktopPositioning: boolean;
}

export function openOrFocusProjectPanel(
  api: DockviewApi,
  projectId: number,
  projects: { id: number; name: string | null }[],
  layout: LayoutContext,
  config: ProjectPanelKindConfig,
): void {
  const project = projects.find((p) => p.id === projectId);
  openOrFocusPanel(
    api,
    `${config.kind}-${projectId}`,
    {
      component: config.kind,
      title: project ? `${config.titleLabel}: ${project.name}` : config.titleLabel,
      params: { projectId },
      // The one conditional positioning of the lot: phone always positions
      // (see phonePositioning's own comment), desktop and tablet only when
      // this panel kind's config says so.
      applyDesktopPositioning: config.applyDesktopPositioning,
    },
    layout,
  );
}

// Monotonic `rev` for re-targeting an open panel. Date.now() can repeat within
// one millisecond, and a repeated rev reads as "no re-target" to a consumer
// that keys on it (e.g. a memoized reveal-line token).
let revCounter = 0;
function nextRev(): number {
  revCounter = Math.max(revCounter + 1, Date.now());
  return revCounter;
}

/** Opens the project's file editor on `target.path` — focusing the existing
 * panel and re-targeting it (a fresh `rev` makes the panel reopen the same
 * path even if it was navigated away from meanwhile) rather than opening a
 * second one. `target.sessionId` roots it at that session's cwd (a worktree
 * session's own checkout); omitted/undefined roots it at the project. */
export function openFileEditorPanel(
  api: DockviewApi,
  projectId: number,
  projects: { id: number; name: string | null }[],
  layout: LayoutContext,
  target: { path?: string; sessionId?: number; line?: number },
): void {
  const project = projects.find((p) => p.id === projectId);
  const params = {
    projectId,
    path: target.path,
    sessionId: target.sessionId,
    line: target.line,
    rev: nextRev(),
  };
  openOrFocusPanel(
    api,
    `file-editor-${projectId}`,
    {
      component: "file-editor",
      title: project ? `Files: ${project.name}` : "Files",
      params,
      // The same params the panel was opened with — a fresh rev makes it
      // reopen the same path even if it was navigated away from meanwhile.
      retargetParams: params,
    },
    layout,
  );
}

/** Stable id of an editor-only file panel. One per file per checkout: the same
 * path in a session's worktree is a different file from the project's. The
 * session segment starts with `@`, which encodeURIComponent never leaves bare,
 * so no file name can be mistaken for it. */
export function filePanelId(projectId: number, path: string, checkout?: CheckoutRef): string {
  const segment =
    checkout === undefined
      ? ""
      : typeof checkout === "number"
        ? `@${checkout}-`
        : `@=${encodeURIComponent(checkout)}@-`;
  return `file-${projectId}-${segment}${encodeURIComponent(path)}`;
}

/** Opens `path` in an editor-only file panel (no file tree beside it) — one
 * panel per file, so opening the same file again just focuses it. Used by the
 * right sidebar's Files view, whose own tree already is the browser. With a
 * session id or host id as `checkout`, the file is read and written there.
 * `hostName` is named in the title when the project is on several hosts. */
export function openFileOnlyPanel(
  api: DockviewApi,
  projectId: number,
  projects: { id: number; name: string | null }[],
  layout: LayoutContext,
  path: string,
  checkout?: CheckoutRef,
  hostName?: string | null,
): void {
  const project = projects.find((p) => p.id === projectId);
  const base = path.split("/").pop() || path;
  const title = project ? `${base} — ${project.name}` : base;
  openOrFocusPanel(
    api,
    filePanelId(projectId, path, checkout),
    {
      component: "file-editor",
      title: hostName ? `${title} (${hostName})` : title,
      params: {
        projectId,
        path,
        sessionId: typeof checkout === "number" ? checkout : undefined,
        hostId: typeof checkout === "string" ? checkout : undefined,
        mode: "editor",
        rev: nextRev(),
      },
    },
    layout,
  );
}

/** Closes the editor-only file panels for `path` (or anything under it, for a
 * folder) in one checkout — the file was renamed, moved or deleted, so a panel
 * still pointing at the old path would only fail on its next save. The caller
 * has already refused the change while any of them held unsaved edits. */
export function closeFilePanelsUnder(
  api: DockviewApi,
  projectId: number,
  path: string,
  checkout?: CheckoutRef,
): void {
  const prefix = filePanelId(projectId, "", checkout);
  const exact = filePanelId(projectId, path, checkout);
  const under = `${exact}${encodeURIComponent("/")}`;
  for (const panel of [...api.panels]) {
    if (!panel.id.startsWith(prefix)) continue;
    if (panel.id === exact || panel.id.startsWith(under)) panel.api.close();
  }
}

/** Opens a read-only viewer for a file OUTSIDE the project (an agent's plan
 * under `~/.claude/plans`, ...) — one panel per path, so re-opening focuses
 * it. An empty `path` opens the viewer on its path bar (the palette's "Open
 * file by path"). Whether the path is allowed is the backend's call. */
export function openExternalFilePanel(
  api: DockviewApi,
  projectId: number,
  projects: { id: number; name: string | null }[],
  layout: LayoutContext,
  target: { path?: string; line?: number },
): void {
  const path = target.path ?? "";
  const project = projects.find((p) => p.id === projectId);
  const base = path.split("/").pop() || "Open file";
  const params = { projectId, path, line: target.line, rev: nextRev() };
  openOrFocusPanel(
    api,
    `external-file-${projectId}-${path ? encodeURIComponent(path) : "blank"}`,
    {
      component: "external-file",
      title: project ? `${base} — ${project.name}` : base,
      params,
      // A fresh rev/line so a second `file:line` link to the same file
      // scrolls.
      retargetParams: params,
    },
    layout,
  );
}

function buildPanelBase(session: Session, projects: { id: number; name: string | null }[]) {
  const projectName = projects.find((p) => p.id === session.projectId)?.name ?? undefined;
  return {
    id: `session-${session.id}`,
    component: "terminal" as const,
    tabComponent: "terminal" as const,
    title: initialPaneTitle(session, projectName),
    params: { sessionId: session.id },
  };
}

// Where a dragged session panel lands. Drag-and-drop always docks (issue
// #121) — the previous no-target branch floated, which meant a drag onto
// empty space (or onto a floating group, which reports no usable grid
// target) could never build a tiled layout. Only treat the target group as
// a real drop target when it's actually in the grid; a floating group's own
// quadrant target isn't one.
function dropPosition(target: DropTarget | null): AddPanelPositionOptions {
  if (target && target.group && isTiledGroup(target.group)) {
    if (target.location === "edge") {
      return { referenceGroup: target.group, direction: positionToDirection(target.position) };
    }
    return { referenceGroup: target.group, direction: "within" };
  }
  return { direction: "right" };
}

export function dropSessionPanel(
  api: DockviewApi,
  session: Session,
  projects: { id: number; name: string | null }[],
  target: DropTarget | null,
): void {
  const panelBase = buildPanelBase(session, projects);
  // No layout: a drop places the panel itself (see dropPosition above), so
  // there is no tier to position for — and this path has never maximized
  // the panel it opened.
  openOrFocusPanel(api, panelBase.id, {
    component: panelBase.component,
    tabComponent: panelBase.tabComponent,
    title: panelBase.title,
    params: panelBase.params,
    position: dropPosition(target),
  });
}

// A device row dropped on the grid (#3748): its pane, where it was dropped.
// Same placement as dropSessionPanel; an open pane is focused instead.
export function dropDevicePanel(api: DockviewApi, device: Device, target: DropTarget | null): void {
  openOrFocusPanel(api, `device-${device.id}`, {
    ...devicePanelOptions(device),
    position: dropPosition(target),
  });
}

function collectFloatingPanelIds(
  floatingGroups: NonNullable<SerializedDockview["floatingGroups"]>,
): Set<string> {
  const ids = new Set<string>();
  for (const fg of floatingGroups) {
    if (fg.data) {
      if (fg.data.activeView) ids.add(fg.data.activeView);
      for (const v of fg.data.views) ids.add(v);
    }
    if (fg.grid) {
      const walk = (node: { type: string; data: unknown }): string[] => {
        if (node.type === "leaf") {
          const d = node.data as { views?: string[]; activeView?: string };
          return [...(d?.views ?? []), ...(d?.activeView ? [d.activeView] : [])];
        }
        if (node.type === "branch" && Array.isArray(node.data)) {
          return node.data.flatMap((child) => walk(child as { type: string; data: unknown }));
        }
        return [];
      };
      for (const id of walk(fg.grid.root as { type: string; data: unknown })) ids.add(id);
    }
  }
  return ids;
}

// Panel ids whose dockview component is now only a deserialization stub (see
// TasksPanelRedirect.tsx's own header comment on why that stub can't just be
// deleted once blobs look clean) — kept registered purely so a saved
// workspace layout referencing them doesn't throw on restore, with nothing
// left to actually show. closeLegacyPanels below is the self-heal half: it
// closes any of these found in a *live*, already-restored dockview instance,
// so an activated workspace's blob gets rewritten (via the caller's own
// post-restore scheduleSave) instead of carrying the id forever.
const LEGACY_PANEL_IDS = ["tasks"] as const;

// Component kinds whose panels are swept by *kind* rather than by fixed id,
// because their ids are per project (`<kind>-<projectId>`). Each stays
// registered in panels/registry.tsx (like LEGACY_PANEL_IDS) as a redirect stub:
//  - `git` and `github`: the retired dock Git panel and GitHub grid panel,
//    both right-sidebar views now (GitPanelRedirect.tsx / GitHubPanelRedirect.tsx).
//  - `project-hub` and the five setup panels it once replaced: the retired
//    Project panel (#3406), whose editors are the Project settings dialog now
//    and Skills a drill-in of the sidebar's Project view (ProjectPanelRedirect.tsx).
// `task-detail` is swept too (#2963) but not listed here: its params carry a
// task id, not a project id. The live pop-out is a different kind
// (`task-popout`, openTaskDetailPanel) and is not swept — matching on
// `task-detail` would close a panel the user just popped out the next time
// this workspace is restored. A restored `task-detail` is closed before it
// is ever painted; the third callback tells the restore which task to open
// in the sidebar. The callback is optional: omitting it still closes the
// panels and opens nothing.
const LEGACY_PANEL_KINDS = [
  "git",
  "github",
  "project-hub",
  "agent-rules",
  "project-briefing",
  "project-setup",
  "dock-config",
  "skills",
] as const;

const TASK_DETAIL_ID_RE = /^task-detail-(\d+)$/;

// The task a restored `task-detail` panel was showing. Params win (that is
// what the panel renders); the id is the fallback for a blob that named the
// panel but dropped params. Anything else is closed and not opened.
function restoredTaskDetailId(panel: { id: string; params?: object }): number | null {
  const raw = (panel.params as { taskId?: unknown } | undefined)?.taskId;
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return raw;
  const match = TASK_DETAIL_ID_RE.exec(panel.id);
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  return parsed > 0 ? parsed : null;
}

const PROJECT_PANEL_ID_RE =
  /^(?:project-hub|file-editor|agent-rules|project-briefing|project-setup|dock-config|skills)-(\d+)$/;

/**
 * Ids of per-project panels (`project-hub-<id>`, `file-editor-<id>` and the
 * legacy setup kinds) whose project no longer exists, e.g. after it was merged
 * into another (issue #2232). The backend never parses a saved layout, so a
 * restored layout can still hold them; the caller closes these once the
 * project list has loaded.
 */
export function staleProjectPanelIds(
  panelIds: readonly string[],
  projectIds: readonly number[],
): string[] {
  return panelIds.filter((id) => {
    const match = PROJECT_PANEL_ID_RE.exec(id);
    return match !== null && !projectIds.includes(parseInt(match[1], 10));
  });
}

// Returns true if it closed anything, so the caller (App.tsx's restore
// effect) knows to persist the cleaned layout — same shape as its existing
// closedKilledPanels flag, kept separate from it since the two sweeps close
// panels for unrelated reasons.
//
// `onRetiredPanel` is told the kind and `projectId` of each swept retired-kind
// panel: fromJSON renders panel content on a later React pass, so the sweep
// closes the panel before its redirect stub could ever mount — this callback
// is how the restore still lands the user where the panel went (the caller
// decides which kinds open anything).
//
// `onRetiredTaskDetail` is the same for a restored legacy `task-detail-<id>`
// panel (#2963): `taskId` when one can be read, and whether that panel was
// the active one (several of them share a single sidebar slot; the caller
// opens one). The panel is still closed when the id cannot be read. Omitting
// the callback still closes the panels; it just does not open a sidebar task.
// `task-popout` is not this kind.
export function closeLegacyPanels(
  api: DockviewApi,
  onRetiredPanel?: (kind: string, projectId: number | undefined) => void,
  onRetiredTaskDetail?: (taskId: number, active: boolean) => void,
): boolean {
  let closed = false;
  for (const panel of [...api.panels]) {
    const kind = panel.api.component;
    if (kind === "task-detail") {
      const taskId = restoredTaskDetailId(panel);
      const active = panel.api.isActive === true;
      panel.api.close();
      closed = true;
      if (taskId !== null) onRetiredTaskDetail?.(taskId, active);
      continue;
    }
    if ((LEGACY_PANEL_KINDS as readonly string[]).includes(kind)) {
      const projectId = (panel.params as { projectId?: number } | undefined)?.projectId;
      panel.api.close();
      closed = true;
      onRetiredPanel?.(kind, projectId);
    }
  }
  for (const id of LEGACY_PANEL_IDS) {
    const panel = api.getPanel(id);
    if (panel) {
      panel.api.close();
      closed = true;
    }
  }
  return closed;
}

export function stripFloatingPanels(serialized: SerializedDockview): SerializedDockview {
  if (!serialized.floatingGroups || serialized.floatingGroups.length === 0) return serialized;

  const floatingIds = collectFloatingPanelIds(serialized.floatingGroups);
  const panels: Record<string, (typeof serialized.panels)[string]> = {};
  for (const [id, panel] of Object.entries(serialized.panels)) {
    if (!floatingIds.has(id)) panels[id] = panel;
  }

  const { floatingGroups: _fg, activeGroup, ...rest } = serialized;
  return {
    ...rest,
    panels,
    ...(typeof activeGroup === "string" && !floatingIds.has(activeGroup) ? { activeGroup } : {}),
  } as unknown as SerializedDockview;
}

// Issue #85 — dockview-core persists which group is maximized as
// `grid.maximizedNode` inside the serialized layout (Gridview.serialize(),
// dockview-core's own runtime), even though SerializedDockview["grid"]'s
// *declared* type omits it (root/height/width/orientation only) — a
// type/runtime mismatch, hence the local widened type below rather than a
// direct property access. Left unstripped, this means whichever side
// (desktop or mobile) happened to save last determines whether the OTHER
// side restores maximized — mobile's own maximizeGroup calls poison a
// desktop's saved layout, and vice versa. The fix is to treat maximization
// as pure viewport presentation that must never round-trip through
// persistence: strip it here, and let applyMobilePresentation below
// re-derive it live from the current breakpoint on every restore/resize.
type SerializedGridWithMaximized = SerializedDockview["grid"] & {
  maximizedNode?: unknown;
};

export function stripMaximizedNode(serialized: SerializedDockview): SerializedDockview {
  const grid = serialized.grid as SerializedGridWithMaximized;
  if (!grid || !("maximizedNode" in grid)) return serialized;
  const { maximizedNode: _maximizedNode, ...rest } = grid;
  return { ...serialized, grid: rest };
}

// Mobile UI/UX overhaul (see .claude/plans/we-need-to-work-iterative-planet.md,
// item A.2/A.3) — mirrors stripMaximizedNode's own reasoning one field over.
// applyMobilePresentation below sets `group.header.hidden` so dockview's own
// tab strip doesn't render a second, duplicate pane switcher underneath
// the phone session switcher (MobileSessionBar.tsx). dockview-core serializes that as `hideHeader`
// on each leaf group node inside `grid.root` (DockviewGroupPanelModel.toJSON,
// confirmed in the installed package) — left unstripped, mobile's hide would
// poison a desktop restore exactly the way unstripped maximization did before
// stripMaximizedNode existed. The `dockview` package this file imports from
// doesn't re-export the GroupPanelViewState/SerializedGridObject names its
// own SerializedDockview type is built from, so this walks the tree with a
// minimal structural type rather than importing them by name.
// One shape for the serialized grid tree, parameterized on what a leaf carries
// (`balanceSiblingsOf` below reads the group id; this one only needs the blob).
type SerializedGridNode<Leaf> =
  | { type: "leaf"; data: Leaf; size?: number; visible?: boolean }
  | { type: "branch"; data: SerializedGridNode<Leaf>[]; size?: number; visible?: boolean };

type GridTreeNode = SerializedGridNode<unknown>;

function stripHiddenHeadersNode(node: GridTreeNode): GridTreeNode {
  if (node.type === "branch" && Array.isArray(node.data)) {
    return { ...node, data: (node.data as GridTreeNode[]).map(stripHiddenHeadersNode) };
  }
  if (node.data && typeof node.data === "object" && "hideHeader" in node.data) {
    const { hideHeader: _hideHeader, ...rest } = node.data as Record<string, unknown>;
    return { ...node, data: rest } as GridTreeNode;
  }
  return node;
}

export function stripHiddenHeaders(serialized: SerializedDockview): SerializedDockview {
  const root = serialized.grid?.root as GridTreeNode | undefined;
  if (!root) return serialized;
  return {
    ...serialized,
    grid: {
      ...serialized.grid,
      root: stripHiddenHeadersNode(root) as SerializedDockview["grid"]["root"],
    },
  };
}

// #2120: an empty, hidden group in a saved layout is residue (dockview hides a
// grid group only for a popout or a maximize), so every load would restore it
// and every save write it back. Returns the same object when nothing matches.
export function stripEmptyHiddenGroups(serialized: SerializedDockview): SerializedDockview {
  const root = serialized.grid?.root as GridTreeNode | undefined;
  if (!root) return serialized;
  const removed = new Set<unknown>();
  const prune = (node: GridTreeNode): GridTreeNode | null => {
    if (node.type === "branch") {
      const children = node.data.map(prune);
      if (children.every((child, i) => child === node.data[i])) return node;
      const data = children.filter((child) => child !== null);
      return data.length > 0 ? { ...node, data } : null;
    }
    const group = node.data as { id?: string; views?: string[] };
    if (node.visible !== false || group.views?.length !== 0) return node;
    removed.add(group.id);
    return null;
  };
  const pruned = prune(root);
  if (pruned === root) return serialized;
  const { activeGroup, ...rest } = serialized;
  return {
    ...rest,
    // dockview needs a root branch, so an emptied grid keeps one with no children.
    grid: {
      ...serialized.grid,
      root: (pruned ?? { type: "branch", data: [] }) as SerializedDockview["grid"]["root"],
    },
    ...(activeGroup !== undefined && !removed.has(activeGroup) ? { activeGroup } : {}),
  };
}

// Workspace-autosave rate-limit-storm fix — a terminal panel's tab title
// ticks roughly once a second while an agent CLI is "thinking" (issue #69's
// live-title feature: Claude Code's `✳ Thinking… (23s · ...)` and similar
// elapsed-time counters from Codex/opencode), and dockview-core wires panel
// TITLE changes into the same `onDidPanelTitleChange`/`onDidLayoutChange`
// emitter as an actual layout edit. Left in the persisted blob, every OSC
// tick produced a distinct serialized blob (grid geometry never changed,
// but the title string did), which meant every tick scheduled — and, once
// the tick cadence landed just outside AUTOSAVE_DEBOUNCE_MS, actually sent —
// its own `PATCH /api/workspaces/:id`. A panel's title is runtime-derived
// (the live OSC stream, or `session.lastTitle` at restore) and doesn't
// belong in a *layout* blob's identity, so it's stripped here rather than
// merely deduped upstream (see useWorkspacePersistence.ts's own comment on
// why a same-blob dedupe alone wouldn't have been enough).
//
// Scoped to session (terminal) panels only — `session-<id>`, the id
// openSessionPanel/buildPanelBase always use — not every panel type: this
// is the one panel type with second-scale title churn; a GitHub/git/dock-
// config/etc. panel's title is computed once at creation and essentially
// static, so leaving those in the blob is harmless and keeps this change
// narrowly scoped to the actual source of the storm.
//
// Stripping this from what's saved means a *restored* workspace needs its
// terminal panels' titles re-derived some other way — see
// reseedSessionPanelTitles below, called once after every `fromJSON`
// restore (useWorkspacePersistence.ts) to cover exactly that gap.
export function stripSessionPanelTitles(serialized: SerializedDockview): SerializedDockview {
  let changed = false;
  const panels: Record<string, (typeof serialized.panels)[string]> = {};
  for (const [id, panel] of Object.entries(serialized.panels)) {
    if (id.startsWith("session-") && "title" in panel) {
      const { title: _title, ...rest } = panel;
      panels[id] = rest;
      changed = true;
    } else {
      panels[id] = panel;
    }
  }
  return changed ? { ...serialized, panels } : serialized;
}

// Companion to stripSessionPanelTitles: re-derives each restored terminal
// panel's title the same way a freshly-opened one gets it (openSessionPanel/
// buildPanelBase's own `initialPaneTitle(session, projectName)` — the
// session title order of #3285: the user's name, the task title, the agent's
// last-seen terminal title (`lastTitle`, issue #69), the worktree branch, the
// numbered launch name), since the persisted blob no longer carries it. Call this once, right after `dockviewApi.fromJSON(...)`
// — a live terminal reconnecting will overwrite it again in real time via
// TerminalPanelWrapper's own (now-throttled) onTitleChange, same as it
// always did; this only covers the gap between restore and that first live
// OSC event.
export function reseedSessionPanelTitles(
  api: DockviewApi,
  sessions: Session[],
  projects: { id: number; name: string | null }[],
): void {
  for (const panel of api.panels) {
    if (!panel.id.startsWith("session-")) continue;
    const sessionId = (panel.params as { sessionId?: number } | undefined)?.sessionId;
    if (sessionId == null) continue;
    const session = sessions.find((s) => s.id === sessionId);
    if (!session) continue;
    const projectName = projects.find((p) => p.id === session.projectId)?.name ?? undefined;
    panel.api.setTitle(initialPaneTitle(session, projectName));
  }
}

// Single choke point for both save paths (App.tsx's flushPendingSave and
// scheduleSave) so they can't drift — flushPendingSave previously wrote raw
// api.toJSON() with neither strip applied, leaking floating panels AND
// maximization through every workspace switch.
export function serializeForPersist(api: DockviewApi): SerializedDockview {
  return toRatios(
    stripEmptyHiddenGroups(
      stripHiddenHeaders(
        stripSessionPanelTitles(
          stripMaximizedNode(stripFloatingPanels(api.toJSON() as SerializedDockview)),
        ),
      ),
    ),
  );
}

/** Whether a tier shows one maximized pane: the phone, and the folded halves
 * (#3010). There a split exits the maximize, so a pane added without a user
 * gesture joins an existing group instead. */
export function isOnePanePresentation(tier: LayoutTier | "halves"): boolean {
  return tier === "phone" || tier === "halves";
}

// Issue #85 — the single entry point for mobile's "single active pane"
// presentation. Called from both the workspace-restore effect and the
// breakpoint-change effect in App.tsx, so it has to be idempotent and safe
// to call redundantly: hasMaximizedGroup() makes both the maximize and the
// exit branches no-ops when already in the target state. `activePanel` (not
// "the first panel" or "the last panel") is used as the maximize target
// because after fromJSON() it's the panel the restored layout itself
// designates as focused — the same one the phone session switcher shows as active
// (see App.tsx's panel.id === activePanelId check) — so picking a different
// panel would show one pane while highlighting a different tab.
//
// Mobile UI/UX overhaul, item A.2 — also syncs every group's `header.hidden`
// to the current breakpoint, so dockview's own tab strip doesn't render
// alongside the phone session switcher (the reported "doubled" pane
// switcher). Every group, not just the one about to be (de)maximized: a
// workspace restored from a desktop-authored layout can have several groups,
// and only one of them becomes the maximized/visible one here — the rest
// must still not show a header once they're switched to later (e.g. a
// direct `dockviewApi.maximizeGroup()` call elsewhere, which fires
// `onDidMaximizedGroupChange` — see App.tsx's own listener for that path).
// Setting `.hidden` directly toggles `display:none` on dockview's internal
// tabsContainer element (confirmed in the installed package) inside the
// group's own flex layout, which the browser reflows on its own — no
// separate dockview relayout call needed, and TerminalPane's existing
// ResizeObserver → refit picks up the resulting size change.
// Bug fix (independent code review): `api.activePanel`/`api.panels[0]` can
// be a FLOATING panel (desktopPositioning floats every panel opened once a
// tiled one already exists — panelUtils.ts's own desktopPositioning) —
// `api.maximizeGroup()` on one throws, verified against the installed
// dockview-core: `Gridview.maximizeView` calls `getGridLocation(view.
// element)`, which walks DOM ancestry looking for a `dv-grid-view` class and
// throws "Invalid grid element" once it runs off the top, which is exactly
// what a floating group's element does (it isn't in the grid tree). That
// throw used to escape mid-function, AFTER the header.hidden loop below had
// already run — leaving every header hidden with nothing maximized. Now:
// only tiled groups ever get their header hidden or get passed to
// maximizeGroup; a workspace with only floating panels maximizes nothing
// (there is nothing tiled to show single-pane) rather than crashing.
//
// The header.hidden sync itself is deliberately asymmetric: only TILED
// groups are ever hidden entering phone, but EVERY group (tiled or
// floating) is restored to visible leaving it. A floating group's header is
// its only drag handle and close button — hiding it was never done to begin
// with (the loop below only touches tiled groups going in) — but the
// restore direction has to cover both anyway, otherwise a group that was
// tiled while its header got hidden and then dragged into a floating
// position before the next breakpoint change would leave phone with a
// hidden header and no way to undo it.
//
// Tablet tier plan, PR 4 — renamed from applyMobilePresentation and
// branched on the resolved tier rather than an isMobile boolean, now that
// it's a three-state switch. This single-pane maximize-and-hide-headers
// behavior applies ONLY to the phone tier: tablet keeps every tiled group's
// header visible (PR 1's touch-scrollable strip is how a tablet user reaches
// a group's other tabs) and never proactively maximizes for tier reasons —
// it shares desktop's "not phone" branch below (restore every header, exit
// any maximize left over from a phone-tier session before this transition),
// the same cleanup desktop already needed with no special-casing added.
export function applyLayoutPresentation(
  api: DockviewApi,
  tier: LayoutTier | "halves",
  // #3010 — the pane to show when the one-pane presentation starts: on
  // folding, the one used last; on unfolding into the halves, the left one.
  preferPanelId?: string | null,
): void {
  const onePane = isOnePanePresentation(tier);
  for (const group of api.groups) {
    if (!onePane || isTiledGroup(group)) group.header.hidden = onePane;
  }
  if (!onePane) {
    if (api.hasMaximizedGroup()) api.exitMaximizedGroup();
    return;
  }
  const preferred = preferPanelId ? api.getPanel(preferPanelId) : undefined;
  if (preferred && isTiledPanel(preferred)) {
    preferred.api.setActive();
    api.maximizeGroup(preferred);
    return;
  }
  if (api.hasMaximizedGroup()) return;
  const panel =
    api.activePanel && isTiledPanel(api.activePanel)
      ? api.activePanel
      : api.panels.find(isTiledPanel);
  if (!panel) return;
  api.maximizeGroup(panel);
}

// Mobile/tablet pane-skew fix — a hidden splitview view's size in the
// installed dockview-core (`ViewItem.setVisible`) is cached as an absolute
// PIXEL value at the moment it's hidden, and nothing ever rescales that cache
// against a later width change. `applyLayoutPresentation`'s maximize (on
// entering phone) and exitMaximizedGroup (on leaving it) are only lossless
// when the grid is the same width at both calls — but useLayoutPresentation's
// breakpoint-change handler runs synchronously, one frame before dockview's
// own ResizeObserver-driven relayout picks up the new width, so a real fold/
// unfold always crosses them at different widths. The previously-visible
// group absorbs the deficit first (dockview's own `distributeEmptySpace`
// shrink order) and clamps at dockview's 100px group-minimum, and that ratio
// gets frozen into `saveProportions()` — converging, on repeated maximize/
// exit cycles (every `serializeForPersist`, every mobile tab tap), to a fixed
// point of `100 / (foldedWidth - 100)`, independent of the original tablet
// geometry. This pair of functions snapshots each tiled group's width
// proportion right before that maximize, and restores it via `setSize` (a
// live per-group resize equivalent to a sash drag, NOT a `fromJSON()`-style
// rebuild — verified against the installed dockview-core that this specific
// event chain is real: `GridviewPanelApi.setSize` fires
// `GridviewPanel._onDidChange`, which `Splitview`'s own per-item subscription
// (installed in `addView`) turns into `Splitview.onDidChange` ->
// `relayout()` -> `saveProportions()`, the same code path a manual sash drag
// takes, with no panel remount/reconnect anywhere in it) right after the
// matching exit, rather than trusting dockview's own cache. That
// verification covers the event chain, not the redistribution arithmetic
// itself below — this repo's test suite mocks `setSize` as a plain
// per-group write with no cross-item absorption, so it doesn't exercise
// dockview's own multi-item `relayout()`/`distributeEmptySpace()` behavior;
// treat this as reasoned from the source, not integration-verified.
//
// Scoped to a single row of tiled groups on purpose — restoring an arbitrary
// nested grid (rows AND columns both skewed) would need to walk dockview's
// internal branch-node tree, which isn't exposed through the public
// `DockviewApi`. `restoreTiledGroupWidths` below detects the multi-row case
// via a height-equality heuristic (tiled groups whose heights don't already
// match) and no-ops rather than redistributing width across groups that
// were never siblings in the same splitview. That heuristic is imprecise —
// a 2x2 grid (two side-by-side columns, each itself split into two stacked
// rows) can produce four same-height groups that aren't actually siblings —
// but a `setSize({width})` call against a group whose parent splitview
// stacks vertically maps onto the wrong axis in dockview-core's own
// `LeafNode`, which `Splitview.onDidChange` falls back to no-op'ing rather
// than corrupting, so this degrades safely today. That's an accident of
// dockview's internal event plumbing, not something this code establishes
// on its own — worth a real per-branch check if dockview's internals here
// ever change out from under it.
//
// The "last group absorbs the leftover" assumption below (dockview's own
// `distributeEmptySpace`, confirmed to shrink from the highest index
// backward when nothing has an explicit priority) also has an unhandled
// edge: if several groups are simultaneously near dockview's own group-
// minimum, one `setSize` call's own overflow can cascade backward into a
// group this loop already explicitly set earlier in the same pass. Bounded
// to "many tiled groups on an already-narrow width," not the common case —
// left as a known gap rather than chased here.
const ROW_HEIGHT_TOLERANCE_PX = 2;

// Used by restoreTiledGroupWidths: "is there a single row of tiled groups
// worth redistributing right now" — multi-row grids are rejected.
function eligibleTiledRowGroups(api: DockviewApi): DockviewGroupPanel[] | null {
  const groups = api.groups.filter(isTiledGroup);
  if (groups.length < 2) return null;
  const firstHeight = groups[0]!.api.height;
  const sameRow = groups.every(
    (group) => Math.abs(group.api.height - firstHeight) <= ROW_HEIGHT_TOLERANCE_PX,
  );
  return sameRow ? groups : null;
}

export function snapshotTiledGroupWidths(api: DockviewApi): Map<string, number> {
  const groups = api.groups.filter(isTiledGroup);
  const total = groups.reduce((sum, group) => sum + group.api.width, 0);
  const proportions = new Map<string, number>();
  if (total <= 0) return proportions;
  for (const group of groups) proportions.set(group.id, group.api.width / total);
  return proportions;
}

// Returns whether the proportions were actually applied (false = a no-op: nothing
// eligible, or the snapshot no longer matches the layout).
export function restoreTiledGroupWidths(
  api: DockviewApi,
  proportions: Map<string, number>,
): boolean {
  if (proportions.size === 0) return false;
  const groups = eligibleTiledRowGroups(api);
  if (!groups) return false;
  // A changed group count (a pane closed/opened during the phone excursion)
  // means the snapshot no longer describes the current layout — checked
  // against every CURRENT tiled group, not just the ones the snapshot
  // happens to recognize, so a newly-added group doesn't just get silently
  // excluded from an otherwise-applied redistribution.
  if (groups.length !== proportions.size) return false;
  if (!groups.every((group) => proportions.has(group.id))) return false;
  const total = groups.reduce((sum, group) => sum + group.api.width, 0);
  if (total <= 0) return false;
  // Skip the last group — dockview's own relayout gives it whatever's left
  // over, so rounding from the explicit `setSize` calls below lands in one
  // place instead of compounding into a visible gap or overlap. Known gap
  // (not chased here, see this section's own header comment): if several
  // groups are simultaneously near dockview's own group-minimum, one
  // `setSize` call's overflow can cascade backward into a group this loop
  // already explicitly set earlier in the same pass.
  for (const group of groups.slice(0, -1)) {
    const proportion = proportions.get(group.id);
    if (proportion === undefined) continue;
    group.api.setSize({ width: Math.round(proportion * total) });
  }
  return true;
}

// Balance the row or column a pane sits in — the split button's own result
// (dockview's `Sizing.Distribute`: 50/50, then 33/33/33) for panes that got
// there another way. A drag-to-split goes through dockview-core's
// `dropSizing`, hard-coded to `Sizing.Split` (halve the group the overlay was
// drawn over, leave its siblings alone), so a third pane lands as 50/25/25 and
// dockview exposes no option to change it.
//
// Works on either axis: the pane's parent branch is found in the serialized
// grid (`toJSON().grid`, root orientation alternating by depth), and each
// sibling is resized with `setSize` — the same live, sash-drag-equivalent
// resize `restoreTiledGroupWidths` uses. A sibling that is itself a branch (a
// stacked column inside a row, say) is resized through one of its DIRECT leaf
// children: a leaf's size on the parent's axis is its orthogonal size, which
// `BranchNode` re-emits exactly one level up, so a deeper leaf would not move
// the branch. Reasoned from the dockview-core source, not integration-verified.
// A branch with no direct leaf child can't be resized, so the whole balance
// bails rather than dividing its space among the others. The
// last participant is skipped so it absorbs the rounding, and the near-minimum
// cascade gap in `restoreTiledGroupWidths`'s header comment applies here too.
//
// Hidden nodes (`visible: false` in the serialized grid) are left out of the
// participants: a group dockview hid (a popout's reference group, say) takes no
// space, so counting it would hand its share to nobody — 4 slots for 3 visible
// panes, i.e. 25/25/50 where 33/33/33 was asked for.
//
// A hidden *target* is likewise dropped from its own sibling list, so balancing
// from a hidden pane resizes just the visible ones — intended, not an accident.
type GridNode = SerializedGridNode<{ id: string }>;

const isShown = (node: GridNode): boolean => node.visible !== false;

export interface ParentBranch {
  axis: "width" | "height";
  siblings: GridNode[];
}

export function findParentBranch(
  grid: { root: unknown; orientation: unknown },
  groupId: string,
): ParentBranch | null {
  const walk = (node: GridNode, horizontal: boolean): ParentBranch | null => {
    if (node.type !== "branch") return null;
    if (node.data.some((c) => c.type === "leaf" && c.data.id === groupId)) {
      const siblings = node.data.filter(isShown);
      return siblings.length > 1 ? { axis: horizontal ? "width" : "height", siblings } : null;
    }
    for (const child of node.data) {
      const found = walk(child, !horizontal);
      if (found) return found;
    }
    return null;
  };
  return walk(grid.root as GridNode, String(grid.orientation) === "HORIZONTAL");
}

// Siblings that can actually be resized: the group to call `setSize` on and
// its current size along the axis.
function balanceParticipants(
  api: DockviewApi,
  groupId: string,
): { axis: "width" | "height"; items: Array<{ group: IDockviewGroupPanel; size: number }> } | null {
  if (api.hasMaximizedGroup()) return null;
  const parent = findParentBranch(api.toJSON().grid, groupId);
  if (!parent) return null;
  const items: Array<{ group: IDockviewGroupPanel; size: number }> = [];
  for (const sibling of parent.siblings) {
    const resizeId =
      sibling.type === "leaf"
        ? sibling.data.id
        : (
            sibling.data.find((c) => c.type === "leaf" && isShown(c))?.data as
              { id: string } | undefined
          )?.id;
    const group = resizeId ? api.getGroup(resizeId) : undefined;
    // A sibling we can't resize would be squeezed to the group minimum by the
    // others absorbing its space, so give up on the whole balance instead.
    if (!group) return null;
    // Read the group being resized: a direct leaf child's extent on the
    // parent's axis equals its branch's, where a deeper leaf's is a fraction.
    items.push({ group, size: group.api[parent.axis] });
  }
  return items.length > 1 ? { axis: parent.axis, items } : null;
}

// Returns whether sizes were applied (false = a no-op).
export function balanceSiblingsOf(api: DockviewApi, groupId: string): boolean {
  const plan = balanceParticipants(api, groupId);
  if (!plan) return false;
  const total = plan.items.reduce((sum, item) => sum + item.size, 0);
  if (total <= 0) return false;
  const each = Math.round(total / plan.items.length);
  for (const { group } of plan.items.slice(0, -1)) {
    group.api.setSize({ [plan.axis]: each });
  }
  return true;
}

// The "Reset pane sizes" item's enablement check — shares
// `balanceParticipants` with the action so the two can't disagree.
export function canBalanceSiblingsOf(api: DockviewApi, groupId: string): boolean {
  return balanceParticipants(api, groupId) !== null;
}

// The other tiled (grid) groups a panel could be moved into, numbered by their
// position among ALL tiled groups (1-based) so a menu can label them
// "Pane 1", "Pane 2". Floating/popout groups are never move targets, and the
// panel's own group is excluded.
export function otherTiledGroups(
  api: DockviewApi,
  ownGroup: DockviewGroupPanel,
): Array<{ group: DockviewGroupPanel; number: number }> {
  const tiled = api.groups.filter((g) => g.api.location.type === "grid");
  return tiled
    .map((group, i) => ({ group, number: i + 1 }))
    .filter((entry) => entry.group !== ownGroup);
}
