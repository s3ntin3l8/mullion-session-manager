import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { ComponentType, FunctionComponent } from "react";
import type { DockviewPanelApi, IDockviewPanelProps } from "dockview-react";
import { TerminalPane } from "../TerminalPane.js";
import type { TerminalPaneParams } from "../TerminalPane.js";
import { GitHubPanelRedirect } from "../GitHubPanelRedirect.js";
import { GitPanelRedirect } from "../GitPanelRedirect.js";
import { ProjectPanelRedirect } from "../ProjectPanelRedirect.js";
import type { BrowserHostComponent, BrowserHostParams } from "../BrowserPaneHost.js";
import type { FileEditorPanelParams } from "../FileEditorPanel.js";
import type { ExternalFilePanelParams } from "../ExternalFilePanel.js";
import type { DevicePaneParams } from "../DevicePane.js";
import { HtmlItemPane } from "../HtmlItemPane.js";
import type { HtmlItemPaneParams } from "../HtmlItemPane.js";
import { SessionTimeline } from "../SessionTimeline.js";
import type { SessionTimelineParams } from "../SessionTimeline.js";
import { TasksPanelRedirect } from "../TasksPanelRedirect.js";
import { TaskDetailPanelRedirect } from "../TaskDetailPanelRedirect.js";
import { TaskDetailView } from "../right-sidebar/TaskDetailView.js";
import { ErrorBoundary } from "../ErrorBoundary.js";
import { PaneTab } from "../PaneTab.js";
import { GuardedTab } from "./GuardedTab.js";
import { Spinner } from "../ui/Spinner.js";
import { useDashboardStore } from "../store/index.js";
import type { Session } from "../api/index.js";
import { paneTabTitle } from "../paneTitle.js";
import { selectSessionTitleContexts } from "../lib/sessionDisplay.js";
import { openTerminalPath } from "../lib/openTerminalPath.js";
import { useLayoutContext } from "../lib/layoutTier.js";
import { useRetriableLazy } from "../lib/retriableLazy.js";

// B2 — code-split the substantial, not-always-needed-on-first-paint dockview
// panels (the two browser/preview panes and the Kanban board) out of the
// initial bundle via React.lazy. dockview and xterm+webgl stay eager — a
// terminal pane is what the app shows first, so splitting those would only
// move the cost, not remove it. Each import() resolves `{ default }` because
// these modules use named exports, not a default export. (Settings.tsx is
// also lazy-loaded but stays in App.tsx — it's a modal, not a dockview
// panel, so it doesn't belong in this panel-registration module.)
//
// These are loader FUNCTIONS, not `lazy()` calls — the actual `lazy()`
// payload is built per-mount by useRetriableLazy below, keyed on each
// wrapper's own resetKey. A module-level `lazy()` singleton here would
// latch a rejected dynamic import forever (see useRetriableLazy's own
// comment for the full trace), leaving "Reload pane" unable to ever retry.
const loadUnifiedBoard = () =>
  import("../UnifiedBoard.js").then((m) => ({ default: m.UnifiedBoard }));
const loadBrowserPaneHost = () =>
  import("../BrowserPaneHost.js").then((m) => ({ default: m.BrowserPaneHost }));
const loadFileEditorPanel = () =>
  import("../FileEditorPanel.js").then((m) => ({ default: m.FileEditorPanel }));
const loadExternalFilePanel = () =>
  import("../ExternalFilePanel.js").then((m) => ({ default: m.ExternalFilePanel }));
const loadDevicePane = () => import("../DevicePane.js").then((m) => ({ default: m.DevicePane }));

// Shared Suspense fallback for the lazy dockview panels above (the Browser
// panel/pane and the Kanban board overlay, all absolutely-positioned within
// their container) — reuses the existing terminal-connecting spinner
// vocabulary (`ui/Spinner.tsx`'s SpinnerIcon + .terminal-status-spinner's
// cmuxSpin keyframe, styles.css) instead of inventing a second loading
// affordance.
function LazyPanelFallback() {
  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Spinner variant="connecting" />
    </div>
  );
}

