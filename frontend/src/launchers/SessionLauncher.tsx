import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MutableRefObject, ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { normalizeAgentId } from "../api/index.js";
import type { Launcher, Session } from "../api/index.js";
import { useDashboardStore } from "../store/index.js";
import type { LauncherRequest, LauncherTarget } from "../store/types.js";
import { Modal } from "../ui/Modal.js";
import { BottomSheet } from "../ui/BottomSheet.js";
import { Dropdown, TextInput } from "../ui/primitives.js";
import { PlusIcon, SearchIcon } from "../ui/icons.js";
import { useCoarsePointer } from "../lib/layoutTier.js";
import { matchesQuery } from "../matchQuery.js";
import { resolveLauncherLogo } from "../cliLogos.js";
import { ModelSelect } from "../settings/ModelPicker.js";
import { LauncherProjectPicker, LauncherProjectView } from "./LauncherProjects.js";
import { LauncherWorktreeRow } from "./LauncherWorktreeRow.js";
import { LauncherWorkspaceRow } from "./LauncherWorkspaceRow.js";
import { defaultLaunchWorkspaceId } from "./workspaceOptions.js";
import { LauncherProjectActionsContext } from "./launcherProjectActions.js";
import type { LauncherProjectActions } from "./launcherProjectActions.js";
import {
  AUTO_VALUE,
  OWN_HOST_VALUE,
  buildHostTargetOptions,
  describeAutoPreview,
} from "../command-palette/hostTarget.js";
import { hostLabel, hostLacksCli, launcherCli, withOtherHostLaunchers } from "./launcherHosts.js";
import { MissingCliNotice } from "./MissingCliNotice.js";
import { buildPickerSections } from "../lib/mobileSessionPicker.js";
import type { PickerPanel } from "../lib/mobileSessionPicker.js";
import { collectTaskSessionIds } from "../boardLanes.js";
import { selectSessionTitleContexts } from "../lib/sessionDisplay.js";
import type { IDockviewPanel } from "dockview";
import { canLaunchTerminal, panelSessionId } from "../panelUtils.js";
import { resolveSkipPermissions } from "./skipPermissions.js";
import { buildSkipPermissionsAgentIds, isHiddenAgent } from "./launcherList.js";
import {
  resolveInitialLaunchProjectId,
  commandOffersModel,
  useLaunchModel,
  useLaunchSession,
  useLaunchTarget,
  useProjectLaunchers,
} from "./useSessionLaunch.js";
import { Presence } from "../ui/Presence.js";
import { KebabMenu } from "../ui/KebabMenu.js";
import type { KebabMenuItem } from "../ui/KebabMenu.js";
import { sessionKillItems } from "../sessionKillItems.js";
import { sessionDotColor, sessionStatusWords } from "../lib/sessionDot.js";
import { useFocusAfterKill } from "../hooks/useFocusAfterKill.js";

// Issue #3013 — the New session launcher. "New session" opens this; ⌘K stays
// the command palette (commands, and launchers by typing). The same choices,
// in the same order, on desktop and touch: Where (project, host, worktree),
// agents as tiles with the selected agent's options in place (its model and
// the skip-permissions switch), shells and scripts as a list, and Launch.
// Desktop gets a keyboard-operable dialog (ui/Modal.tsx); a coarse pointer
// gets a sheet (ui/BottomSheet.tsx) with a second tab, Open existing, because
// a touch layout has no sidebar to pick a session from.
//
// The launch itself is the palette's, shared through useSessionLaunch.ts, so
// both surfaces send exactly the same request for the same choices.

export interface SessionLauncherHostProps {
  // The open tiled panels — the Open existing tab names which sessions are
  // already on screen (lib/mobileSessionPicker.ts).
  panels: IDockviewPanel[];
  // Phone: the sheet spans the full width; other touch tiers centre it.
  phone: boolean;
  // `target` is the request's target (which half the session should land
  // on). Passed through, not acted on yet: a later slice places by it.
  // `workspaceId` (#3246) is the workspace chosen in the phone's Workspace
  // row when it is not the active one; null otherwise.
  onLaunched: (session: Session, target: LauncherTarget | null, workspaceId: number | null) => void;
  onOpenSession: (session: Session, target: LauncherTarget | null) => void;
  // The Where row's project management (#3048, LauncherProjects.tsx).
  projectActions?: LauncherProjectActions;
}

