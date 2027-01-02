import { useState } from "react";
import type { Session } from "./api/index.js";
import { useDashboardStore } from "./store/index.js";
import { isInterrupted } from "./lib/interruptedSession.js";
import { describeError } from "./lib/describeError.js";
import { ConfirmButton } from "./ui/ConfirmButton.js";
import { RefreshIcon } from "./ui/icons.js";

/** Restores one session and opens the replacement. */
async function restoreAndOpen(id: number): Promise<void> {
  const store = useDashboardStore.getState();
  try {
    const restored = await store.restoreSession(id);
    store.requestOpenSession(restored.id);
    store.pushToast({
      message: restored.resumed
        ? "Session restored — the agent reopened its conversation."
        : "Session relaunched fresh — there was no conversation to reopen.",
    });
  } catch (err) {
    store.reportError("Could not restore the session.", describeError(err));
  }
}

/** The one Restore control: an icon on a sidebar row, with its label in a pane.
 * Without a saved conversation the agent starts empty, so that takes a second click. */
export function RestoreSessionButton({
  session,
  labelled = false,
}: {
  session: Session;
  labelled?: boolean;
}) {
  const [restoring, setRestoring] = useState(false);
  const resumes = session.restoreAgentSessionId != null;
  return (
    <ConfirmButton
      variant="neutral"
      compact={!labelled}
      className={labelled ? "terminal-status-retry" : undefined}
      skipConfirm={resumes}
      disabled={restoring}
      title={
        resumes ? "Restore session" : "Restore session: no saved conversation, it starts empty"
      }
      onConfirm={() => {
        setRestoring(true);
        void restoreAndOpen(session.id).finally(() => setRestoring(false));
      }}
    >
      <RefreshIcon size={labelled ? 13 : 11} />
      {labelled && (resumes ? "Restore session" : "Restore without conversation")}
    </ConfirmButton>
  );
}

const DISMISS_KEY = "mullion:interrupted-dismissed-at";

function readDismissedAt(): string {
  try {
    return localStorage.getItem(DISMISS_KEY) ?? "";
  } catch {
    return "";
  }
}

/** After a reboot: restores every session whose conversation can be reopened.
 * The others keep their own button, which warns first. */
export function InterruptedSessionsBanner() {
  const sessions = useDashboardStore((s) => s.sessions);
  const [dismissedAt, setDismissedAt] = useState(readDismissedAt);
  const [restoring, setRestoring] = useState(false);
  const interrupted = sessions.filter(isInterrupted);
  const resumable = interrupted.filter((s) => s.restoreAgentSessionId != null);
  const latest = interrupted.reduce(
    (max, s) => (s.interruptedAt! > max ? s.interruptedAt! : max),
    "",
  );
  if (resumable.length === 0 || (latest <= dismissedAt && !restoring)) return null;

  async function restoreAll() {
    setRestoring(true);
    const store = useDashboardStore.getState();
    const errors: string[] = [];
    // One at a time: each starts an agent on a host that has just booted.
    for (const { id, name } of resumable) {
      await store
        .restoreSession(id)
        .catch((err: unknown) => errors.push(`${name ?? `Session ${id}`}: ${describeError(err)}`));
    }
    setRestoring(false);
    if (errors.length > 0) {
      store.reportError(`Could not restore ${errors.length} of them.`, errors.join("; "));
    }
  }

  const empty = interrupted.length - resumable.length;
  return (
    <div className="workspace-load-banner" role="status">
      <RefreshIcon size={16} style={{ color: "var(--o)", flexShrink: 0 }} />
      <span className="backend-down-title">
        {interrupted.length} session{interrupted.length === 1 ? "" : "s"} interrupted by a reboot
      </span>
      {empty > 0 && (
        <span className="backend-down-subtext">{empty} without a saved conversation</span>
      )}
      <button
        className="workspace-load-retry"
        disabled={restoring}
        onClick={() => void restoreAll()}
      >
        {restoring ? "Restoring…" : `Restore ${resumable.length}`}
      </button>
      <button
        className="workspace-load-retry"
        disabled={restoring}
        onClick={() => {
          try {
            localStorage.setItem(DISMISS_KEY, latest);
          } catch {
            // The in-memory dismissal still applies when storage is blocked.
          }
          setDismissedAt(latest);
        }}
      >
        Dismiss
      </button>
    </div>
  );
}