// Every dockview panel wrapper below (plus the Kanban board overlay, which
// isn't a dockview panel but follows the identical crash-isolation pattern)
// owns one of these, bumped by its ErrorBoundary's "Reload pane" — a class
// component's own error state has no way to retry the exact subtree that
// threw, so the fix is remounting a fresh child under a new `key` instead.
// Centralized here so the 12 wrappers that need it don't each hand-roll
// `useState(0)` + an inline bump callback.
function useResetKey(): [number, () => void] {
  const [resetKey, setResetKey] = useState(0);
  return [resetKey, () => setResetKey((k) => k + 1)];
}

interface MakePanelWrapperOptions<
  // Mirrors dockview-core's own `IDockviewPanelProps<T extends { [index:
  // string]: any }>` constraint verbatim — the `any` isn't ours, it's
  // upstream's, and a narrower bound here would just fail to satisfy theirs.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Params extends { [index: string]: any },
  ExtraProps extends object,
> {
  // Wraps the rendered panel in Suspense with the shared LazyPanelFallback —
  // for panels built on a lazy()-loaded component.
  suspense?: boolean;
  // Derives any props the wrapped component needs beyond `params` (e.g.
  // dockview's `api`) straight from the incoming dockview panel props. Kept
  // as a plain function (no hooks) so it can be evaluated inline in the
  // generated wrapper without touching hook-call ordering.
  extraProps?: (props: IDockviewPanelProps<Params>) => ExtraProps;
}

// The one dedup this PR is actually for: wraps a panel component that only
// needs `params` (plus, optionally, a couple of props derivable without
// hooks) in the same ErrorBoundary+resetKey+optional-Suspense shell that
// used to be hand-rolled per panel. Panels whose wrapper needs its own
// hooks (a store selector, a memoized callback, an effect) stay written out
// below instead — forcing those into a shared callback shape would mean
// calling hooks from inside a plain (non-component, non-"use*") function,
// which trips `react-hooks/rules-of-hooks`.
// Exported (only) so registry.test.tsx can exercise its remount-key
// semantics directly against a throwaway dummy component, rather than
// indirectly through one of the real panels above — same
// react-refresh/only-export-components trade-off as the `components`/
// `tabComponents` maps below, for the same reason.
// eslint-disable-next-line react-refresh/only-export-components
export function makePanelWrapper<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Params extends { [index: string]: any },
  ExtraProps extends object = Record<string, never>,
>(
  Component: ComponentType<{ params: Params } & ExtraProps>,
  options: MakePanelWrapperOptions<Params, ExtraProps> = {},
): FunctionComponent<IDockviewPanelProps<Params>> {
  return function PanelWrapper(props: IDockviewPanelProps<Params>) {
    const [resetKey, resetPanel] = useResetKey();
    const extra = options.extraProps ? options.extraProps(props) : ({} as ExtraProps);
    const content = <Component key={resetKey} params={props.params} {...extra} />;
    return (
      <ErrorBoundary onReset={resetPanel}>
        {options.suspense ? (
          // LazyPanelFallback is `position: absolute; inset: 0` (see its own
          // comment) — that only resolves correctly against a positioned
          // ancestor. Neither dockview's own panel host (.dv-react-part) nor
          // ErrorBoundary (which renders children directly, no wrapping div)
          // establishes one, so without this host the fallback fell back to
          // dockview's .dv-view instead: ~35px too tall, covering that
          // group's tab strip (and swallowing clicks on it) for as long as
          // the lazy chunk takes to load.
          <div style={{ position: "relative", width: "100%", height: "100%" }}>
            <Suspense fallback={<LazyPanelFallback />}>{content}</Suspense>
          </div>
        ) : (
          content
        )}
      </ErrorBoundary>
    );
  };
}

// Workspace-autosave rate-limit-storm fix — an agent CLI's terminal title
// carries a live elapsed-second counter while it's working (Claude Code's
// `✳ Thinking… (23s · ...)`, Codex/opencode equivalents), so raw OSC title
// events arrive roughly once a second. dockview-core wires a panel's TITLE
// change into the same emitter that backs onDidLayoutChange, so an
// unthrottled setTitle call here was the actual source of the per-second
// `PATCH /api/workspaces/:id` storm (see panelUtils.ts's
// stripSessionPanelTitles for the persistence-side half of this fix, and
// that function's own comment for the full trace). A title repainting
// faster than the eye can read isn't worth a tab repaint either, so this is
// a UX throttle as much as a network one — issue #69's live-title behavior
// stays intact, it just doesn't repaint on every single OSC frame.
const OSC_TITLE_THROTTLE_MS = 1000;

