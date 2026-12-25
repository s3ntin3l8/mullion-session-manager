import { useEffect, useMemo, useRef, useState } from "react";
import type { DockviewApi, IDockviewPanel } from "dockview";
import { useDashboardStore } from "./store/index.js";
import { selectSessionTitleContexts } from "./lib/sessionDisplay.js";
import { PaneActionsMenu } from "./PaneActionsMenu.js";
import { MobileSessionSwitcher } from "./MobileSessionSwitcher.js";
import type {
  MobileSessionItem,
  MobileSessionRow,
  MobileSessionSection,
} from "./MobileSessionSwitcher.js";
import type { Session } from "./api/index.js";
import { buildPickerSections } from "./lib/mobileSessionPicker.js";
import { collectTaskSessionIds } from "./boardLanes.js";
import { sessionUnreadCount } from "./eventDescriptions.js";
import type { TerminalPaneParams } from "./TerminalPane.js";
import { focusPanelForTier, panelSessionId } from "./panelUtils.js";
import { resolveAgentLogo } from "./cliLogos.js";
import { describeError } from "./lib/describeError.js";
import { requestClosePanel } from "./lib/fileDrafts.js";
import { sessionDotColor } from "./lib/sessionDot.js";
import { KebabMenu } from "./ui/KebabMenu.js";
import { sessionKillItems } from "./sessionKillItems.js";

