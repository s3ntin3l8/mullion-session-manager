import type { SettingsSectionLink } from "./settings/settingsSections.js";
import { toggleActiveWorkspacePin } from "./hooks/useWorkspacePinnedProjects.js";
import type { LayoutTier } from "./lib/layoutTierTypes.js";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { api, normalizeAgentId } from "./api/index.js";
import type { Launcher, Session } from "./api/index.js";
import { useDashboardStore } from "./store/index.js";
import { selectSessionTitleContexts, sessionDisplayTitle } from "./lib/sessionDisplay.js";
import { useShallow } from "zustand/react/shallow";
import {
  ChevronDownIcon,
  CloseIcon,
  FolderIcon,
  GridIcon,
  SearchIcon,
  TerminalPromptIcon,
} from "./ui/icons.js";
import { resolveLauncherLogo } from "./cliLogos.js";
import { buildSkipPermissionsAgentIds } from "./launchers/launcherList.js";
import {
  resolveInitialLaunchProjectId,
  useProjectLaunchers,
} from "./launchers/useSessionLaunch.js";
import { useCommandSearch } from "./hooks/useCommandSearch.js";
import type { PaletteEntry } from "./hooks/useCommandSearch.js";
import {
  PALETTE_CREATE_IDS,
  PALETTE_GO_TO_IDS,
  buildPaletteCommands,
  searchPaletteCommands,
} from "./paletteCommands.js";
import type { PaletteCommand } from "./paletteCommands.js";
import { describeError } from "./lib/describeError.js";
import { projectHostCount } from "./lib/hostBadge.js";
import { openSessionOn } from "./git/sessionLaunch.js";
import { PaletteRow } from "./command-palette/PaletteRow.js";
import { TextInput } from "./ui/primitives.js";
import { useFocusTrap, isVisible } from "./hooks/useFocusTrap.js";
import { useBlurWhenLeaving, useDismissExit, useParentPresence } from "./hooks/usePresence.js";
import { useCoarsePointer } from "./lib/layoutTier.js";
import { useServerInfo } from "./settings/useServerInfo.js";
import { dockUnavailableReason } from "./lib/dockAvailability.js";
import { agentBrowserIsRailView, useCurrentLayoutBand } from "./right-sidebar/viewBands.js";
import {
  ACTIVE_TERMINAL_FOCUS_SELECTOR,
  WORKSPACE_FOCUS_FALLBACK_SELECTOR,
} from "./paletteFocusTargets.js";

// The command palette (⌘K): commands, and a search over sessions, workspaces
// and the target project's agents, shells and scripts (GET
// /api/projects/:id/actions, the fully merged list). It starts no session
// itself (#3054). A blank query lists commands only, led by "New session…",
// which opens the New session launcher (launchers/SessionLauncher.tsx) on
// the target project (#3069). A typed agent, shell or script name opens the
// launcher with that entry preselected, Launch focused. `scope: "project"`
// (a read-only "Runs in" strip) was the split path's; App no longer opens it.
const SOURCE_LABEL: Record<Launcher["kind"], string | null> = {
  shell: null,
  agent: null,
  "npm-script": "package.json",
  task: "tasks.json",
  custom: ".crs/actions.json",
};

// A workspace-switch focus move is scheduled for the tick after close so a
// pane the layout restore focuses can win, and so the active workspace row
// has committed. Passive effect cleanups run before that macrotask, so the
// closing instance cannot keep the timer itself — clearing it there would
// swallow the move. It re-arms this module-level timer on unmount; the next
// palette mount cancels it, which is the reopen that must not have focus
// stolen out from under its own initial focus.
let deferredWorkspaceFocusTimer: ReturnType<typeof setTimeout> | null = null;

function cancelDeferredWorkspaceFocus() {
  if (deferredWorkspaceFocusTimer !== null) {
    clearTimeout(deferredWorkspaceFocusTimer);
    deferredWorkspaceFocusTimer = null;
  }
}

interface CommandRowProps {
  command: PaletteCommand;
  selected?: boolean;
  // A search result reads "Project › Skills"; inside its own sub-list the
  // breadcrumb would be redundant.
  showBreadcrumb?: boolean;
  onClick: () => void;
  onMouseEnter?: () => void;
}

// /home/<user>/x -> ~/x, so a project's path subtitle is short enough to scan.
// Deliberately only the conventional Linux/macOS home roots — an arbitrary
// `/work/<u>/x` isn't known to be a home directory, so it's left untouched.
function shortenHome(path: string): string {
  return path.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, "~");
}

// One command row — shared by the empty-query list, the "Project ›"
// sub-list and search results, so they can't drift apart.
function CommandRow({ command, selected, showBreadcrumb, onClick, onMouseEnter }: CommandRowProps) {
  const Icon = command.icon;
  return (
    <PaletteRow
      type="button"
      selected={selected}
      onClick={onClick}
      onMouseEnter={onMouseEnter}
      icon={<Icon size={13} style={{ color: "var(--muted)" }} />}
      iconStyle={{ background: "color-mix(in srgb, var(--fg) 8%, transparent)" }}
      title={
        showBreadcrumb && command.breadcrumb
          ? `${command.breadcrumb} › ${command.title}`
          : command.title
      }
      // Always a span, even when the subtitle is empty — search results
      // and the blank-query list have always rendered one.
      subtitle={command.subtitle ?? ""}
      trailing={
        <>
          {command.availability && (
            // The command's effect cannot be seen on this device (issue #1881).
            // The label sits beside the title, where there is room for it; the
            // full reason is for assistive technology and the tooltip, because
            // the subtitle next to it is ellipsized and would cut a reason off
            // mid-word.
            <span className="cmd-row-availability unavailable" title={command.availability.reason}>
              <span className="cmd-row-availability-dot" />
              {command.availability.label}
              <span className="visually-hidden"> — {command.availability.reason}</span>
            </span>
          )}
          {command.drillIn && <span className="kbd">›</span>}
          {selected && !command.drillIn && <span className="kbd">↵</span>}
        </>
      }
    />
  );
}