type DashboardState = ReturnType<typeof useDashboardStore.getState>;

// A terminal tab's title from the store (#3292). `osc` is the latest live OSC
// title, if any; `seeded` the agent title the tab was seeded with (undefined:
// the session was not listed yet, so the live value stands in).
function tabTitleFor(
  state: DashboardState,
  sessionId: number,
  osc: string | null,
  seeded: string | null | undefined,
): string | null {
  const session = state.sessions.find((s) => s.id === sessionId);
  if (!session) return null;
  const projectName = state.projects.find((p) => p.id === session.projectId)?.name;
  const lastTitle = osc ?? (seeded === undefined ? session.lastTitle : seeded);
  return paneTabTitle(
    { ...session, lastTitle },
    projectName,
    selectSessionTitleContexts(state).get(sessionId),
  );
}

// Wrapped per-panel (not once around the whole dockview area) so a crash in
// one session's terminal can't take out sibling panes too.
function TerminalPanelWrapper(props: IDockviewPanelProps<TerminalPaneParams>) {
  const [resetKey, resetPanel] = useResetKey();
  const sessionId = props.params.sessionId;
  const highlightedPanelId = useDashboardStore((s) => s.highlightedPanelId);
  const panelId = `session-${sessionId}`;
  // Real-time tab title tracking (issue #69): TerminalPane stays dockview-
  // agnostic (see its own header comment) and just reports the raw OSC
  // title string up; this wrapper is where props.api.setTitle actually lives.
  // Reads sessions/projects fresh via getState() at call time (rather than
  // useDashboardStore selectors + a dep-array effect) so the always-current
  // nameLocked flag gates every OSC event without re-subscribing TerminalPane
  // on every store change.
  // The latest live OSC title; it feeds only the agent-title step of the
  // session's title order (#3292), so a locked name or a task title is never
  // overwritten by it.
  const oscTitleRef = useRef<string | null>(null);
  // Until the first live OSC title, the agent title stays at the value the
  // tab was seeded with: the ~4s session poll refreshes `lastTitle` with the
  // agent's elapsed-second counter, and following it would repaint (and
  // autosave) the tab on every poll — the storm the throttle below prevents.
  // Seeded once, lazily, from the store (undefined: the session was not
  // listed yet, so the live value stands in), so the selector below stays pure.
  const seededLastTitleRef = useRef<string | null | undefined>(
    useDashboardStore.getState().sessions.find((s) => s.id === sessionId)?.lastTitle,
  );
  const resolveTabTitle = useCallback(
    (state: DashboardState): string | null =>
      tabTitleFor(state, sessionId, oscTitleRef.current, seededLastTitleRef.current),
    [sessionId],
  );
  // The title the tab shows. The tab was seeded with the store's title at
  // addPanel time, so the first value is the baseline, not a change.
  const lastStoreTitleRef = useRef<string | null>(
    tabTitleFor(useDashboardStore.getState(), sessionId, null, undefined),
  );
  const applyTitle = useCallback(
    (oscTitle: string) => {
      oscTitleRef.current = oscTitle;
      const title = resolveTabTitle(useDashboardStore.getState());
      // A title the tab already shows (a locked name, a task title) is not
      // re-applied: no repaint, no layout-change event.
      if (title === null || title === lastStoreTitleRef.current) return;
      lastStoreTitleRef.current = title;
      props.api.setTitle(title);
      lastAppliedAtRef.current = Date.now();
    },
    [props.api, resolveTabTitle],
  );
  // Re-title when the session's task link or number changes (e.g. the first
  // `claude` ends and `claude 2` becomes the only one). The selector yields a
  // string, so a store change that leaves the title alone does not re-render.
  const storeTitle = useDashboardStore(resolveTabTitle);
  useEffect(() => {
    if (storeTitle === lastStoreTitleRef.current) return;
    lastStoreTitleRef.current = storeTitle;
    if (storeTitle !== null) props.api.setTitle(storeTitle);
  }, [storeTitle, props.api]);
  // Trailing-edge throttle: the first title in any OSC_TITLE_THROTTLE_MS
  // window applies immediately (lastAppliedAtRef starts at 0, so the very
  // first call in this panel's lifetime is always instant — no delay before
  // a freshly-opened terminal shows a real title). Every title that arrives
  // inside that window overwrites `pendingTitleRef` rather than scheduling
  // its own timer, so a burst of OSC events collapses to exactly one
  // trailing apply carrying the LATEST title, not the first-in-window one.
  const lastAppliedAtRef = useRef(0);
  const pendingTitleRef = useRef<string | null>(null);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onTitleChange = useCallback(
    (oscTitle: string) => {
      const elapsed = Date.now() - lastAppliedAtRef.current;
      if (elapsed >= OSC_TITLE_THROTTLE_MS) {
        if (throttleTimerRef.current) {
          clearTimeout(throttleTimerRef.current);
          throttleTimerRef.current = null;
        }
        applyTitle(oscTitle);
        return;
      }
      pendingTitleRef.current = oscTitle;
      if (throttleTimerRef.current) return; // already scheduled for this window
      throttleTimerRef.current = setTimeout(() => {
        throttleTimerRef.current = null;
        const latest = pendingTitleRef.current;
        pendingTitleRef.current = null;
        if (latest !== null) applyTitle(latest);
      }, OSC_TITLE_THROTTLE_MS - elapsed);
    },
    [applyTitle],
  );
  useEffect(() => {
    return () => {
      if (throttleTimerRef.current) clearTimeout(throttleTimerRef.current);
    };
  }, []);
  // U7 — same api.onDidActiveChange subscription PaneTab.tsx already uses
  // for its own badge logic (see that component's own comment on why the
  // useState initializer, not the effect, is what makes an already-active
  // tab at mount — e.g. the default tab on first load — read correctly).
  // TerminalPane itself stays dockview-agnostic (see its own header
  // comment), so this wrapper is where the dockview panel API lives and
  // where the resulting plain boolean gets threaded down.
  const layout = useLayoutContext();
  // Ctrl/Cmd-click on a path in the terminal -> the project's file editor
  // (lib/openTerminalPath.ts, shared with the fold's right half).
  const { containerApi } = props;
  const onOpenFile = useCallback(
    (rawPath: string, line?: number) => {
      openTerminalPath(containerApi, sessionId, layout, rawPath, line);
    },
    [sessionId, containerApi, layout],
  );
  const [isActive, setIsActive] = useState(props.api.isActive);
  useEffect(() => {
    const disposable = props.api.onDidActiveChange((e) => setIsActive(e.isActive));
    return () => disposable.dispose();
  }, [sessionId, props.api]);
  // #3010 — while this session shows on the right half (800-1099px), the
  // right half renders its terminal; the grid's copy stands aside. Two live
  // copies of one session would both resize its pty (the server keeps the
  // last size sent) and both register for the key bar's input.
  // Not in Tasks mode: the board takes the left half and the task sidebar the
  // right, so the right half renders no session and the grid's copy is the
  // one. A view covering the right half is different: the session stays the
  // right half's and is on screen nowhere until the view closes. Its grid
  // group is hidden behind the maximized left pane, so a copy mounted there
  // would only measure a box nobody sees, and could size the pty to it.
  const onRightHalf = useDashboardStore(
    (s) =>
      s.foldHalvesActive &&
      s.viewMode !== "kanban" &&
      s.activeWorkspaceId !== null &&
      s.foldHalves[s.activeWorkspaceId]?.shownRight === panelId,
  );
  if (onRightHalf) {
    return <div className="fold-elsewhere">Shown on the right half</div>;
  }
  return (
    <div
      className={highlightedPanelId === panelId ? "panel-body-highlight" : ""}
      // position: relative anchors .panel-body-highlight::after's absolute
      // overlay (see styles.css) — the highlight itself is drawn as a sibling
      // overlay on top of this div's content, not an inset shadow on this div
      // directly, since TerminalPane's own inner container (issue #132's
      // opaque background) would otherwise paint straight over an inset
      // shadow here.
      style={{ width: "100%", height: "100%", position: "relative" }}
    >
      <ErrorBoundary onReset={resetPanel}>
        <TerminalPane
          key={resetKey}
          params={props.params}
          onTitleChange={onTitleChange}
          active={isActive}
          onOpenFile={onOpenFile}
        />
      </ErrorBoundary>
    </div>
  );
}

