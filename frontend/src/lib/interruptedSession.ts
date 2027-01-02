import type { Session } from "../api/index.js";

/** Killed by a reboot of its host, so it offers a restore (docs/sessions.md). */
export function isInterrupted(session: Session): boolean {
  return session.status === "exited" && session.interruptedAt != null;
}