// Mounted once by App. Reads the open request from the store; a dialog is a
// fresh mount per open, the sheet stays mounted so it can animate out.
export function SessionLauncherHost({
  panels,
  phone,
  onLaunched,
  onOpenSession,
  projectActions = NO_PROJECT_ACTIONS,
}: SessionLauncherHostProps) {
  const request = useDashboardStore((s) => s.launcherRequest);
  const viewMode = useDashboardStore((s) => s.viewMode);
  const coarse = useCoarsePointer();
  // Terminals only launch from a workspace view (issue #730) — the same gate
  // App's command palette opener applies. The store can't (see its comment).
  const open = request !== null && canLaunchTerminal(viewMode);
  // The last request, kept while the sheet animates out, so its body doesn't
  // blank mid-exit. A new request remounts the body: fresh choices per open.
  const [shown, setShown] = useState<LauncherRequest | null>(request);
  if (request !== null && request !== shown) setShown(request);
  const suppressRestoreRef = useRef<(() => void) | null>(null);
  const close = () => useDashboardStore.getState().closeLauncher();
  // A request made (or left open) outside a workspace view is dropped, not
  // parked: otherwise it would pop up unprompted on the way back.
  useEffect(() => {
    if (request !== null && !canLaunchTerminal(viewMode)) {
      useDashboardStore.getState().closeLauncher(request.seq);
    }
  }, [request, viewMode]);
  const pickerPanels = useMemo<PickerPanel[]>(
    () =>
      panels.map((panel) => ({
        id: panel.id,
        title: panel.title ?? "",
        sessionId: panelSessionId(panel),
      })),
    [panels],
  );

  if (!coarse) {
    // #3037 — the dialog leaves on its exit when it closes, a launch included;
    // the launch itself (and the new terminal's focus) does not wait for it.
    return (
      <LauncherProjectActionsContext.Provider value={projectActions}>
        <Presence when={open && request !== null}>
          {open && request !== null && (
            <LauncherDialog
              key={request.seq}
              request={request}
              phone={phone}
              onClose={close}
              onLaunched={onLaunched}
              suppressRestoreRef={suppressRestoreRef}
            />
          )}
        </Presence>
      </LauncherProjectActionsContext.Provider>
    );
  }
  return (
    <LauncherProjectActionsContext.Provider value={projectActions}>
      <LauncherSheet
        open={open}
        request={shown}
        phone={phone}
        panels={pickerPanels}
        onClose={close}
        onLaunched={onLaunched}
        onOpenSession={onOpenSession}
        suppressRestoreRef={suppressRestoreRef}
      />
    </LauncherProjectActionsContext.Provider>
  );
}

const NO_PROJECT_ACTIONS: LauncherProjectActions = {
  onSessionEnded: () => {},
  onOpenSettingsProjects: () => {},
};

// After a launch (or an Open existing pick) settles: close the launcher and
// keep focus off the opener — but only if the launcher is still the open the
// action came from. A launch that outlives its launcher (closed mid-flight,
// then opened again) must not close the new one or steal its focus restore.
function finishOpen(seq: number, suppressRestoreRef: MutableRefObject<(() => void) | null>) {
  if (useDashboardStore.getState().launcherRequest?.seq !== seq) return;
  suppressRestoreRef.current?.();
  useDashboardStore.getState().closeLauncher(seq);
}

interface SurfaceProps {
  onClose: () => void;
  onLaunched: SessionLauncherHostProps["onLaunched"];
  suppressRestoreRef: MutableRefObject<(() => void) | null>;
}

function LauncherDialog({
  request,
  phone,
  onClose,
  onLaunched,
  suppressRestoreRef,
}: SurfaceProps & { request: LauncherRequest; phone: boolean }) {
  const filterRef = useRef<HTMLInputElement>(null);
  return (
    <Modal
      onClose={onClose}
      icon={<PlusIcon size={15} />}
      title="New session"
      modalClassName="create-modal session-launcher"
      bodyClassName="create-modal-body session-launcher-body"
      initialFocusRef={filterRef}
      suppressRestoreRef={suppressRestoreRef}
    >
      <LauncherNewSession
        coarse={false}
        phone={phone}
        initialProjectId={request.target?.projectId ?? null}
        initialLauncherId={request.target?.launcherId ?? null}
        filterRef={filterRef}
        onLaunched={(session, workspaceId) => {
          finishOpen(request.seq, suppressRestoreRef);
          onLaunched(session, request.target, workspaceId);
        }}
      />
    </Modal>
  );
}

function LauncherSheet({
  open,
  request,
  phone,
  panels,
  onClose,
  onLaunched,
  onOpenSession,
  suppressRestoreRef,
}: SurfaceProps & {
  open: boolean;
  request: LauncherRequest | null;
  phone: boolean;
  panels: PickerPanel[];
  onOpenSession: (session: Session, target: LauncherTarget | null) => void;
}) {
  const [tab, setTab] = useState<"new" | "open">("new");
  // Each open starts on New session, with fresh choices. Adjusted during
  // render (not an effect) when the request changes identity.
  const [tabFor, setTabFor] = useState(request);
  if (tabFor !== request) {
    setTabFor(request);
    setTab("new");
  }
  const tabsId = useId();
  const target = request?.target ?? null;
  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      label="New session"
      closeLabel="Close new session"
      title="New session"
      backStack
      backdropClose="press-release"
      sheetClassName={`session-launcher-sheet${phone ? "" : " mobile-session-sheet--tablet"}`}
      suppressRestoreRef={suppressRestoreRef}
    >
      <div className="session-launcher-tabs" role="tablist" aria-label="New session">
        <button
          type="button"
          role="tab"
          id={`${tabsId}-new-tab`}
          aria-selected={tab === "new"}
          aria-controls={`${tabsId}-new`}
          tabIndex={tab === "new" ? 0 : -1}
          className={tab === "new" ? "on" : undefined}
          onClick={() => setTab("new")}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
              e.preventDefault();
              setTab("open");
              e.currentTarget.parentElement
                ?.querySelector<HTMLElement>('[role="tab"]:last-child')
                ?.focus();
            }
          }}
        >
          New session
        </button>
        <button
          type="button"
          role="tab"
          id={`${tabsId}-open-tab`}
          aria-selected={tab === "open"}
          aria-controls={`${tabsId}-open`}
          tabIndex={tab === "open" ? 0 : -1}
          className={tab === "open" ? "on" : undefined}
          onClick={() => setTab("open")}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
              e.preventDefault();
              setTab("new");
              e.currentTarget.parentElement
                ?.querySelector<HTMLElement>('[role="tab"]:first-child')
                ?.focus();
            }
          }}
        >
          Open existing
        </button>
      </div>
      {/* Both panels stay mounted (the inactive one `hidden`), so switching
          tabs keeps the New session choices and an in-flight launch's guard. */}
      {request !== null && (
        <div
          role="tabpanel"
          hidden={tab !== "new"}
          id={`${tabsId}-new`}
          aria-labelledby={`${tabsId}-new-tab`}
          className="session-launcher-body session-launcher-panel"
        >
          <LauncherNewSession
            // A fresh body per open: the sheet itself stays mounted.
            key={request.seq}
            coarse
            phone={phone}
            initialProjectId={request.target?.projectId ?? null}
            initialLauncherId={request.target?.launcherId ?? null}
            onLaunched={(session, workspaceId) => {
              finishOpen(request.seq, suppressRestoreRef);
              onLaunched(session, target, workspaceId);
            }}
          />
        </div>
      )}
      {request !== null && (
        <div
          role="tabpanel"
          hidden={tab !== "open"}
          id={`${tabsId}-open`}
          aria-labelledby={`${tabsId}-open-tab`}
          className="session-launcher-panel session-launcher-existing"
        >
          <OpenExistingList
            panels={panels}
            onEmptied={() =>
              document.getElementById(`${tabsId}-open-tab`)?.focus({ preventScroll: true })
            }
            onOpen={(session) => {
              finishOpen(request.seq, suppressRestoreRef);
              onOpenSession(session, target);
            }}
          />
        </div>
      )}
    </BottomSheet>
  );
}