// The grid GitHub panel is retired (the right sidebar's GitHub view is the one
// home); same contract as GitPanelRedirectWrapper below. Never delete this key.
function GitHubPanelRedirectWrapper(props: IDockviewPanelProps<{ projectId?: number }>) {
  const [resetKey, resetPanel] = useResetKey();
  const openRightSidebarView = useDashboardStore((s) => s.openRightSidebarView);
  const projectId = props.params?.projectId;
  const { api, containerApi } = props;
  const onOpen = useCallback(() => {
    openRightSidebarView("github", projectId);
    containerApi.getPanel(api.id)?.api.close();
  }, [openRightSidebarView, projectId, api, containerApi]);
  return (
    <ErrorBoundary onReset={resetPanel}>
      <GitHubPanelRedirect key={resetKey} onOpen={onOpen} />
    </ErrorBoundary>
  );
}

// The dock Git panel is retired (Source Control is a right-sidebar view now);
// this keeps the `git` kind registered so a saved workspace layout that still
// names one doesn't throw on restore (an unregistered kind makes fromJSON wipe
// the whole layout). On restore, panelUtils.ts's closeLegacyPanels sweeps the
// panel (opening Source Control) before it can mount; if one is ever seen
// anyway, GitPanelRedirect's button opens Source Control and closes it.
// Never delete this key.
function GitPanelRedirectWrapper(props: IDockviewPanelProps<{ projectId?: number }>) {
  const [resetKey, resetPanel] = useResetKey();
  const openRightSidebarView = useDashboardStore((s) => s.openRightSidebarView);
  const projectId = props.params?.projectId;
  const { api, containerApi } = props;
  const onOpen = useCallback(() => {
    openRightSidebarView("git", projectId);
    // Closed through the container so a panel the restore sweep already
    // removed is a no-op rather than a throw.
    containerApi.getPanel(api.id)?.api.close();
  }, [openRightSidebarView, projectId, api, containerApi]);
  return (
    <ErrorBoundary onReset={resetPanel}>
      <GitPanelRedirect key={resetKey} onOpen={onOpen} />
    </ErrorBoundary>
  );
}