interface CommandPaletteProps {
  layoutTier?: LayoutTier;
  scope: "global" | "project";
  projectId: number | null;
  onClose: () => void;
  // U2 (audit finding: "⌘K is a launcher, not a switcher") — selecting a
  // Sessions-group result below activates that session's existing pane.
  // App.tsx passes its own onOpenSession straight through (the same
  // open-or-focus-existing-panel handler Sidebar.tsx's session rows use).
  onOpenSession: (session: Session) => void;
  // Issue #27: the palette's own "Integrations" section, opening the
  // per-project GitHub panel or the Settings -> GitHub & reviews section
  // (App.tsx owns both dockviewApi and the Settings modal, neither of
  // which this component has direct access to).
  onOpenGitHub: (projectId: number) => void;
  // Issue #431: same section, opening the CLAUDE.md/AGENTS.md/GEMINI.md
  // editor for this project.
  onOpenAgentRules: (projectId: number) => void;
  // Same section, opening the project file editor (.env and other text files).
  onOpenFileEditor: (projectId: number) => void;
  // Same section, the read-only viewer for a file outside the project, by path.
  onOpenExternalFile: (projectId: number) => void;
  // Same section, opening this project's DB-backed Mullion briefing editor.
  onOpenProjectBriefing: (projectId: number) => void;
  onOpenProjectSetup: (projectId: number) => void;
  // U4: same section, opening the `.crs/dock.json` editor for this project.
  onOpenDockConfig: (projectId: number) => void;
  // Issue #432: same section, opening the (read-only) skills panel for this
  // project.
  onOpenSkills: (projectId: number) => void;
  onOpenSettingsSection: (section: SettingsSectionLink) => void;
  // Issue #1434: the palette used to claim (in its own and App.tsx's
  // comments) that it could enter Tasks, but had no such entry — this is
  // that entry. Project-independent (the task board is install-wide, not
  // per-project), so it's always shown, same as onOpenBlankBrowser below.
  onOpenTasks: () => void;
  // Settings sections the rest of the UI already opens via openSettings.
  // Optional so existing tests (and any caller that only embeds the
  // launcher) don't have to thread them; the row is omitted without one.
  onOpenDevices?: () => void;
  onOpenHosts?: () => void;
  // The settings modal itself (⌘,), not a single section.
  onOpenSettings?: () => void;
  // Pane menu's "View timeline" for the active session. Omitted from the
  // list when there is no active session pane.
  onOpenTimeline?: (session: Session) => void;
  // Pane menu's "Open browser" (panelUtils' openBrowserPanePanel) for
  // the active session, #3215. Where the agent's browser is a right-sidebar
  // view instead of a pane (the phone and the rails bands, viewBands.ts), the
  // command opens that view and this is not called. Omitted from the list
  // when there is no active session pane.
  onOpenAgentBrowser?: (session: Session) => void;
  // Issue #28: same section, opening a browser preview pane for this
  // project's dev server.
  onOpenBrowser: (projectId: number) => void;
  // Issue #28's "general-purpose browser tile" — project-independent
  // (unlike the two above), so always shown regardless of scope. Opens an
  // empty browser pane (BrowserPanel's own "empty" state, address bar
  // auto-focused) for typing a URL straight in, no modal detour.
  onOpenBlankBrowser: () => void;
  // Toggles the right sidebar; omitted on phone, where it doesn't exist.
  onToggleRightSidebar?: () => void;
  // Issue #109: opens a browser pane for a specific saved URL (favorited).
  // The same BrowserPanel component handles navigation once opened.
  onOpenBrowserUrl: (projectId: number, url: string, label: string) => void;
  // Mobile/tablet workspace-nav fix (PR #810) — the palette's own two
  // "select a Workspace search result" sites (U2's Workspaces group, Enter
  // and click) used to call the store's `showWorkspace` directly, which
  // left the phone/tablet sidebar overlay open behind the (now-closing)
  // palette — the exact bug this PR fixes for WorkspaceSwitcher's own rows,
  // reachable here too since the toolbar's launcher button that opens this
  // palette stays tappable while that overlay is up. Optional (falls back
  // to calling the store directly) so callers that don't care about the
  // overlay — and every existing test — don't need to pass it.
  onShowWorkspace?: (workspaceId: number) => void;
  // #3537 — true where the sidebar is workspace-scoped (desktop with a
  // restored workspace): the project drill-in then offers "Pin to this
  // workspace". Omitted or false leaves the command out (phone).
  workspacePinScoped?: boolean;
}