// The phone's glue between App's dockview panels and MobileSessionSwitcher
// (which App renders into the toolbar in place of the old `.mobile-tabs`
// strip). The sheet is a UNIVERSAL picker — every session the sidebar would
// list, grouped by project (lib/mobileSessionPicker.ts), whichever workspace
// it lives in; workspaces themselves don't exist on phone. Selecting an open
// row activates + maximizes its panel (phone shows one maximized group at a
// time); selecting one that isn't open goes through onOpenSession, which
// opens it or switches to the workspace that already holds it. The trigger's
// `n/N` and swipe still cycle only the open panes. Also owns the inline rename — PaneActionsMenu can't host
// the rename UI itself (see its own comment), so each host of the menu owns
// an equivalent inline swap, same as PaneTab.tsx's renaming/draftName pair.
export function MobileSessionBar({
  panels,
  activePanelId,
  dockviewApi,
  onNewSession,
  onOpenSession,
  onSelectWorkspace,
}: {
  // Tiled panels only: maximizeGroup on a floating panel throws.
  panels: IDockviewPanel[];
  activePanelId: string | null;
  dockviewApi: DockviewApi | null;
  onNewSession: () => void;
  // App's usePanelOpener onOpenSession: opens the session's panel, or
  // switches to the workspace that already has it.
  onOpenSession: (session: Session) => void;
  // Issue #1882 — switch workspace without opening the session, from the row
  // that names the workspace.
  onSelectWorkspace?: (workspaceId: number) => void;
}) {
  const sessions = useDashboardStore((s) => s.sessions);
  const projects = useDashboardStore((s) => s.projects);
  const tasks = useDashboardStore((s) => s.tasks);
  const hideEndedSessions = useDashboardStore((s) => s.hideEndedSessions);
  const showTaskSessions = useDashboardStore((s) => s.showTaskSessions);
  const mutedSessionIds = useDashboardStore((s) => s.mutedSessionIds);
  const events = useDashboardStore((s) => s.events);
  const lastSeenSeq = useDashboardStore((s) => s.lastSeenSeq);
  const dismissedEventKeys = useDashboardStore((s) => s.dismissedEventKeys);
  const theme = useDashboardStore((s) => s.theme);
  const confirmBeforeKill = useDashboardStore((s) => s.settings.sessions.confirmBeforeKill);
  // Issue #1882 — the workspaces whose saved layouts hold the sessions, so a
  // row can name the one its session lives in.
  const workspaces = useDashboardStore((s) => s.workspaces);
  const activeWorkspaceId = useDashboardStore((s) => s.activeWorkspaceId);
  const taskSessionIds = useMemo(() => collectTaskSessionIds(tasks, sessions), [tasks, sessions]);

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);

  // Focus the rename input the moment it opens — an explicit transition, not
  // a bare mount effect (same shape as TerminalPane.tsx's find-bar focus).
  useEffect(() => {
    if (renamingId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingId]);

  // Something other than the user (the auto-focus-on-attention effect in
  // App.tsx) can move the active panel mid-rename. Cancel rather than commit:
  // silently persisting a half-typed name off an external focus steal would
  // be a worse surprise than losing the in-progress edit.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRenamingId((current) => (current !== null && current !== activePanelId ? null : current));
  }, [activePanelId]);

  const titleContexts = useDashboardStore(selectSessionTitleContexts);
  const pickerSections = useMemo(
    () =>
      buildPickerSections({
        sessions,
        projects,
        panels: panels.map((panel) => ({
          id: panel.id,
          title: panel.title ?? "",
          sessionId: panelSessionId(panel),
        })),
        events,
        lastSeenSeq,
        dismissedEventKeys,
        mutedSessionIds,
        hideEndedSessions,
        showTaskSessions,
        taskSessionIds,
        workspaces,
        activeWorkspaceId,
        titleContexts,
      }),
    [
      sessions,
      projects,
      panels,
      events,
      lastSeenSeq,
      dismissedEventKeys,
      mutedSessionIds,
      hideEndedSessions,
      showTaskSessions,
      taskSessionIds,
      workspaces,
      activeWorkspaceId,
      titleContexts,
    ],
  );

  const sections: MobileSessionSection[] = pickerSections.map((section) => ({
    key: section.key,
    label: section.label,
    kind: section.kind,
    rows: section.rows.map((row): MobileSessionRow => ({
      key: row.key,
      panelId: row.panelId,
      sessionId: row.session?.id ?? null,
      title: row.title,
      dotColor: sessionDotColor(row.session ?? undefined),
      agentLogo: row.session ? resolveAgentLogo(row.session.command, theme) : null,
      unreadCount: row.unreadCount,
      needsYou: row.needsYou,
      workspace: row.workspace,
      projectName: row.projectName,
      searchFields: row.searchFields,
      spawnedBy: row.spawnedBy ?? null,
    })),
  }));

  // Unread everywhere but the active session — every distinct row once (the
  // "Needs you" pin repeats rows, so it's skipped).
  const activeSessionId = (() => {
    const panel = activePanelId ? panels.find((p) => p.id === activePanelId) : undefined;
    return panel ? panelSessionId(panel) : undefined;
  })();
  const unreadElsewhere = pickerSections.reduce(
    (sum, section) =>
      section.kind === "needs-you"
        ? sum
        : sum +
          section.rows.reduce(
            (rowSum, row) =>
              row.session?.id === activeSessionId ? rowSum : rowSum + row.unreadCount,
            0,
          ),
    0,
  );

  // The open panes, in dockview order — the trigger's `n/N` and swipe domain.
  const items: MobileSessionItem[] = panels.map((panel) => {
    const sessionId = panelSessionId(panel);
    const session = sessions.find((s) => s.id === sessionId);
    return {
      id: panel.id,
      title: panel.title ?? "",
      dotColor: sessionDotColor(session),
      agentLogo: session ? resolveAgentLogo(session.command, theme) : null,
      unreadCount:
        sessionId === undefined
          ? 0
          : sessionUnreadCount(
              sessionId,
              events[sessionId],
              lastSeenSeq[sessionId] ?? 0,
              dismissedEventKeys,
              mutedSessionIds.includes(sessionId),
            ),
    };
  });

  const findPanel = (id: string) => panels.find((panel) => panel.id === id);
  const activePanel = activePanelId ? findPanel(activePanelId) : undefined;

  const selectPanel = (id: string) => {
    const panel = findPanel(id);
    if (!panel) return;
    // The phone shows one maximized group at a time.
    if (dockviewApi) focusPanelForTier(dockviewApi, panel, "phone");
    else panel.api.setActive();
  };

  const commitRename = () => {
    const panel = renamingId ? findPanel(renamingId) : undefined;
    const value = draftName.trim();
    setRenamingId(null);
    if (!panel || !value) return;
    const sessionId = panelSessionId(panel);
    if (sessionId === undefined) return;
    // The title is set optimistically, before the server has accepted the
    // rename, so a rejected rename has to put it back — the store's own
    // rollback restores the session's name in the list, but the dockview
    // panel title is this component's.
    const previousTitle = panel.title ?? "";
    panel.api.setTitle(value);
    void useDashboardStore
      .getState()
      .renameSession(sessionId, value)
      .catch((err) => {
        panel.api.setTitle(previousTitle);
        useDashboardStore
          .getState()
          .reportError("Could not rename the session.", describeError(err));
      });
  };

  return (
    <MobileSessionSwitcher
      items={items}
      sections={sections}
      // Issue #1882 — the phone has no workspace switcher, so its rows have
      // to say where a session lives.
      showWorkspaceChip
      onSelectWorkspace={onSelectWorkspace}
      unreadElsewhere={unreadElsewhere}
      activeId={activePanelId}
      onSelect={selectPanel}
      onSelectRow={(row) => {
        if (row.panelId) {
          selectPanel(row.panelId);
          return;
        }
        const session = pickerSections
          .flatMap((section) => section.rows)
          .find((r) => r.key === row.key)?.session;
        if (session) onOpenSession(session);
      }}
      onSelectSpawnParent={(sessionId) => {
        const parent = sessions.find((s) => s.id === sessionId);
        if (parent) onOpenSession(parent);
      }}
      onClose={(id) => {
        const panel = findPanel(id);
        if (panel) requestClosePanel(panel.api);
      }}
      onNewSession={onNewSession}
      renderActiveActions={() =>
        activePanel && dockviewApi ? (
          <PaneActionsMenu
            api={activePanel.api}
            params={activePanel.params as TerminalPaneParams | undefined}
            containerApi={dockviewApi}
            onRename={() => {
              setDraftName(activePanel.title ?? "");
              setRenamingId(activePanel.id);
            }}
            triggerClassName="mobile-tab-btn"
          />
        ) : null
      }
      renderRowActions={(row, open, beforeKill) => {
        const session = sessions.find((s) => s.id === row.sessionId);
        if (!session) return null;
        const kills = sessionKillItems(session, {
          sessions,
          confirmBeforeKill,
          // Closes the session's pane if one is open, as App's onSessionEnded does.
          onSessionEnded: (ended) => dockviewApi?.getPanel(`session-${ended.id}`)?.api.close(),
        }).map((item) => ({
          ...item,
          onClick: () => {
            beforeKill();
            item.onClick();
          },
        }));
        return (
          <KebabMenu
            items={[{ key: "open", label: "Open", opensOverlay: true, onClick: open }, ...kills]}
            title={`Actions for ${row.title}`}
            triggerClassName="mobile-tab-btn session-row-menu"
            menuPlacement="auto"
            sheet={{ title: row.title, closeLabel: "Close session actions" }}
          />
        );
      }}
      renamingId={renamingId}
      renameDraft={draftName}
      renameInputRef={renameInputRef}
      onRenameDraftChange={setDraftName}
      onRenameCommit={commitRename}
      onRenameCancel={() => setRenamingId(null)}
    />
  );
}