// The Project panel (`project-hub`) and the five single-purpose panels it
// replaced are retired (#3406): the editors are the Project settings dialog
// and Skills a drill-in of the sidebar's Project view. Every kind stays
// registered so a saved workspace layout that still names one doesn't throw on
// restore (an unregistered kind makes fromJSON wipe the whole layout);
// panelUtils.ts's closeLegacyPanels sweeps them before they can mount, and the
// stub's button opens the dialog if one is ever seen. Never delete these keys.
function ProjectPanelRedirectWrapper(props: IDockviewPanelProps<{ projectId?: number }>) {
  const [resetKey, resetPanel] = useResetKey();
  const openProjectSettings = useDashboardStore((s) => s.openProjectSettings);
  const projectId = props.params?.projectId;
  const { api, containerApi } = props;
  const onOpen = useCallback(() => {
    if (projectId != null) openProjectSettings(projectId, "agent-rules");
    // Closed through the container so a panel the restore sweep already
    // removed is a no-op rather than a throw.
    containerApi.getPanel(api.id)?.api.close();
  }, [openProjectSettings, projectId, api, containerApi]);
  return (
    <ErrorBoundary onReset={resetPanel}>
      <ProjectPanelRedirect key={resetKey} onOpen={onOpen} />
    </ErrorBoundary>
  );
}

// Lazy because it pulls in CodeMirror (the only place in the app that does);
// hand-written for the same reason as the Browser wrapper below — it needs
// useRetriableLazy so "Reload pane" can retry a failed chunk load.
function FileEditorPanelWrapper(props: IDockviewPanelProps<FileEditorPanelParams>) {
  const [resetKey, resetPanel] = useResetKey();
  const LazyFileEditorPanel = useRetriableLazy(loadFileEditorPanel, resetKey);
  return (
    <ErrorBoundary onReset={resetPanel}>
      <div style={{ position: "relative", width: "100%", height: "100%" }}>
        <Suspense fallback={<LazyPanelFallback />}>
          {/* Same intentional per-resetKey component identity as
              the Browser wrapper below. */}
          {/* eslint-disable-next-line react-hooks/static-components */}
          <LazyFileEditorPanel key={resetKey} params={props.params} panelId={props.api.id} />
        </Suspense>
      </div>
    </ErrorBoundary>
  );
}