// The parent (App.tsx) only mounts this component while the palette is
// open — a fresh mount per open is what resets all local state below, so
// there's no "reset on open" effect to write (and no
// react-hooks/set-state-in-effect violation from one).
export function CommandPalette({
  layoutTier = "desktop",
  scope,
  projectId: initialProjectId,
  onClose,
  onOpenSession,
  onOpenGitHub,
  onOpenAgentRules,
  onOpenFileEditor,
  onOpenExternalFile,
  onOpenProjectBriefing,
  onOpenProjectSetup,
  onOpenDockConfig,
  onOpenSkills,
  onOpenBrowser,
  onOpenSettingsSection,
  onOpenTasks,
  onOpenDevices,
  onOpenHosts,
  onOpenSettings,
  onOpenTimeline,
  onOpenAgentBrowser,
  onOpenBlankBrowser,
  onToggleRightSidebar,
  onOpenBrowserUrl,
  onShowWorkspace,
  workspacePinScoped = false,
}: CommandPaletteProps) {
  // P1 perf fix — was a single bare `useDashboardStore()` (whole-store
  // subscription). `createSession`/`refreshProjectUrls` are pure
  // action-callers (used inside a handler and an effect below, never read
  // as a value) — see the useDashboardStore.getState() calls at their own
  // call sites instead of subscribing to them here.
  const { projects, sessions, theme, settings, projectUrls, workspaces, activePanelId } =
    useDashboardStore(
      useShallow((s) => ({
        projects: s.projects,
        sessions: s.sessions,
        theme: s.theme,
        settings: s.settings,
        projectUrls: s.projectUrls,
        // U2 — the Workspaces result group's match source (see
        // matchingWorkspaces below); read here rather than via getState()
        // since (unlike createSession/refreshProjectUrls) this one IS read
        // reactively during render, same rule P1's own header comment states.
        workspaces: s.workspaces,
        // Which pane is up, so the timeline command can name that session.
        activePanelId: s.activePanelId,
      })),
    );
  const [targetProjectId] = useState<number | null>(() =>
    resolveInitialLaunchProjectId({
      scope,
      projectId: initialProjectId,
      activePanelId,
      sessions,
      projects,
    }),
  );
  const [manualTargetProjectId, setManualTargetProjectId] = useState<number | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [projectIndex, setProjectIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const effectiveProjectId = manualTargetProjectId ?? targetProjectId;
  // Feed the search-only "Go to PR" / "Open session on branch" rows.
  const projectPrs = useDashboardStore((s) =>
    effectiveProjectId !== null ? s.prsByProject[effectiveProjectId]?.prs : undefined,
  );
  const projectBranches = useDashboardStore((s) =>
    effectiveProjectId !== null ? s.gitBranchesByProject[effectiveProjectId]?.branches : undefined,
  );

  // P11 — same posture as Settings.tsx: a fresh mount per open (this
  // component's own header comment above already says so), so `active: true`
  // for the whole lifetime is correct. `initialFocusRef: inputRef` replaces
  // the old bare `inputRef.current?.focus()` effect below with the hook's
  // own focus-on-open, rather than running both. `role="dialog"` +
  // `aria-modal="true"` for the same reason as Settings — `.overlay-backdrop`
  // covers the whole page.
  //
  // Escape is NOT wired to this hook — it's already handled on the search
  // input's own onKeyDown below (closes on Escape regardless of which
  // element inside the palette currently has focus, since Tab-ing to e.g.
  // the worktree checkbox doesn't move it off that handler... actually it
  // does; see App.tsx's `handleGlobalEscape`, which is what actually covers
  // that gap (U9) and is why closeSettings/clearPalette live there, not
  // here).
  //
  // suppressRestore(): only for an action that moves focus on purpose
  // (launching or opening a session focuses the terminal, per PR13/U7;
  // Settings, a blank preview's address bar, and the external-file path
  // field focus themselves). Without it, this trap's restore-on-close
  // would win the race and snap back to the opener. Everything else —
  // switching workspace, opening the task board, toggling the right
  // sidebar, opening a panel that doesn't take focus — must NOT suppress,
  // or unmounting this dialog drops focus on <body> and the next Tab
  // starts at the top of the document. Escape and the backdrop click
  // already call `onClose` directly and get the normal restore.
  //
  // Mobile/tablet touch fix — `initialFocusRef: inputRef` (unconditionally,
  // before this change) auto-raised the on-screen keyboard the instant this
  // opened on a coarse pointer, covering the very list the launcher exists
  // to show. `isCoarsePointer` swaps the trap's initial focus target to
  // `modalRef` itself (given `tabIndex={-1}` below so it's actually
  // focusable) instead of suppressing initial focus outright — the trap
  // still needs a focus anchor inside the dialog for its own Tab cycle and
  // for a11y, same reasoning as `BrowserPanel.tsx`'s own
  // `autoFocus={... && !isCoarsePointer}` for the same class of problem.
  // Tapping the search input directly still raises the keyboard, same as
  // any other input — this only changes what grabs focus on OPEN.
  const isCoarsePointer = useCoarsePointer();
  const modalRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  // #3037 — App.tsx mounts the palette inside a `<Presence>`, which plays its
  // exit whenever it closes: Escape in the search field, the backdrop, the
  // close button, a command that ran, the global Escape. The close (and the
  // command) happens at once; only the picture lingers. Its dismiss controls
  // then just call `onClose`.
  const parent = useParentPresence(backdropRef);
  const parentLeaving = parent?.leaving ?? false;
  // #3015 — rendered bare (tests, no Presence): its own dismiss controls play
  // the exit before `onClose`, and anything else closes at once.
  const { state: ownPresence, dismiss: ownDismiss } = useDismissExit(onClose, backdropRef);
  const dismiss = parent ? onClose : ownDismiss;
  const presence = parentLeaving ? "leaving" : ownPresence;
  // Focus settles at the close, as it did when the close unmounted the
  // palette: the trap lets go (restoring to the opener unless an action
  // called `suppressRestore()`), and anything still focused inside is blurred
  // (the palette is `inert` while it leaves).
  useBlurWhenLeaving(parentLeaving, backdropRef);
  const {
    onKeyDown: onTrapKeyDown,
    suppressRestore,
    restoreTarget,
  } = useFocusTrap({
    active: !parentLeaving,
    containerRef: modalRef,
    initialFocusRef: isCoarsePointer ? modalRef : inputRef,
  });
  // The workspace-switch tick. Lives on a ref so unmount can clear it and
  // re-arm `deferredWorkspaceFocusTimer` (see that binding) — a stale tick
  // after this palette opens again would move focus off the new input.
  const workspaceFocusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const workspaceFocusRunRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    cancelDeferredWorkspaceFocus();
    return () => {
      const pending = workspaceFocusRunRef.current;
      if (workspaceFocusTimerRef.current !== null) {
        clearTimeout(workspaceFocusTimerRef.current);
        workspaceFocusTimerRef.current = null;
      }
      workspaceFocusRunRef.current = null;
      if (!pending) return;
      deferredWorkspaceFocusTimer = window.setTimeout(() => {
        deferredWorkspaceFocusTimer = null;
        pending();
      }, 0);
    };
  }, []);
  const scheduleWorkspaceFocus = (run: () => void) => {
    cancelDeferredWorkspaceFocus();
    if (workspaceFocusTimerRef.current !== null) {
      clearTimeout(workspaceFocusTimerRef.current);
    }
    workspaceFocusRunRef.current = run;
    workspaceFocusTimerRef.current = window.setTimeout(() => {
      workspaceFocusTimerRef.current = null;
      const pending = workspaceFocusRunRef.current;
      workspaceFocusRunRef.current = null;
      pending?.();
    }, 0);
  };
  // `movesFocus` — see the comment above. Default true: the launch and
  // open-session paths do move focus, and they're the common call.
  const closeAfterAction = (movesFocus = true) => {
    if (movesFocus) suppressRestore();
    onClose();
  };
  // A workspace switch doesn't focus anything. The trap's restore is the
  // right landing spot when the opener survives (the toolbar button, a
  // sidebar control). It isn't when the opener sits in `.dockview-container`:
  // the layout restore that follows this close clears that grid, so a
  // restore there unmounts a moment later and focus falls through to
  // <body>. The grid check is a prediction — that node is still connected
  // on this tick. `handleSelectWorkspace` also closes the mobile sidebar,
  // which can unmount an opener that was NOT in the grid; that only shows
  // up as `!isConnected` after the commit, so a node that looked alive is
  // checked again on the deferred tick and treated as gone. Aim at the new
  // workspace's active pane, or the sidebar row that now marks it — both
  // stay in the tab order — and don't let the trap fight that. Deferred a
  // tick so a pane the restore itself focuses (TerminalPane on becoming
  // active) wins, and so the row's active marker has committed.
  const placeFocusAfterWorkspaceSwitch = () => {
    const active = document.activeElement;
    const stillInPalette = !!active && !!modalRef.current?.contains(active);
    if (active && active !== document.body && !stillInPalette) return;
    if (!isCoarsePointer) {
      const pane = document.querySelector<HTMLElement>(ACTIVE_TERMINAL_FOCUS_SELECTOR);
      if (pane && isVisible(pane)) {
        pane.focus();
        return;
      }
    }
    const rows = document.querySelectorAll<HTMLElement>(WORKSPACE_FOCUS_FALLBACK_SELECTOR);
    for (const row of rows) {
      if (isVisible(row)) {
        row.focus();
        return;
      }
    }
  };
  const closeAfterWorkspaceSwitch = () => {
    const opener = restoreTarget();
    // <body> is what you get when nothing was focused (⌘K from a blur) —
    // restoring there is the bug, not a landing spot.
    const openerLooksAlive =
      !!opener &&
      opener.isConnected &&
      opener !== document.body &&
      opener !== document.documentElement &&
      !opener.closest(".dockview-container");
    if (openerLooksAlive) {
      // Schedule before onClose: a caller that unmounts synchronously (App
      // unmounts on the following commit; tests sometimes unmount inside
      // onClose) must still find this tick to clear and re-arm.
      scheduleWorkspaceFocus(() => {
        if (opener.isConnected) return;
        placeFocusAfterWorkspaceSwitch();
      });
      onClose();
      return;
    }
    suppressRestore();
    scheduleWorkspaceFocus(placeFocusAfterWorkspaceSwitch);
    onClose();
  };

  // See `onShowWorkspace`'s own doc comment on CommandPaletteProps — falls
  // back to the store action directly when the caller doesn't need to know
  // about it, same optional-prop-with-fallback shape as WorkspaceSwitcher's
  // own `onSelectWorkspace`.
  const selectWorkspace = (workspaceId: number) => {
    if (onShowWorkspace) {
      onShowWorkspace(workspaceId);
    } else {
      useDashboardStore.getState().showWorkspace(workspaceId);
    }
  };

  // Independent code review — `(pointer: coarse)` is deliberately not
  // width- or touch-event-gated (layoutTier.ts's own comment: a touchscreen
  // laptop, or a 2-in-1's keyboard-attach transition, both count), so the
  // coarse-pointer anchor above also fires for hardware-keyboard-equipped
  // touch devices — an iPad/Android tablet with an attached keyboard, a
  // touchscreen laptop. On those, typing/arrow-nav/Enter are normally
  // reachable only through the search input's own onKeyDown below; with
  // focus anchored on the dialog instead, they'd otherwise go nowhere until
  // the user manually taps the input first. Redirecting focus to the input
  // on the first non-Tab, non-Escape keystroke — WITHOUT calling
  // preventDefault — lets the browser deliver that same keystroke to the
  // newly-focused input (verified: a focus change made synchronously inside
  // a keydown handler is honored by the browser's own default action for
  // that same event, the same "type to search" trick VS Code's and Slack's
  // command palettes use), so a keyboard-equipped device keeps working
  // exactly as before this fix. Escape is excluded because it's the close
  // key (handled on the input's own onKeyDown once focus lands there, and
  // by App.tsx's handleGlobalEscape regardless) — redirecting focus for it
  // would just add an extra step before closing, not open. Tab is excluded
  // because onTrapKeyDown below already gives it a specific meaning (wrap to
  // the first/last focusable descendant) that this must not preempt.
  const onDialogKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      document.activeElement === modalRef.current &&
      e.key !== "Tab" &&
      e.key !== "Escape" &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey
    ) {
      inputRef.current?.focus();
    }
    onTrapKeyDown(e);
  };

  // The target project's agents, shells and scripts — the same list the New
  // session launcher shows (launchers/useSessionLaunch.ts).
  const target = projects.find((p) => p.id === effectiveProjectId) ?? null;
  // Seeded once per settled fetch for the target project (see
  // `seedLauncherSelection` below, which needs the search state declared
  // further down).
  const seedLauncherSelectionRef = useRef<() => void>(() => {});
  const { launchers, loaded: launchersLoaded } = useProjectLaunchers(effectiveProjectId, () =>
    seedLauncherSelectionRef.current(),
  );

  // The project drill-in and the "New workspace" name step. Declared up
  // here so "New workspace" `.run()` can open the name step without a ref:
  // the step's query reset needs setQuery, which does not exist until the
  // commands (which include this opener) have been built.
  const [subView, setSubView] = useState<"project" | "workspace-name" | null>(null);
  const [subIndex, setSubIndex] = useState(0);

  // The non-launcher commands (paletteCommands.ts): the empty-query view
  // lists the `top` ones and drills into the `project` ones; a typed query
  // searches them all (useCommandSearch).
  const layoutBand = useCurrentLayoutBand();
  const serverInfo = useServerInfo();
  const titleContexts = useDashboardStore(selectSessionTitleContexts);
  const activeSession =
    sessions.find((s) => activePanelId === `session-${s.id}` && s.status !== "killed") ?? null;
  const workspacePinned = useDashboardStore((s) => {
    if (!workspacePinScoped || effectiveProjectId === null || s.activeWorkspaceId == null) {
      return null;
    }
    const workspace = s.workspaces.find((w) => w.id === s.activeWorkspaceId);
    return workspace ? (workspace.pinnedProjectIds ?? []).includes(effectiveProjectId) : null;
  });
  const taskViews = useDashboardStore((s) => s.settings.taskBoard?.savedViews);
  const commands = buildPaletteCommands({
    workspacePinned,
    taskViews,
    projectId: effectiveProjectId,
    projectName: projects.find((p) => p.id === effectiveProjectId)?.name ?? null,
    favoriteUrls:
      effectiveProjectId !== null
        ? (projectUrls[effectiveProjectId] ?? []).filter((u) => u.favorite)
        : [],
    // The Dock is hidden by tablet.css's `(pointer: coarse)` block AND by
    // mobile.css's phone-tier block — so the shared predicate asks about
    // both, and a phone-tier window with a fine pointer is not a case where
    // the Dock is available (issue #1881).
    dockUnavailable: dockUnavailableReason(layoutTier, isCoarsePointer),
    // Unknown (not loaded yet) counts as on, like the rail's Browser view.
    browserFeature: serverInfo == null || !!serverInfo.features?.browser,
    activeSession,
    activeSessionTitleContext: activeSession ? titleContexts.get(activeSession.id) : undefined,
    prs: projectPrs?.map((pr) => ({ number: pr.number, title: pr.title })),
    branches: projectBranches?.map((b) => b.name),
    open: {
      github: onOpenGitHub,
      agentRules: onOpenAgentRules,
      fileEditor: onOpenFileEditor,
      externalFile: onOpenExternalFile,
      projectBriefing: onOpenProjectBriefing,
      projectSetup: onOpenProjectSetup,
      dockConfig: onOpenDockConfig,
      skills: onOpenSkills,
      browser: onOpenBrowser,
      browserUrl: onOpenBrowserUrl,
      settingsSection: onOpenSettingsSection,
      blankBrowser: onOpenBlankBrowser,
      toggleRightSidebar: onToggleRightSidebar,
      tasks: onOpenTasks,
      taskView: (id) => {
        useDashboardStore.getState().requestTaskView(id);
        onOpenTasks();
      },
      devices: onOpenDevices,
      hosts: onOpenHosts,
      settings: onOpenSettings,
      timeline: onOpenTimeline,
      agentBrowser: onOpenAgentBrowser
        ? (session) => {
            if (agentBrowserIsRailView(layoutBand)) {
              useDashboardStore.getState().openRailBrowserAgent(session.projectId);
            } else {
              onOpenAgentBrowser(session);
            }
          }
        : undefined,
      goToPr: (projectId, number) =>
        useDashboardStore.getState().openRightSidebarPr(projectId, number),
      prune: (projectId) => useDashboardStore.getState().openRightSidebarPrune(projectId),
      toggleWorkspacePin: (projectId) => {
        void toggleActiveWorkspacePin(projectId).then((error) => {
          if (error)
            useDashboardStore.getState().reportError("Could not update the workspace pin", error);
        });
      },
      openSessionOnBranch: (projectId, branch) => {
        void openSessionOn(projectId, { branch }).catch((err: unknown) =>
          useDashboardStore
            .getState()
            .reportError(`Could not open a session on ${branch}.`, describeError(err)),
        );
      },
      queueIssue: (projectId, number) => {
        void api
          .queueProjectIssue(projectId, number)
          .catch((err: unknown) =>
            useDashboardStore
              .getState()
              .reportError(`Could not queue issue #${number}.`, describeError(err)),
          );
      },
      newWorkspace: () => {
        setSubView("workspace-name");
        setSubIndex(0);
      },
      newSession: () =>
        useDashboardStore
          .getState()
          .openLauncher(
            effectiveProjectId !== null ? { projectId: effectiveProjectId } : undefined,
          ),
    },
  });
  const topCommands = commands.filter((c) => c.placement === "top");

  // The three parallel filter pipelines (Sessions / Workspaces / Launchers)
  // plus the combined-index keyboard nav across them — see
  // useCommandSearch.ts for the full doc comment on the index math.
  const {
    query,
    setQuery,
    selectedIndex,
    setSelectedIndex,
    filtered,
    matchingSessions,
    matchingWorkspaces,
    matchingCommands,
    entries,
    groupOffset,
    commandOffset,
  } = useCommandSearch({
    scope,
    effectiveProjectId,
    sessions,
    projects,
    workspaces,
    launchers,
    hiddenAgents: settings.launchers.hiddenAgents,
    commands,
  });

  // A fetch that settles under a typed query puts its matches ahead of the
  // commands, so the selection restarts at the first result. The blank view
  // lists no launcher (#3069), so nothing moves and the selection stays.
  const seedLauncherSelection = () => {
    if (query.trim() !== "") setSelectedIndex(0);
  };
  useEffect(() => {
    seedLauncherSelectionRef.current = seedLauncherSelection;
  });

  // Blank query: `matchingCommands` stays empty until there is a query, so
  // the painted `top` commands are the arrow list. A typed query uses
  // `entries` as useCommandSearch built it.
  const blankCommands = query.trim() === "" ? topCommands : [];
  const navEntries: PaletteEntry[] =
    blankCommands.length === 0
      ? entries
      : [
          ...blankCommands.map((command): PaletteEntry => ({ type: "command", command })),
          ...entries,
        ];
  const navIndex = navEntries.length === 0 ? -1 : Math.min(selectedIndex, navEntries.length - 1);
  const navEntry = navEntries[navIndex];

  // "Project ›" drill-in, and the name step for "New workspace". Same shape
  // as the project picker above: while open it swaps the list and the
  // placeholder and handles its own arrows/Enter/Escape. Entering and
  // leaving clear the (shared) query.
  const subCommands = commands.filter(
    (c) =>
      c.placement === subView &&
      (query.trim() === "" || searchPaletteCommands([c], query).length > 0),
  );
  const activeSubIndex = Math.min(Math.max(0, subIndex), Math.max(0, subCommands.length - 1));
  // Both hand focus back to the search input: a click on the drill-in row
  // leaves focus on that (about to unmount) button, and every arrow/Enter/
  // Escape handler lives on the input.
  const enterSubView = (view: "project" | "workspace-name") => {
    setSubView(view);
    setSubIndex(0);
    setQuery("");
    inputRef.current?.focus();
  };
  const exitSubView = () => {
    setSubView(null);
    setQuery("");
    inputRef.current?.focus();
  };
  // create-then-switch, matching WorkspaceSwitcher's inline form. A failure
  // leaves the name step up and reports through the same toast other
  // workspace mutations use — closing would hide the name the user can fix.
  // Enter is the only submit, and a held key repeats, so a second Enter
  // before this settles would create a second workspace of the same name
  // (audit finding 18, the Add host guard). The flag clears on both
  // success and failure — success closes the palette, failure stays so the
  // name can be edited and submitted again.
  const creatingWorkspaceRef = useRef(false);
  const submitNewWorkspace = (name: string) => {
    if (creatingWorkspaceRef.current) return;
    creatingWorkspaceRef.current = true;
    void useDashboardStore
      .getState()
      .createWorkspace(name)
      .then((workspace) => {
        selectWorkspace(workspace.id);
        closeAfterAction();
      })
      .catch((err: unknown) => {
        console.debug("[CommandPalette] create workspace failed", err);
        useDashboardStore
          .getState()
          .reportError("Could not create the workspace.", describeError(err));
      })
      .finally(() => {
        creatingWorkspaceRef.current = false;
      });
  };
  const focusTakingCommandIds = new Set(
    commands.filter((command) => command.movesFocus).map((command) => command.id),
  );
  const runCommand = (command: PaletteCommand) => {
    // `.run()` is the behaviour, including opening the name step.
    // `prompt` only keeps the palette open and clears the box so the
    // name can be typed; the focus move is an event-handler concern.
    command.run();
    if (command.prompt === "workspace-name") {
      setQuery("");
      inputRef.current?.focus();
      return;
    }
    closeAfterAction(focusTakingCommandIds.has(command.id));
  };
  const activateCommand = (command: PaletteCommand) => {
    if (command.drillIn) {
      enterSubView(command.drillIn);
      return;
    }
    runCommand(command);
  };

  // Issue #2238 — host count per project, for the picker rows; a project
  // reaching one host keeps its path subtitle.
  const hostCountByProject = useMemo(() => {
    const map = new Map<number, number>();
    if (!pickerOpen) return map;
    for (const p of projects) map.set(p.id, projectHostCount(p, sessions));
    return map;
  }, [pickerOpen, projects, sessions]);

  const filteredProjects = useMemo(() => {
    if (!pickerOpen) return projects;
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.cwd.toLowerCase().includes(q),
    );
  }, [pickerOpen, query, projects]);

  const activeProjectIndex = Math.min(
    Math.max(0, projectIndex),
    Math.max(0, filteredProjects.length - 1),
  );

  // Same scrollIntoView-on-active-index convention as CustomSelect.tsx
  // (data-index + querySelector, rather than one ref per row) — keeps the
  // ArrowUp/ArrowDown-highlighted project visible in a long, scrollable list.
  const projectListRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!pickerOpen) return;
    const item = projectListRef.current?.querySelector(
      `[data-index="${activeProjectIndex}"]`,
    ) as HTMLElement | null;
    item?.scrollIntoView?.({ block: "nearest" });
  }, [pickerOpen, activeProjectIndex]);

  // `query` is shared with the main search box (useCommandSearch owns it) —
  // the picker repurposes it as its own filter text while open, so opening
  // must stash whatever the user had already typed and closing (by any of
  // the four paths: toggle-off, Escape, Enter-select, row click) must put it
  // back. Without this, leftover picker-filter text (e.g. "beta") silently
  // filters the Launchers list down to nothing right after picking a
  // project — see PR #811 review.
  const savedQueryRef = useRef("");

  const openProjectPicker = () => {
    savedQueryRef.current = query;
    setQuery("");
    const currentIdx = projects.findIndex((p) => p.id === effectiveProjectId);
    setProjectIndex(currentIdx >= 0 ? currentIdx : 0);
    setPickerOpen(true);
  };

  const closeProjectPicker = () => {
    setQuery(savedQueryRef.current);
    setPickerOpen(false);
  };

  const toggleProjectPicker = () => {
    if (pickerOpen) {
      closeProjectPicker();
    } else {
      openProjectPicker();
    }
  };

  useEffect(() => {
    if (effectiveProjectId === null) return;
    void useDashboardStore.getState().refreshProjectUrls(effectiveProjectId);
  }, [effectiveProjectId]);

  const skipPermissionsAgentIds = useMemo(
    () => buildSkipPermissionsAgentIds(settings.launchers.skipPermissionsAgents, launchers),
    [settings.launchers.skipPermissionsAgents, launchers],
  );

  // #3054 — the palette starts no session: an agent, shell or script opens
  // the launcher with this project and that entry preselected (Launch takes
  // focus there, so Enter launches). The palette's own focus restore runs
  // first, so closing the launcher returns focus to what opened the palette.
  const openInLauncher = (launcher: Launcher) => {
    useDashboardStore.getState().openLauncher({
      ...(effectiveProjectId !== null ? { projectId: effectiveProjectId } : {}),
      launcherId: launcher.id,
    });
    closeAfterAction(false);
  };

  return (
    <div
      ref={backdropRef}
      className="overlay-backdrop cmd-palette-backdrop motion-scrim"
      data-presence={presence}
      inert={parentLeaving || undefined}
      onClick={dismiss}
    >
      <div
        ref={modalRef}
        className="cmd-palette motion-dialog"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onDialogKeyDown}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        // Only meaningful as a focus target when isCoarsePointer's own
        // initialFocusRef switch (above) points the trap at this div
        // instead of the search input — a non-interactive container needs
        // tabIndex={-1} to be programmatically focusable at all, without
        // adding it to the regular Tab order (the pointer-fine path never
        // uses this; it still lands on the input directly).
        tabIndex={-1}
      >
        <div className="cmd-palette-search">
          <SearchIcon size={17} strokeWidth={1.9} />
          <TextInput
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (pickerOpen) {
                setProjectIndex(0);
              }
              setSubIndex(0);
            }}
            placeholder={
              pickerOpen
                ? "Filter projects…"
                : subView === "workspace-name"
                  ? "Workspace name…"
                  : subView
                    ? `Project: ${target?.name ?? ""} › filter…`
                    : "Run a command, or find a session or agent…"
            }
            aria-activedescendant={
              pickerOpen && filteredProjects.length > 0
                ? `cmd-palette-project-opt-${activeProjectIndex}`
                : undefined
            }
            onKeyDown={(e) => {
              if (pickerOpen) {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  closeProjectPicker();
                } else if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setProjectIndex(Math.min(activeProjectIndex + 1, filteredProjects.length - 1));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setProjectIndex(Math.max(activeProjectIndex - 1, 0));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  const pickedProject = filteredProjects[activeProjectIndex];
                  if (pickedProject) {
                    setManualTargetProjectId(pickedProject.id);
                    closeProjectPicker();
                  }
                }
                return;
              }
              if (subView) {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  exitSubView();
                } else if (e.key === "Backspace" && query === "") {
                  e.preventDefault();
                  exitSubView();
                } else if (subView === "workspace-name") {
                  // A name, not a list — arrows have nothing to move.
                  if (e.key === "Enter") {
                    e.preventDefault();
                    const name = query.trim();
                    if (name) submitNewWorkspace(name);
                  }
                } else if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSubIndex(Math.min(activeSubIndex + 1, subCommands.length - 1));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSubIndex(Math.max(activeSubIndex - 1, 0));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  const picked = subCommands[activeSubIndex];
                  if (picked) runCommand(picked);
                }
                return;
              }
              if (e.key === "Escape") {
                // Handled here: the global Escape (useGlobalShortcuts) would
                // otherwise unmount the palette in the same batch, before its
                // exit could play (#3015).
                e.stopPropagation();
                dismiss();
              } else if (e.key === "ArrowDown" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                openProjectPicker();
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelectedIndex(Math.min(navIndex + 1, navEntries.length - 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelectedIndex(Math.max(navIndex - 1, 0));
              } else if (e.key === "Enter") {
                const picked = navEntries[navIndex];
                if (!picked) return;
                if (picked.type === "session") {
                  onOpenSession(picked.session);
                  closeAfterAction();
                } else if (picked.type === "workspace") {
                  selectWorkspace(picked.workspace.id);
                  closeAfterWorkspaceSwitch();
                } else if (picked.type === "command") {
                  activateCommand(picked.command);
                } else {
                  openInLauncher(picked.launcher);
                }
              }
            }}
          />
          {
            // The "esc" keycap sits inside the search row as a hint — looks
            // like a button, but is a plain <span> with no onClick. On a
            // phone it's the only close affordance a user can see at all
            // (the palette is full-bleed, the backdrop has zero tappable
            // area, and there's no Esc key on a soft keyboard), and the
            // input that normally handles Escape isn't focused on coarse
            // pointers either — `initialFocusRef: isCoarsePointer ? modalRef
            // : inputRef` (see the useFocusTrap setup above) anchors focus
            // to the dialog div instead. So on mobile that "esc" hint was
            // strictly cosmetic, and tapping it did nothing. Make it a
            // real <button> that closes the palette, and on coarse pointers
            // swap the literal "esc" for a CloseIcon so the touch target
            // reads as a close button rather than a keyboard hint.
            // Hardware Esc still works via App.tsx's global handleGlobalEscape.
          }
          <button
            type="button"
            className="kbd kbd-btn"
            onClick={dismiss}
            aria-label="Close command palette"
            title="Close"
          >
            {isCoarsePointer ? <CloseIcon size={14} /> : "esc"}
          </button>
        </div>

        <div className={`cmd-palette-target-strip${scope === "global" ? " global" : ""}`}>
          {scope === "project" ? (
            <>
              <div className="cmd-palette-target-row">
                <FolderIcon size={14} style={{ color: "var(--dim)" }} />
                <span className="cmd-palette-target-label">Runs in</span>
                <span className="cmd-palette-target-chip" title={target?.cwd ?? ""}>
                  <span className="cmd-palette-target-name">{target?.name ?? "…"}</span>
                </span>
              </div>
              <div className="cmd-palette-target-hint indent">
                Working directory bound from this project — no target step needed.
              </div>
            </>
          ) : (
            <div className="cmd-palette-target-row">
              <span className="cmd-palette-target-label">Project</span>
              <button
                type="button"
                className={`cmd-palette-target-chip clickable${pickerOpen ? " open" : ""}`}
                title={target?.cwd ?? ""}
                onClick={toggleProjectPicker}
                aria-expanded={pickerOpen}
                aria-haspopup="listbox"
                aria-label={`Target project: ${target?.name ?? "choose a project"}. Tap to change.`}
              >
                <FolderIcon size={13} style={{ color: "var(--accent-solid)" }} />
                <span className="cmd-palette-target-name">
                  {target?.name ?? "choose a project"}
                </span>
                <ChevronDownIcon
                  size={13}
                  strokeWidth={2.2}
                  className={`cmd-palette-target-chevron${pickerOpen ? " open" : ""}`}
                />
              </button>
              {!pickerOpen && <span className="cmd-palette-change-target">⌘↓ change target</span>}
            </div>
          )}
          {scope === "global" && (
            <div className="cmd-palette-target-hint">
              Project commands and new sessions use this project.
            </div>
          )}
        </div>

        {pickerOpen ? (
          <div
            className="cmux-scroll cmd-palette-list project-picker"
            role="listbox"
            ref={projectListRef}
          >
            <div className="cmd-palette-group-label">
              {filteredProjects.length === 0 ? "No matching projects" : "Which project?"}
            </div>
            {filteredProjects.map((p, idx) => (
              <PaletteRow
                type="button"
                key={p.id}
                id={`cmd-palette-project-opt-${idx}`}
                role="option"
                aria-selected={idx === activeProjectIndex}
                data-index={idx}
                selected={idx === activeProjectIndex}
                rowTitle={p.cwd}
                onClick={() => {
                  setManualTargetProjectId(p.id);
                  closeProjectPicker();
                }}
                onMouseEnter={() => setProjectIndex(idx)}
                icon={<FolderIcon size={14} style={{ color: "var(--accent-solid)" }} />}
                iconStyle={{
                  background: "color-mix(in srgb, var(--accent-solid) 14%, transparent)",
                }}
                title={p.name}
                subtitle={
                  (hostCountByProject.get(p.id) ?? 1) > 1
                    ? `${hostCountByProject.get(p.id)} hosts`
                    : shortenHome(p.cwd)
                }
                trailing={
                  <>
                    {p.id === effectiveProjectId && (
                      <span className="cmd-row-current" aria-label="Current project">
                        ✓
                      </span>
                    )}
                    {idx === activeProjectIndex && <span className="kbd">↵</span>}
                  </>
                }
              />
            ))}
          </div>
        ) : subView === "workspace-name" ? (
          <div className="cmux-scroll cmd-palette-list">
            <div className="cmd-palette-group-label">
              {query.trim() ? `Create ${query.trim()}` : "New workspace"}
            </div>
            <div style={{ padding: "12px 11px", fontSize: "0.78125rem", color: "var(--muted)" }}>
              Enter creates the workspace. Escape cancels.
            </div>
          </div>
        ) : subView ? (
          <div className="cmux-scroll cmd-palette-list" role="listbox">
            <div className="cmd-palette-group-label">
              {subCommands.length === 0 ? "No matching commands" : `Project: ${target?.name ?? ""}`}
            </div>
            {subCommands.map((command, idx) => (
              <CommandRow
                key={command.id}
                command={command}
                selected={idx === activeSubIndex}
                onMouseEnter={() => setSubIndex(idx)}
                onClick={() => runCommand(command)}
              />
            ))}
          </div>
        ) : (
          <div className="cmux-scroll cmd-palette-list">
            {/* Not filtered by `query` — these are fixed navigation
                entries, not launchers to search over, same reason the
                target strip above ignores it too. Hidden while mid-search
                so they don't compete with actual command results. */}
            {query.trim() === "" && (
              <>
                {(
                  [
                    ["Create", PALETTE_CREATE_IDS],
                    ["Go to", PALETTE_GO_TO_IDS],
                  ] as const
                ).map(([label, ids]) => {
                  const rows = blankCommands.filter((c) =>
                    (ids as readonly string[]).includes(c.id),
                  );
                  if (rows.length === 0) return null;
                  return (
                    <Fragment key={label}>
                      <div className="cmd-palette-group-label">{label}</div>
                      {rows.map((command) => {
                        const i = blankCommands.indexOf(command);
                        return (
                          <CommandRow
                            key={command.id}
                            command={command}
                            selected={i === navIndex}
                            onMouseEnter={() => setSelectedIndex(i)}
                            onClick={() => activateCommand(command)}
                          />
                        );
                      })}
                    </Fragment>
                  );
                })}
              </>
            )}
            {/* U2 — shown above the Launchers list whenever there's at
                least one match: an existing session/workspace the user is
                looking for should rank above starting something new with
                the same name, since jumping to a running session is
                (almost always) the cheaper, more-likely-intended action.
                Neither group renders at all on an empty query (see
                matchingSessions/matchingWorkspaces's own gate above) — the
                sidebar and WorkspaceSwitcher already own "browse
                everything", this is search, not a duplicate always-on list. */}
            {matchingSessions.length > 0 && (
              <>
                <div className="cmd-palette-group-label">Sessions</div>
                {matchingSessions.map((session, i) => {
                  // `i` is already the absolute index — no `blankCommands`
                  // lead. A blank query empties this group (useCommandSearch
                  // returns [] when `query.trim() === ""`), so these rows
                  // only render once that lead is empty.
                  const project = projects.find((p) => p.id === session.projectId);
                  const title = sessionDisplayTitle(session, titleContexts.get(session.id));
                  const subtitleParts = [project?.name, session.liveBranch].filter(
                    (part): part is string => Boolean(part),
                  );
                  return (
                    <PaletteRow
                      key={`session-${session.id}`}
                      selected={i === navIndex}
                      onMouseEnter={() => setSelectedIndex(i)}
                      onClick={() => {
                        onOpenSession(session);
                        closeAfterAction();
                      }}
                      icon={<TerminalPromptIcon size={13} />}
                      iconStyle={{
                        background: "color-mix(in srgb, var(--b) 22%, transparent)",
                        color: "var(--b)",
                      }}
                      title={title}
                      subtitle={subtitleParts.length > 0 ? subtitleParts.join(" · ") : undefined}
                      trailing={i === navIndex ? <span className="kbd">↵</span> : undefined}
                    />
                  );
                })}
              </>
            )}
            {matchingWorkspaces.length > 0 && (
              <>
                <div className="cmd-palette-group-label">Workspaces</div>
                {matchingWorkspaces.map((workspace, i) => {
                  // Same blank-query invariant as sessions above: this group
                  // is empty when `query.trim() === ""`, so no Commands lead.
                  const absoluteIndex = matchingSessions.length + i;
                  return (
                    <PaletteRow
                      key={`workspace-${workspace.id}`}
                      selected={absoluteIndex === navIndex}
                      onMouseEnter={() => setSelectedIndex(absoluteIndex)}
                      onClick={() => {
                        selectWorkspace(workspace.id);
                        closeAfterWorkspaceSwitch();
                      }}
                      icon={<GridIcon size={13} style={{ color: "var(--muted)" }} />}
                      iconStyle={{ background: "color-mix(in srgb, var(--fg) 8%, transparent)" }}
                      title={workspace.name}
                      trailing={
                        absoluteIndex === navIndex ? <span className="kbd">↵</span> : undefined
                      }
                    />
                  );
                })}
              </>
            )}
            {/* #3054 — these open the launcher; the launcher starts the
                session. #3069 — only for a typed query; the blank view has
                the one "New session…" command instead. */}
            {query.trim() !== "" &&
              (effectiveProjectId !== null && !launchersLoaded ? (
                <>
                  <div className="cmd-palette-group-label">New session</div>
                  <div
                    role="status"
                    style={{ padding: "12px 11px", fontSize: "0.78125rem", color: "var(--muted)" }}
                  >
                    Loading agents, shells and scripts…
                  </div>
                </>
              ) : filtered.length > 0 ? (
                <div className="cmd-palette-group-label">New session</div>
              ) : (
                matchingCommands.length === 0 && (
                  <div
                    style={{ padding: "12px 11px", fontSize: "0.78125rem", color: "var(--muted)" }}
                  >
                    No matching agents, shells or scripts.
                  </div>
                )
              ))}
            {filtered.map((launcher, i) => {
              // Blank query prepends the Commands rows to the arrow list;
              // a typed query does not (`blankCommands` is empty), so this
              // is still `groupOffset + i`.
              const absoluteIndex = blankCommands.length + groupOffset + i;
              const logo = resolveLauncherLogo(launcher, theme);
              return (
                <PaletteRow
                  key={launcher.id}
                  selected={absoluteIndex === navIndex}
                  onMouseEnter={() => setSelectedIndex(absoluteIndex)}
                  onClick={() => openInLauncher(launcher)}
                  icon={
                    logo ? (
                      <img src={logo} alt="" width={16} height={16} />
                    ) : launcher.kind === "agent" ? (
                      "✳"
                    ) : (
                      "›"
                    )
                  }
                  iconClassName={logo ? "cmd-row-icon-logo" : undefined}
                  iconStyle={
                    logo
                      ? undefined
                      : {
                          background:
                            launcher.kind === "agent" || launcher.kind === "shell"
                              ? "color-mix(in srgb, var(--b) 22%, transparent)"
                              : "color-mix(in srgb, var(--g) 18%, transparent)",
                          color:
                            launcher.kind === "agent" || launcher.kind === "shell"
                              ? "var(--b)"
                              : "var(--g)",
                        }
                  }
                  title={launcher.title}
                  subtitle={launcher.command}
                  trailing={
                    <>
                      {SOURCE_LABEL[launcher.kind] && (
                        <span className="cmd-row-source-badge">{SOURCE_LABEL[launcher.kind]}</span>
                      )}
                      {launcher.kind === "agent" &&
                        skipPermissionsAgentIds.has(normalizeAgentId(launcher.id)) && (
                          <span
                            className="cmd-row-source-badge"
                            style={{
                              color: "var(--o)",
                              borderColor: "color-mix(in srgb, var(--o) 40%, transparent)",
                            }}
                          >
                            ⚠ skip perms
                          </span>
                        )}
                      {absoluteIndex === navIndex && <span className="kbd">↵</span>}
                    </>
                  }
                />
              );
            })}
            {matchingCommands.length > 0 && (
              <>
                <div className="cmd-palette-group-label">Commands</div>
                {matchingCommands.map((command, i) => {
                  const absoluteIndex = commandOffset + i;
                  return (
                    <CommandRow
                      key={command.id}
                      command={command}
                      showBreadcrumb
                      selected={absoluteIndex === navIndex}
                      onMouseEnter={() => setSelectedIndex(absoluteIndex)}
                      onClick={() => activateCommand(command)}
                    />
                  );
                })}
              </>
            )}
          </div>
        )}

        <div className="cmd-palette-footer">
          <span className="cmd-palette-footer-item">
            <span className="kbd">↑↓</span>navigate
          </span>
          <span className="cmd-palette-footer-item">
            <span className="kbd">↵</span>
            {/* Reflects whichever entry is actually selected. */}
            {subView === "workspace-name"
              ? query.trim()
                ? `Create ${query.trim()}`
                : "Name the workspace"
              : pickerOpen
                ? filteredProjects[activeProjectIndex]?.name
                  ? `Select ${filteredProjects[activeProjectIndex]?.name}`
                  : "Select project"
                : navEntry?.type === "session"
                  ? "Open session"
                  : navEntry?.type === "workspace"
                    ? "Switch workspace"
                    : navEntry?.type === "command"
                      ? navEntry.command.drillIn
                        ? `Open ${navEntry.command.title}`
                        : `Run ${navEntry.command.title}`
                      : navEntry?.type === "launcher"
                        ? `New session in ${target?.name ?? "…"}…`
                        : "Select"}
          </span>
          {pickerOpen && (
            <span className="cmd-palette-footer-item">
              {
                // Same problem as the search-row "esc" — same fix. The
                // picker is only open from inside the palette (so the
                // backdrop is still tappable on desktop, but on mobile
                // the user needs a button), and Escape-in-input doesn't
                // apply because focus is on modalRef.
              }
              <button
                type="button"
                className="kbd kbd-btn"
                onClick={closeProjectPicker}
                aria-label="Back from project picker"
                title="Back"
              >
                {isCoarsePointer ? <CloseIcon size={14} /> : "esc"}
              </button>
              Back
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
