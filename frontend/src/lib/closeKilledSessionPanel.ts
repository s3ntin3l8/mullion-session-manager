import type { DockviewApi } from "dockview-react";
import type { Session } from "../api/index.js";

/** The live end of a chain of restores (a replacement can be restored too). */
function successorOf(session: Session | undefined, sessions: Session[]): Session | undefined {
  const seen = new Set<number>();
  let current = session;
  while (current?.restoredAsSessionId != null && !seen.has(current.id)) {
    seen.add(current.id);
    const nextId = current.restoredAsSessionId;
    current = sessions.find((s) => s.id === nextId);
  }
  return current?.status === "killed" ? undefined : current;
}

/**
 * Closes a killed session's panel. If the session was restored, its
 * replacement takes over the pane, unless it already has one in this layout.
 */
export function closeKilledSessionPanel(
  api: DockviewApi,
  panelId: string,
  sessions: Session[],
): void {
  const panel = api.getPanel(panelId);
  if (!panel) return;
  const successor = successorOf(
    sessions.find((s) => `session-${s.id}` === panelId),
    sessions,
  );
  if (successor && !api.getPanel(`session-${successor.id}`)) {
    api.addPanel({
      id: `session-${successor.id}`,
      component: "terminal",
      tabComponent: "terminal",
      title: panel.title,
      params: { sessionId: successor.id },
      position: { referencePanel: panel, direction: "within" },
      inactive: !panel.api.isVisible,
    });
  }
  panel.api.close();
}