// Read-only viewer for files outside the project; lazy for the same CodeMirror
// reason as FileEditorPanelWrapper.
function ExternalFilePanelWrapper(props: IDockviewPanelProps<ExternalFilePanelParams>) {
  const [resetKey, resetPanel] = useResetKey();
  const LazyExternalFilePanel = useRetriableLazy(loadExternalFilePanel, resetKey);
  return (
    <ErrorBoundary onReset={resetPanel}>
      <div style={{ position: "relative", width: "100%", height: "100%" }}>
        <Suspense fallback={<LazyPanelFallback />}>
          {/* eslint-disable-next-line react-hooks/static-components */}
          <LazyExternalFilePanel key={resetKey} params={props.params} />
        </Suspense>
      </div>
    </ErrorBoundary>
  );
}

// The Browser pane (#3371). Both browser components a saved layout can hold
// load the same pane: `browser` (a preview) starts in Preview and
// `browserPane` (`browserPane-<sessionId>`) in Agent's browser; the pane's
// switch changes the mode inside the panel without renaming it. Same
// reasoning as GitHubPanelWrapper above — a crashing iframe or canvas
// stream shouldn't blank the whole dashboard. Hand-written (rather than
// makePanelWrapper) because it needs its own hook call — useRetriableLazy —
// to rebuild the lazy() payload on every "Reload pane" (see that hook's own
// comment). The pane sets its own title, so no page title is reported up.
function makeBrowserWrapper(component: BrowserHostComponent) {
  return function BrowserWrapper(props: IDockviewPanelProps<BrowserHostParams>) {
    const [resetKey, resetPanel] = useResetKey();
    const LazyBrowserPaneHost = useRetriableLazy(loadBrowserPaneHost, resetKey);
    return (
      <ErrorBoundary onReset={resetPanel}>
        {/* Same host-div fix as makePanelWrapper's own suspense branch above —
            see its comment. */}
        <div style={{ position: "relative", width: "100%", height: "100%" }}>
          <Suspense fallback={<LazyPanelFallback />}>
            {/* useRetriableLazy deliberately returns a NEW component identity
                per resetKey — that's the whole retry mechanism (see its own
                comment). The static-components rule does not look inside a
                component a factory returns, so no disable is needed here. */}
            <LazyBrowserPaneHost
              key={resetKey}
              params={props.params}
              api={props.api}
              component={component}
            />
          </Suspense>
        </div>
      </ErrorBoundary>
    );
  };
}
const HtmlItemPaneWrapper = makePanelWrapper<HtmlItemPaneParams>(HtmlItemPane);
const BrowserPanelWrapper = makeBrowserWrapper("browser");
const BrowserPaneWrapper = makeBrowserWrapper("browserPane");

// Same shape as the Browser wrapper just above (a stream-parsing/canvas
// crash shouldn't blank the whole dashboard either), with no title reported
// up — a device has no equivalent of a page title.
function DevicePaneWrapper(props: IDockviewPanelProps<DevicePaneParams>) {
  const [resetKey, resetPanel] = useResetKey();
  const LazyDevicePane = useRetriableLazy(loadDevicePane, resetKey);
  return (
    <ErrorBoundary onReset={resetPanel}>
      <div style={{ position: "relative", width: "100%", height: "100%" }}>
        <Suspense fallback={<LazyPanelFallback />}>
          {/* eslint-disable-next-line react-hooks/static-components */}
          <LazyDevicePane key={resetKey} params={props.params} />
        </Suspense>
      </div>
    </ErrorBoundary>
  );
}

