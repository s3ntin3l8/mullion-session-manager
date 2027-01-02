import type { Session } from "./api/index.js";
import { describeError } from "./lib/describeError.js";
import { useDashboardStore } from "./store/index.js";
import { UnlinkIcon } from "./ui/icons.js";

/**
 * The menu item that ends the link between a parent and its children without
 * ending a session: a child lets go of its parent, a parent of all its running
 * children. Null for a session with neither, and for a Task Master session's
 * family, which the server refuses to split.
 */
export function sessionDetachItem(session: Session, sessions: Session[]) {
  const isChild = session.parentSessionId !== null;
  const parent = isChild ? sessions.find((s) => s.id === session.parentSessionId) : session;
  const children = isChild
    ? [session]
    : sessions.filter((s) => s.parentSessionId === session.id && s.status === "active");
  if (session.status !== "active" || children.length === 0 || parent?.taskId != null) return null;
  return {
    key: `detach-${session.id}`,
    label: isChild
      ? "Detach from parent"
      : `Detach ${children.length} ${children.length === 1 ? "child" : "children"}`,
    title: isChild
      ? "Keeps running as a session of its own, and its parent no longer hears from it"
      : "They keep running as sessions of their own, and this one no longer hears from them",
    icon: <UnlinkIcon size={14} style={{ color: "var(--muted)" }} />,
    onClick: () => {
      const { detachSessions, reportError } = useDashboardStore.getState();
      detachSessions(children.map((s) => s.id)).catch((err: unknown) =>
        reportError("Could not detach the session.", describeError(err)),
      );
    },
  };
}
