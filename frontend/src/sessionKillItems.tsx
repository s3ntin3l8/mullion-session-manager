import type { Session } from "./api/index.js";
import { describeError } from "./lib/describeError.js";
import { liveChildCount } from "./sidebarHierarchy.js";
import { useDashboardStore } from "./store/index.js";
import type { KebabMenuItem } from "./ui/KebabMenu.js";
import { KillIcon } from "./ui/icons.js";

// The kill items of a session's menu, for the lists that have no session row or
// pane header to carry them: the launcher's "Open existing", the rail's
// long-press menu and the phone's session picker. Same rules as
// PaneActionsMenu.

export interface SessionKillContext {
  /** Every session: running children are counted over all of them. */
  sessions: Session[];
  confirmBeforeKill: boolean;
  /** Closes the session's pane, if one is open. Runs only after a successful kill. */
  onSessionEnded: (session: Session) => void;
}

function kill(session: Session, cascade: "kill" | undefined, ctx: SessionKillContext) {
  const { deleteSession } = useDashboardStore.getState();
  // No second argument for the plain kill: the server's default (detach).
  void (cascade ? deleteSession(session.id, cascade) : deleteSession(session.id)).then(
    () => ctx.onSessionEnded(session),
    (err: unknown) => {
      console.error("Failed to kill session", session.id, err);
      useDashboardStore.getState().reportError("Could not kill the session.", describeError(err));
    },
  );
}

export function sessionKillItems(session: Session, ctx: SessionKillContext): KebabMenuItem[] {
  if (session.status === "killed" || session.status === "exited") return [];
  const children = liveChildCount(ctx.sessions, session.id);
  const childWord = children === 1 ? "child" : "children";
  // Running children always need the second tap, whatever the setting says.
  const confirm = ctx.confirmBeforeKill || children > 0;
  // The session id is part of each key, so an armed item can never carry over
  // to another session's item.
  const items: KebabMenuItem[] = [
    {
      key: `kill-${session.id}`,
      label:
        children > 0
          ? `Kill this session only (${children} ${childWord} ${children === 1 ? "keeps" : "keep"} running)`
          : "Kill session",
      armLabel: "Click again to kill",
      icon: <KillIcon size={14} />,
      danger: true,
      confirm,
      onClick: () => kill(session, undefined, ctx),
    },
  ];
  if (children > 0) {
    items.push({
      key: `kill-all-${session.id}`,
      label: `Kill with ${children} ${childWord}`,
      armLabel: "Click again to kill all",
      icon: <KillIcon size={14} />,
      danger: true,
      confirm,
      onClick: () => kill(session, "kill", ctx),
    });
  }
  return items;
}