// B2 — the Kanban board overlay (not a dockview panel, see its render site's
// own "overlay, not a conditionally-mounted replacement" comment for why
// dockview stays untouched underneath). Same ErrorBoundary+resetKey pattern
// as the panel wrappers above, kept as its own component (rather than inline
// JSX in App's render) purely so it can own that local resetKey — App's
// render body has no natural per-mount slot for it.
export function KanbanBoardOverlay(props: {
  onOpenSession: (session: Session) => void;
  onSessionEnded: (session: Session) => void;
  // Phone tier: the board's one-column-at-a-time layout (see UnifiedBoard).
  phone?: boolean;
  // A sidebar view, the Inbox or Settings is over the board (#4386).
  covered?: boolean;
  onOpenHostSettings?: () => void;
  // The left rail is showing the board's statuses (see UnifiedBoard).
  railStatusList?: boolean;
}) {
  const [resetKey, resetPanel] = useResetKey();
  const LazyUnifiedBoard = useRetriableLazy(loadUnifiedBoard, resetKey);
  return (
    // A named region, so the board's content is inside a landmark (axe
    // `region`); a <section> with an accessible name is the implicit region role.
    <section
      aria-label="Tasks"
      className="kanban-board-overlay"
      style={{ position: "absolute", inset: 0 }}
    >
      <ErrorBoundary onReset={resetPanel}>
        <Suspense fallback={<LazyPanelFallback />}>
          {/* Same intentional new-identity-per-resetKey reasoning as
              the Browser wrapper above. */}
          {/* eslint-disable-next-line react-hooks/static-components */}
          <LazyUnifiedBoard
            key={resetKey}
            onOpenSession={props.onOpenSession}
            onSessionEnded={props.onSessionEnded}
            phone={props.phone}
            covered={props.covered}
            onOpenHostSettings={props.onOpenHostSettings}
            railStatusList={props.railStatusList}
          />
        </Suspense>
      </ErrorBoundary>
    </section>
  );
}

// Same reasoning as GitHubPanelWrapper above — SessionTimeline reads
// straight off the store, no fetch of its own, but a bad event payload
// shouldn't blank the whole dashboard either.
//
// Issue #1455 — the first production use of `extraProps`: threads dockview's
// `api` down as `panelApi` (NOT `api` — SessionTimeline.tsx already has its
// own `import { api } from "./api/index.js"`, which a prop named `api` would
// shadow) so SessionTimeline can observe onDidActiveChange and mark its own
// sessions read while the panel is active, the same way PaneTab.tsx's
// terminal tab already does. The task detail (sidebar and pop-out) renders
// SessionTimeline directly with no `api` at all, so `panelApi` stays optional end-to-end.
const SessionTimelineWrapper = makePanelWrapper<
  SessionTimelineParams,
  { panelApi: DockviewPanelApi }
>(SessionTimeline, { extraProps: (props) => ({ panelApi: props.api }) });

// The task board (formerly TasksPanel.tsx, this "tasks" panel's own
// component) is now the unified Kanban view (UnifiedBoard.tsx) — this
// wrapper renders TasksPanelRedirect.tsx's explanatory stub instead, kept
// registered so an already-saved workspace layout referencing "tasks"
// doesn't throw on restore (see TasksPanelRedirect.tsx's own header comment,
// and the restore effect's closeLegacyPanels call in App.tsx, which
// self-heals a restored "tasks" panel away).
function TasksPanelRedirectWrapper(props: IDockviewPanelProps<Record<string, never>>) {
  const [resetKey, resetPanel] = useResetKey();
  const setViewMode = useDashboardStore((s) => s.setViewMode);
  return (
    <ErrorBoundary onReset={resetPanel}>
      <TasksPanelRedirect
        key={resetKey}
        onOpenBoard={() => {
          setViewMode("kanban");
          props.api.close();
        }}
      />
    </ErrorBoundary>
  );
}

// `task-detail` is only a saved-layout key now (#2963). Restore closes it
// before it is painted and opens the task in the sidebar; if one mounts
// anyway, this stub does the same. The key stays registered so fromJSON
// does not drop the whole layout.
function TaskDetailRedirectWrapper(props: IDockviewPanelProps<{ taskId?: number }>) {
  const [resetKey, resetPanel] = useResetKey();
  const openRightSidebarTask = useDashboardStore((s) => s.openRightSidebarTask);
  const taskId = props.params?.taskId;
  const { api, containerApi } = props;
  const onOpen = useCallback(() => {
    if (typeof taskId === "number") openRightSidebarTask(taskId);
    containerApi.getPanel(api.id)?.api.close();
  }, [openRightSidebarTask, taskId, api, containerApi]);
  return (
    <ErrorBoundary onReset={resetPanel}>
      <TaskDetailPanelRedirect key={resetKey} onOpen={onOpen} />
    </ErrorBoundary>
  );
}

