import type { Session } from "../api/index.js";
import { formatStatusLabel, STATUS_PRESENTATION } from "../sessionStatus.js";

// The status dot the phone session picker and the launcher's "Open existing"
// list draw on a session row, and the words that say the same thing to a
// screen reader.
export function sessionDotColor(session: Session | undefined): string {
  if (session?.attention) return "var(--ring)";
  if (session?.activity === "working") return "var(--g)";
  return "var(--dim)";
}

export function sessionStatusWords(session: Session): string {
  if (session.status !== "active") return session.status === "killed" ? "ended" : "exited";
  const presentation = STATUS_PRESENTATION[session.sessionStatus];
  return presentation
    ? formatStatusLabel(presentation, session.sessionStatusDetail, "compact")
    : session.status;
}