// The New session choices — the same in the dialog and in the sheet.
function LauncherNewSession({
  coarse,
  phone,
  initialProjectId,
  initialLauncherId,
  filterRef,
  onLaunched,
}: {
  coarse: boolean;
  // #3246 — the phone layout: the Where group gets a Workspace row.
  phone: boolean;
  // A project to preselect (a sidebar project's "+"); null picks the usual
  // default (the focused pane's project, then the last launched into).
  initialProjectId: number | null;
  // #3054 — an agent, shell or script chosen in the command palette: it is
  // what Launch runs, and Launch takes focus once the launchers have loaded,
  // so the palette's Enter-then-Enter stays two keystrokes.
  initialLauncherId: string | null;
  filterRef?: MutableRefObject<HTMLInputElement | null>;
  // `workspaceId`: the chosen workspace when it is not the active one.
  onLaunched: (session: Session, workspaceId: number | null) => void;
}) {
  const { projects, sessions, settings, activePanelId, theme, activeWorkspaceId, workspaces } =
    useDashboardStore(
      useShallow((s) => ({
        projects: s.projects,
        sessions: s.sessions,
        settings: s.settings,
        activePanelId: s.activePanelId,
        theme: s.theme,
        activeWorkspaceId: s.activeWorkspaceId,
        workspaces: s.workspaces,
      })),
    );
  // #3246 — the workspace this launch joins, per open, and only acted on when
  // a session is started. Null until the Workspace row is used: until then it
  // follows the project (see `workspaceId` below).
  const [chosenWorkspaceId, setChosenWorkspaceId] = useState<number | null>(null);
  // The project stays changeable either way: a preselected project is a
  // starting point, not a binding (unlike the palette's project scope).
  const [projectId, setProjectId] = useState<number | null>(() =>
    resolveInitialLaunchProjectId({
      scope:
        initialProjectId !== null && projects.some((p) => p.id === initialProjectId)
          ? "project"
          : "global",
      projectId: initialProjectId,
      activePanelId,
      sessions,
      projects,
    }),
  );
  const target = projects.find((p) => p.id === projectId) ?? null;
  // Preselected to a workspace the project is pinned to (#3537), else the
  // active one, and re-derived when the project changes. The phone only: it
  // is the one place the launcher sends a session to another workspace.
  const workspaceId =
    chosenWorkspaceId ??
    (phone
      ? defaultLaunchWorkspaceId(workspaces, activeWorkspaceId, target?.id ?? null)
      : activeWorkspaceId);
  const launchTarget = useLaunchTarget(target, sessions);
  const { launchers: ownLaunchers, loaded } = useProjectLaunchers(target?.id ?? null);
  const isRepo = useDashboardStore((s) => !!target && s.gitStatuses[target.id] != null);
  const { launchers, foundOn } = useMemo(
    () => withOtherHostLaunchers(ownLaunchers, target, launchTarget.hosts, isRepo),
    [ownLaunchers, target, launchTarget.hosts, isRepo],
  );
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(initialLauncherId);
  // A shell or script picked in the palette (#3054). Picking an agent tile
  // here clears it: the tile is then what Launch runs.
  const [pickedRowId, setPickedRowId] = useState<string | null>(initialLauncherId);
  const selectAgent = (id: string) => {
    setSelectedId(id);
    setPickedRowId(null);
  };
  // Per-launch skip-permissions override, for the agent it was set on only.
  const [skipOverride, setSkipOverride] = useState<{ agentId: string; value: boolean } | null>(
    null,
  );
  const ids = useId();
  // #3071 — Add project and Edit project replace the body with their form
  // (LauncherProjects.tsx). This component stays mounted underneath, so the
  // choices made here survive the round trip.
  const [view, setView] = useState<
    { kind: "launcher" } | { kind: "add" } | { kind: "edit"; projectId: number }
  >({ kind: "launcher" });
  // Where focus lands when the form hands back: the control that opened it.
  const returnFocusRef = useRef<"project" | "menu" | null>(null);

  const matches = (l: Launcher) => query.trim() === "" || matchesQuery([l.title, l.command], query);
  const agents = launchers.filter(
    (l) => l.kind === "agent" && !isHiddenAgent(l, settings.launchers.hiddenAgents),
  );
  const visibleAgents = agents.filter(matches);
  const rows = launchers.filter((l) => l.kind !== "agent" && matches(l));
  // The selected agent is derived, so a filter that hides it falls back to
  // the default agent, then the first match, without an effect.
  const selected =
    visibleAgents.find((l) => l.id === selectedId) ??
    visibleAgents.find((l) => l.id === `agent:${settings.launchers.defaultAgent}`) ??
    visibleAgents[0] ??
    null;
  const skipAgentIds = useMemo(
    () => buildSkipPermissionsAgentIds(settings.launchers.skipPermissionsAgents, launchers),
    [settings.launchers.skipPermissionsAgents, launchers],
  );
  // A shell or script picked here or in the palette (#3054). Defined before
  // the model hook: a picked row whose command runs an agent (#3058) takes the
  // Model choice over from the selected agent.
  const pickedRow = rows.find((r) => r.id === pickedRowId) ?? null;
  const model = useLaunchModel((pickedRow ?? selected)?.command ?? null);
  const skipSetting = selected
    ? (resolveSkipPermissions(selected, settings, null) ?? false)
    : false;
  const skipOverrideValue =
    selected && skipOverride?.agentId === selected.id ? skipOverride.value : null;
  const skipValue = skipOverrideValue ?? skipSetting;

  const { launch, launching, launchError, refusal } = useLaunchSession({
    target,
    launchTarget,
    onLaunched: (session) =>
      onLaunched(
        session,
        phone && workspaceId !== null && workspaceId !== activeWorkspaceId ? workspaceId : null,
      ),
  });
  // Issue #4885 — the host chosen now (null = Auto picks, and it knows), and
  // the launcher's CLI when that host is known to lack it.
  const { showHostChip, hostChoice } = launchTarget;
  const autoPicks = showHostChip ? hostChoice === AUTO_VALUE : target?.placement === "auto";
  const chosenHostId =
    !target || autoPicks ? null : ((showHostChip ? hostChoice : null) ?? target.hostId);
  const missingFor = (launcher: Launcher) => {
    const cli = launcherCli(launcher);
    const host = launchTarget.hosts.find((h) => h.id === chosenHostId);
    return cli !== null && host && hostLacksCli(host, cli) ? { cli, host } : null;
  };
  const sendAgent = (agent: Launcher) =>
    launch(agent, {
      model: model.forLaunch(agent.command),
      skipPermissionsOverride: skipOverride?.agentId === agent.id ? skipOverride.value : null,
    });
  const launchAgent = (agent: Launcher) => {
    if (!missingFor(agent)) sendAgent(agent);
  };
  // A shell or script has only the Model option, and only when its command
  // runs an agent that takes one (#3058).
  const sendRow = (row: Launcher) =>
    launch(row, commandOffersModel(row.command) ? { model: model.forLaunch(row.command) } : {});
  const launchRow = (row: Launcher) => {
    // Picking it is what shows why it cannot launch.
    setPickedRowId(row.id);
    if (!missingFor(row)) sendRow(row);
  };
  // A row that offers a model is selected first, so the choice is made before
  // it launches; any other row launches straight away.
  // Activating the row that is already selected (a second click, or Enter or
  // Space on it from the keyboard) launches it.
  const clickRow = (row: Launcher) => {
    if (commandOffersModel(row.command) && row.id !== pickedRow?.id) setPickedRowId(row.id);
    else launchRow(row);
  };
  // What Enter launches from the filter: a shell or script picked in the
  // palette, else the selected agent, else the first shell or script.
  const primary = pickedRow ?? selected ?? rows[0] ?? null;
  const blocked = primary ? missingFor(primary) : null;
  const launchPrimary = () => {
    if (!primary) return;
    if (primary.kind === "agent") launchAgent(primary);
    else launchRow(primary);
  };

  // #3054 — opened from a palette entry: once the launchers are in (Launch is
  // disabled until then, so it cannot take focus at mount), Launch takes
  // focus, once per open, unless the user has already moved on (typed in the
  // filter, or focused something else in the launcher). An Enter pressed
  // before they are in (a fast Enter-Enter from the palette lands on the
  // filter) launches once they are, rather than being dropped.
  //
  // An id the launcher does not offer (the palette's list was still the
  // previous project's when the row was picked, or a hidden agent) is no
  // preselection at all:
  // the launcher opens as a plain open, and the early Enter is dropped rather
  // than launching whatever happens to be first.
  // Found means it is what Launch runs: a hidden agent (in `launchers` but
  // not a tile) or one the filter excludes does not count.
  const preselectionFound = initialLauncherId !== null && primary?.id === initialLauncherId;
  const contentRef = useRef<HTMLDivElement>(null);
  const launchButtonRef = useRef<HTMLButtonElement>(null);
  const focusedLaunchRef = useRef(false);
  const pendingLaunchRef = useRef(false);
  const launchPrimaryRef = useRef<() => void>(() => {});
  useEffect(() => {
    launchPrimaryRef.current = launchPrimary;
  });
  useEffect(() => {
    if (initialLauncherId === null || !loaded || focusedLaunchRef.current) return;
    focusedLaunchRef.current = true;
    const pending = pendingLaunchRef.current;
    pendingLaunchRef.current = false;
    if (!preselectionFound) return;
    if (pending) {
      launchButtonRef.current?.focus();
      launchPrimaryRef.current();
      return;
    }
    const active = document.activeElement;
    const filter = filterRef?.current ?? null;
    const untouched =
      active === null ||
      active === document.body ||
      !contentRef.current?.contains(active) ||
      (active === filter && filter.value === "");
    if (untouched) launchButtonRef.current?.focus();
  }, [initialLauncherId, loaded, preselectionFound, filterRef]);

  const tilesRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const focusTile = (id: string) =>
    Array.from(tilesRef.current?.querySelectorAll<HTMLElement>("[data-launcher-id]") ?? [])
      .find((el) => el.dataset.launcherId === id)
      ?.focus();
  const focusRow = (index: number) =>
    rowsRef.current?.querySelectorAll<HTMLElement>("[data-launcher-row]")[index]?.focus();
  const focusEntry = () => {
    if (selected) focusTile(selected.id);
    else if (rows.length > 0) focusRow(0);
  };

  // Typing anywhere in the launcher filters: a printable key outside a text
  // field moves focus to the filter, and the browser delivers the key there
  // (the palette's own "type to search" trick). Desktop only — the sheet has
  // no filter, so it never raises an on-screen keyboard.
  const onKeyDownCapture = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (coarse || !filterRef?.current) return;
    const el = e.target as HTMLElement;
    // The project menu is portaled, but its keys still bubble through here.
    // A styled dropdown is a combobox button with its own typeahead (#3245).
    if (el.closest('input, select, textarea, [role="menu"], [role="combobox"]')) return;
    if (e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey && !e.altKey) {
      filterRef.current.focus();
    }
  };

  const onFilterKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (initialLauncherId !== null && !loaded) pendingLaunchRef.current = true;
      else launchPrimary();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      focusEntry();
    }
  };

  // The tiles are one radio group: arrows move the selection (and focus)
  // through it, wrapping; Down from the last tile moves on to the list.
  const onTileKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    const step =
      e.key === "ArrowRight" || e.key === "ArrowDown"
        ? 1
        : e.key === "ArrowLeft" || e.key === "ArrowUp"
          ? -1
          : 0;
    if (step !== 0) {
      e.preventDefault();
      if (e.key === "ArrowDown" && index === visibleAgents.length - 1 && rows.length > 0) {
        focusRow(0);
        return;
      }
      if (e.key === "ArrowUp" && index === 0 && filterRef?.current) {
        filterRef.current.focus();
        return;
      }
      const next = visibleAgents[(index + step + visibleAgents.length) % visibleAgents.length];
      if (next) {
        selectAgent(next.id);
        focusTile(next.id);
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      const agent = visibleAgents[index];
      if (agent) launchAgent(agent);
    }
  };

  const onRowKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusRow(Math.min(index + 1, rows.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (index > 0) focusRow(index - 1);
      else if (selected) focusTile(selected.id);
      else filterRef?.current?.focus();
    }
  };

  const { hosts, onHostChange, autoPreview } = launchTarget;
  const cli = primary ? launcherCli(primary) : null;
  const hostOptions = target ? buildHostTargetOptions(target, hosts, cli) : [];

  // What the notice says, and what "Check again" repeats.
  let missing: { hostId: string; cli: string; message: string; retry: () => void } | null =
    refusal?.cli === cli ? refusal : null;
  if (!missing && blocked && primary) {
    const name = hostLabel(blocked.host.id, hosts);
    const checked = blocked.host.agentsCheckedAt?.replace(/\.\d{3}Z$/, "Z");
    missing = {
      hostId: blocked.host.id,
      cli: blocked.cli,
      message:
        `${name.charAt(0).toUpperCase()}${name.slice(1)} has no ${blocked.cli} CLI` +
        `${checked ? `, last checked ${checked}` : ""}.`,
      retry: () => (primary.kind === "agent" ? sendAgent(primary) : sendRow(primary)),
    };
  }
  const havingIt = (missing ? hostOptions : [])
    .filter((o) => !o.disabled && o.value !== AUTO_VALUE)
    .map((o) => (o.value === OWN_HOST_VALUE ? target!.hostId : o.value))
    .filter((id) => hosts.find((h) => h.id === id)?.agents?.includes(missing!.cli));
  const hint =
    havingIt.length > 0
      ? `Choose a host that has it: ${havingIt.map((id) => hostLabel(id, hosts)).join(", ")}.`
      : primary && target?.placement === "auto" && foundOn.has(primary.id) && showHostChip
        ? "Choose Auto to run it on a host that has it."
        : undefined;

  // Back from the Add/Edit project view: focus the control that opened it.
  useEffect(() => {
    if (view.kind !== "launcher" || returnFocusRef.current === null) return;
    const selector =
      returnFocusRef.current === "menu" ? ".launcher-project-btn" : `[id="${ids}-project-select"]`;
    returnFocusRef.current = null;
    contentRef.current?.querySelector<HTMLElement>(selector)?.focus();
  }, [view, ids]);

  if (view.kind !== "launcher") {
    const back = () => setView({ kind: "launcher" });
    return (
      <LauncherProjectView
        view={view}
        onBack={back}
        onAdded={(id) => {
          returnFocusRef.current = "project";
          setProjectId(id);
        }}
      />
    );
  }

  return (
    <div ref={contentRef} className="session-launcher-content" onKeyDownCapture={onKeyDownCapture}>
      {!coarse && (
        <div className="session-launcher-filter">
          <SearchIcon size={15} strokeWidth={1.9} />
          <TextInput
            ref={filterRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onFilterKeyDown}
            placeholder="Filter agents, shells and scripts…"
            aria-label="Filter agents, shells and scripts"
          />
        </div>
      )}

      <section className="session-launcher-section" aria-labelledby={`${ids}-where`}>
        <h3 id={`${ids}-where`} className="session-launcher-heading">
          Where
        </h3>
        <div className="launcher-form">
          <div className="launcher-form-row">
            <label
              id={`${ids}-project`}
              htmlFor={`${ids}-project-select`}
              className="launcher-form-label"
            >
              Project
            </label>
            <LauncherProjectPicker
              projectId={projectId}
              onChange={setProjectId}
              coarse={coarse}
              labelId={`${ids}-project`}
              onAddProject={() => {
                returnFocusRef.current = "project";
                setView({ kind: "add" });
              }}
              onEditProject={(id) => {
                returnFocusRef.current = "menu";
                setView({ kind: "edit", projectId: id });
              }}
            />
          </div>
          {phone && (
            <LauncherWorkspaceRow
              id={`${ids}-workspace`}
              workspaceId={workspaceId}
              onChange={setChosenWorkspaceId}
            />
          )}
          {showHostChip && target && (
            <div className="launcher-form-row">
              <label htmlFor={`${ids}-host`} className="launcher-form-label">
                Host
              </label>
              <div className="launcher-form-control launcher-form-stack">
                <Dropdown
                  id={`${ids}-host`}
                  className="launcher-form-fill"
                  ariaLabel="Host"
                  value={
                    hostChoice === null || hostChoice === target.hostId
                      ? OWN_HOST_VALUE
                      : hostChoice
                  }
                  onChange={onHostChange}
                  options={hostOptions}
                />
                {hostChoice === AUTO_VALUE && (
                  <span className="session-launcher-hint">
                    {autoPreview
                      ? describeAutoPreview(autoPreview, hosts)
                      : "Auto picks the host when you launch."}
                  </span>
                )}
              </div>
            </div>
          )}
          {target && (
            <div className="launcher-form-row">
              <span id={`${ids}-worktree`} className="launcher-form-label">
                Worktree
              </span>
              <LauncherWorktreeRow
                projectId={target.id}
                labelId={`${ids}-worktree`}
                enabled={launchTarget.worktreeEnabled}
                onEnabledChange={launchTarget.setWorktreeEnabled}
                baseRef={launchTarget.worktreeBaseRef}
                onBaseRefChange={launchTarget.setWorktreeBaseRef}
                baseOnPlacedHost={launchTarget.placedElsewhere}
                coarse={coarse}
              />
            </div>
          )}
        </div>
      </section>

      {target && !loaded && (
        <div className="session-launcher-hint" role="status">
          Loading launchers…
        </div>
      )}

      {target && loaded && (
        <>
          <section className="session-launcher-section" aria-labelledby={`${ids}-agents`}>
            <h3 id={`${ids}-agents`} className="session-launcher-heading">
              Agent
            </h3>
            {visibleAgents.length === 0 ? (
              <div className="session-launcher-hint">
                {agents.length === 0 ? "No agents found for this project." : "No agent matches."}
              </div>
            ) : (
              <div
                ref={tilesRef}
                role="radiogroup"
                aria-labelledby={`${ids}-agents`}
                className="session-launcher-tiles"
              >
                {visibleAgents.map((agent, index) => {
                  const isSelected = agent.id === selected?.id;
                  const skips = skipAgentIds.has(normalizeAgentId(agent.id));
                  const logo = resolveLauncherLogo(agent, theme);
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      // Roving tabindex: one Tab stop for the group.
                      tabIndex={isSelected ? 0 : -1}
                      data-launcher-id={agent.id}
                      className={`session-launcher-tile${isSelected ? " on" : ""}`}
                      onClick={() => selectAgent(agent.id)}
                      onDoubleClick={() => launchAgent(agent)}
                      onKeyDown={(e) => onTileKeyDown(e, index)}
                    >
                      <span className="session-launcher-tile-icon" aria-hidden="true">
                        {logo ? <img src={logo} alt="" width={20} height={20} /> : "✳"}
                      </span>
                      <span className="session-launcher-tile-name">{agent.title}</span>
                      {foundOn.has(agent.id) && (
                        <span className="session-launcher-tile-where">
                          on {foundOn.get(agent.id)}
                        </span>
                      )}
                      {skips && (
                        <span className="session-launcher-tile-flag">
                          <span aria-hidden="true">⚠</span>
                          <span className="visually-hidden">
                            , skips permission prompts by settings
                          </span>
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {pickedRow && commandOffersModel(pickedRow.command) ? (
            <section className="session-launcher-section" aria-labelledby={`${ids}-options`}>
              <h3 id={`${ids}-options`} className="session-launcher-heading">
                Options
              </h3>
              <RowOptions title={pickedRow.title} idPrefix={ids} model={model} />
            </section>
          ) : (
            selected &&
            !pickedRow && (
              <section className="session-launcher-section" aria-labelledby={`${ids}-options`}>
                <h3 id={`${ids}-options`} className="session-launcher-heading">
                  Options
                </h3>
                <AgentOptions
                  agentTitle={selected.title}
                  idPrefix={ids}
                  model={model}
                  skipValue={skipValue}
                  skipSetting={skipSetting}
                  overridden={skipOverrideValue !== null}
                  onSkipChange={(value) => setSkipOverride({ agentId: selected.id, value })}
                />
              </section>
            )
          )}

          <section className="session-launcher-section" aria-labelledby={`${ids}-rows`}>
            <h3 id={`${ids}-rows`} className="session-launcher-heading">
              Shells and scripts
            </h3>
            {rows.length === 0 ? (
              <div className="session-launcher-hint">
                {query.trim() ? "No shell or script matches." : "None for this project."}
              </div>
            ) : (
              <div ref={rowsRef} className="session-launcher-rows">
                {rows.map((row, index) => (
                  <button
                    key={row.id}
                    type="button"
                    data-launcher-row
                    className={`session-launcher-row${row.id === pickedRow?.id ? " on" : ""}`}
                    aria-current={row.id === pickedRow?.id || undefined}
                    onClick={() => clickRow(row)}
                    onKeyDown={(e) => onRowKeyDown(e, index)}
                  >
                    <span className="session-launcher-row-icon" aria-hidden="true">
                      ›
                    </span>
                    <span className="session-launcher-row-text">
                      <span className="session-launcher-row-title">{row.title}</span>
                      {row.command !== row.title && (
                        <span className="session-launcher-row-sub">{row.command}</span>
                      )}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {missing && (
        <MissingCliNotice
          key={`${missing.hostId}:${missing.cli}:${primary?.id}`}
          hostId={missing.hostId}
          hostName={hostLabel(missing.hostId, hosts)}
          cli={missing.cli}
          message={missing.message}
          hint={hint}
          onFound={missing.retry}
        />
      )}
      {launchError && (
        <div className="session-launcher-error" role="alert">
          {launchError}
        </div>
      )}

      <div className="session-launcher-footer">
        {!coarse && (
          <span className="session-launcher-keys" aria-hidden="true">
            <span className="kbd">↑↓←→</span> move · type to filter · <span className="kbd">↵</span>{" "}
            launch
          </span>
        )}
        <button
          ref={launchButtonRef}
          type="button"
          className="sb-btn sb-btn--primary session-launcher-launch"
          // `aria-disabled`, not `disabled`, while a launch is in flight: a
          // disabled button drops focus out of the dialog, and a failed launch
          // would leave Tab and Escape with nothing to act on.
          disabled={!primary || blocked !== null}
          aria-disabled={launching || undefined}
          onClick={() => {
            if (!launching) launchPrimary();
          }}
        >
          {launching ? "Launching…" : primary ? `Launch ${primary.title}` : "Launch"}
        </button>
      </div>
    </div>
  );
}

function ModelRow({ model }: { model: ReturnType<typeof useLaunchModel> }) {
  return (
    <div className="launcher-form-row">
      <span className="launcher-form-label" aria-hidden="true">
        Model
      </span>
      <div className="launcher-form-control">
        <ModelSelect
          ariaLabel="Model for this session"
          value={model.value}
          options={model.catalog.options}
          defaultLabel={model.defaultLabel}
          allowCustom={model.catalog.allowCustom}
          onChange={model.setValue}
          stretch
        />
      </div>
    </div>
  );
}

// A picked shell or script whose command runs an agent: the Model choice only
// (skip-permissions never applies to a non-agent launcher).
function RowOptions({
  title,
  idPrefix,
  model,
}: {
  title: string;
  idPrefix: string;
  model: ReturnType<typeof useLaunchModel>;
}) {
  return (
    <div
      className="launcher-form session-launcher-options"
      role="group"
      aria-labelledby={`${idPrefix}-options-for`}
    >
      <span id={`${idPrefix}-options-for`} className="visually-hidden">
        Options for {title}
      </span>
      <span className="visually-hidden" role="status" aria-live="polite">
        {title} selected.
      </span>
      {model.show && <ModelRow model={model} />}
    </div>
  );
}

// The selected agent's options, in place under the tiles: its model and the
// per-launch skip-permissions override. No hover anywhere: everything is
// shown for the selection, on every pointer.
function AgentOptions({
  agentTitle,
  idPrefix,
  model,
  skipValue,
  skipSetting,
  overridden,
  onSkipChange,
}: {
  agentTitle: string;
  idPrefix: string;
  model: ReturnType<typeof useLaunchModel>;
  skipValue: boolean;
  skipSetting: boolean;
  overridden: boolean;
  onSkipChange: (value: boolean) => void;
}) {
  const skipHint = overridden
    ? `For this session only (${skipSetting ? "on" : "off"} in settings)`
    : `${skipSetting ? "On" : "Off"} in settings for ${agentTitle}`;
  return (
    <div
      className="launcher-form session-launcher-options"
      role="group"
      aria-labelledby={`${idPrefix}-options-for`}
    >
      <span id={`${idPrefix}-options-for`} className="visually-hidden">
        Options for {agentTitle}
      </span>
      {/* Announces a selection change: the region's contents swap in place,
          which a screen reader would otherwise not notice. */}
      <span className="visually-hidden" role="status" aria-live="polite">
        {agentTitle} selected. Skip permission prompts {skipValue ? "on" : "off"}.
      </span>
      {model.show && <ModelRow model={model} />}
      {/* A form row like Worktree: the switch at the start of the control
          column, its short text and the hint after it, wrapping inside the
          column. The switch keeps its full accessible name. */}
      <div className="launcher-form-row launcher-form-switch-row">
        <span className="launcher-form-label" aria-hidden="true">
          Permissions
        </span>
        <div className="launcher-form-control launcher-form-switch-control">
          <button
            type="button"
            role="switch"
            aria-checked={skipValue}
            aria-label="Skip permissions (no permission prompts)"
            aria-describedby={`${idPrefix}-skip-hint`}
            className={`settings-toggle session-launcher-switch${skipValue ? " on" : ""}`}
            onClick={() => onSkipChange(!skipValue)}
          >
            <span className="settings-toggle-knob" />
          </button>
          <span className="launcher-form-switch-text">
            <span aria-hidden="true">Skip permissions</span>{" "}
            <span id={`${idPrefix}-skip-hint`} className="session-launcher-hint launcher-form-hint">
              {skipHint}
            </span>
          </span>
        </div>
      </div>
    </div>
  );
}

// Open existing (touch only): the sessions by project, the project named
// under each title — the phone picker's own data (lib/mobileSessionPicker.ts).
function OpenExistingList({
  panels,
  onOpen,
  onEmptied,
}: {
  panels: PickerPanel[];
  onOpen: (session: Session) => void;
  // A kill emptied the list: focus has no next row to go to.
  onEmptied: () => void;
}) {
  const input = useDashboardStore(
    useShallow((s) => ({
      sessions: s.sessions,
      projects: s.projects,
      tasks: s.tasks,
      events: s.events,
      lastSeenSeq: s.lastSeenSeq,
      dismissedEventKeys: s.dismissedEventKeys,
      mutedSessionIds: s.mutedSessionIds,
      hideEndedSessions: s.hideEndedSessions,
      showTaskSessions: s.showTaskSessions,
      workspaces: s.workspaces,
      activeWorkspaceId: s.activeWorkspaceId,
      titleContexts: selectSessionTitleContexts(s),
      confirmBeforeKill: s.settings.sessions.confirmBeforeKill,
    })),
  );
  const { onSessionEnded } = useContext(LauncherProjectActionsContext);
  const taskSessionIds = useMemo(
    () => collectTaskSessionIds(input.tasks, input.sessions),
    [input.tasks, input.sessions],
  );
  // Project sections only, deliberately. "Needs you" repeats rows that are
  // already under their project; "Open panes" is mostly panes that are not
  // sessions (git, browser, devices), which this tab is not for. The one
  // session that lives only there — an open pane whose project has been
  // removed — is still reachable from the phone's session switcher.
  const sections = useMemo(
    () =>
      buildPickerSections({ ...input, panels, taskSessionIds }).filter(
        (section) => section.kind === "project",
      ),
    [input, panels, taskSessionIds],
  );
  const listRef = useRef<HTMLDivElement>(null);
  const sessionIds = useMemo(
    () => sections.flatMap((s) => s.rows.flatMap((r) => (r.session ? [r.session.id] : []))),
    [sections],
  );
  const expectRemoval = useFocusAfterKill(listRef, sessionIds, onEmptied);
  const menuItems = (session: Session): KebabMenuItem[] => [
    // `opensOverlay`: opening closes the launcher, so focus must not return here.
    { key: "open", label: "Open", opensOverlay: true, onClick: () => onOpen(session) },
    ...sessionKillItems(session, {
      sessions: input.sessions,
      confirmBeforeKill: input.confirmBeforeKill,
      onSessionEnded,
    }).map((item) => ({
      ...item,
      onClick: () => {
        expectRemoval(session.id);
        item.onClick();
      },
    })),
  ];
  if (sections.length === 0) {
    return <p className="session-launcher-hint session-launcher-empty">No sessions yet.</p>;
  }
  return (
    <div ref={listRef} className="session-launcher-existing-list">
      {sections.map((section) => (
        <SessionGroup key={section.key} label={section.label}>
          {section.rows.map((row) =>
            row.session ? (
              <li key={row.key} className="session-launcher-item" data-session-row={row.session.id}>
                <button
                  type="button"
                  className="session-launcher-row"
                  onClick={() => onOpen(row.session!)}
                >
                  <span
                    className="mobile-session-dot"
                    style={{ background: sessionDotColor(row.session) }}
                    aria-hidden="true"
                  />
                  <span className="session-launcher-row-text">
                    <span className="session-launcher-row-title">{row.title}</span>
                    <span className="session-launcher-row-sub">{section.label}</span>
                  </span>
                  <span className="visually-hidden">, {sessionStatusWords(row.session)}</span>
                  {row.panelId && <span className="session-launcher-row-badge">open</span>}
                </button>
                <KebabMenu
                  items={menuItems(row.session)}
                  title={`Actions for ${row.title}`}
                  triggerClassName="mobile-tab-btn session-row-menu"
                  menuPlacement="auto"
                  sheet={{ title: row.title, closeLabel: "Close session actions" }}
                />
              </li>
            ) : null,
          )}
        </SessionGroup>
      ))}
    </div>
  );
}

function SessionGroup({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="session-launcher-section" aria-labelledby={id}>
      <h3 id={id} className="session-launcher-heading">
        {label}
      </h3>
      <ul className="session-launcher-rows">{children}</ul>
    </section>
  );
}