// The desktop pop-out (#3011). Its own key so a workspace switch does not
// sweep it with the legacy `task-detail` panels. It renders the sidebar's
// task detail, not the retired TaskDetail panel.
function TaskPopoutWrapper(props: IDockviewPanelProps<{ taskId?: number }>) {
  const [resetKey, resetPanel] = useResetKey();
  const taskId = props.params?.taskId;
  const { api, containerApi } = props;
  const onBack = useCallback(() => {
    containerApi.getPanel(api.id)?.api.close();
  }, [api, containerApi]);
  return (
    <ErrorBoundary onReset={resetPanel}>
      {typeof taskId === "number" ? (
        <TaskDetailView key={resetKey} taskId={taskId} onBack={onBack} docked />
      ) : (
        <TaskDetailPanelRedirect key={resetKey} onOpen={onBack} />
      )}
    </ErrorBoundary>
  );
}

// Dockview looks up a panel's renderer by the `component` key on the panel
// it's given (App.tsx's openSessionPanel/openTimelinePanel/etc. calls, plus
// whatever a persisted `workspaces.layout` blob names). These keys are
// persisted — do not rename any of them, that would silently break every
// already-saved layout.
//
// react-refresh/only-export-components flags these two object exports
// (below) because they sit in a file that also exports components — usually
// the fix is splitting data from components into separate files (see
// kanban.ts's own header comment for that general pattern). Deliberately
// not done here: this map's whole reason to exist is to stay in lockstep
// with the wrapper components above it, and splitting it out is exactly the
// "lift the wrapper registrations" this file is for undone. Fast Refresh
// degrading to a full reload on a panel-registration edit (rare, and this
// file's own edits are rare) is an acceptable trade for keeping the map and
// its wrappers colocated.
// eslint-disable-next-line react-refresh/only-export-components
export const components = {
  terminal: TerminalPanelWrapper,
  github: GitHubPanelRedirectWrapper,
  git: GitPanelRedirectWrapper,
  "agent-rules": ProjectPanelRedirectWrapper,
  "file-editor": FileEditorPanelWrapper,
  "external-file": ExternalFilePanelWrapper,
  "project-hub": ProjectPanelRedirectWrapper,
  "project-briefing": ProjectPanelRedirectWrapper,
  "project-setup": ProjectPanelRedirectWrapper,
  "dock-config": ProjectPanelRedirectWrapper,
  skills: ProjectPanelRedirectWrapper,
  browser: BrowserPanelWrapper,
  browserPane: BrowserPaneWrapper,
  device: DevicePaneWrapper,
  "html-item": HtmlItemPaneWrapper,
  timeline: SessionTimelineWrapper,
  tasks: TasksPanelRedirectWrapper,
  "task-detail": TaskDetailRedirectWrapper,
  // Not a rename of task-detail: new panels only. A saved task-detail id
  // must keep resolving (#2963).
  "task-popout": TaskPopoutWrapper,
};

// The custom tab component (PaneTab) carries the redesign's most important
// distinction — close-pane (detach) vs. kill-session (guarded, ends the
// program) — so it only applies to "terminal" panels; "github"/"browser"/
// "browserPane" have no session to kill (browserPane's underlying Chromium
// is owned by BrowserManager, not this panel — closing the pane doesn't
// kill it, same "detach only" model as terminal), so they fall back to
// defaultTabComponent (title + close), same as this repo's other
// non-terminal panel types.
// eslint-disable-next-line react-refresh/only-export-components
export const tabComponents = { terminal: PaneTab };

// Every panel without a tab component of its own, saved layouts included. It
// looks like dockview's default tab but its close routes ask before unsaved
// file edits are thrown away.
// eslint-disable-next-line react-refresh/only-export-components
export const defaultTabComponent = GuardedTab;
