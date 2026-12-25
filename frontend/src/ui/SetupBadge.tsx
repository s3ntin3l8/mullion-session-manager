import { useEffect, useState } from "react";
import { api, ApiError } from "../api/index.js";
import type { SetupStatus } from "../api/index.js";
import { Modal } from "./Modal.js";
import { Presence } from "./Presence.js";
import { ThemedPortal } from "./ThemedPortal.js";

// Issue #2245 — the badge a session (its tab) and its task card show while the
// project's setup recipe runs in the session's fresh worktree, and after it.
// Clicking it opens the recipe's log. A failed or timed-out recipe never
// blocks the session; this is only the flag that says so.
const LABELS: Record<SetupStatus, string> = {
  running: "installing dependencies",
  ok: "dependencies ok",
  failed: "dependency install failed",
  timeout: "dependency install timed out",
};

const UNBLOCKED_NOTE = "The agent keeps running and can install them itself.";

function noteFor(status: SetupStatus): string | null {
  return status === "failed" || status === "timeout" ? UNBLOCKED_NOTE : null;
}

export function SetupBadgeLabel({ status }: { status: SetupStatus }) {
  return LABELS[status];
}

export function SetupBadge({
  sessionId,
  status,
}: {
  sessionId: number;
  status: SetupStatus | null | undefined;
}) {
  const [open, setOpen] = useState(false);
  if (!status) return null;
  const note = noteFor(status);
  return (
    <>
      <button
        type="button"
        className={`setup-badge setup-badge-${status}`}
        title={`${LABELS[status]} — view the log${note ? `. ${note}` : ""}`}
        aria-label={`${LABELS[status]}, view the setup log`}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(true);
        }}
      >
        {LABELS[status]}
      </button>
      {/* Portal the modal to document.body so a clipped/hidden tab-strip
          overlay wrapper (e.g. .pane-tab-setup-portal) or dockview's stacking
          context never hides or traps the open dialog. */}
      <Presence when={open}>
        <ThemedPortal>
          <span onClick={(e) => e.stopPropagation()}>
            <SetupLogModal sessionId={sessionId} status={status} onClose={() => setOpen(false)} />
          </span>
        </ThemedPortal>
      </Presence>
    </>
  );
}

function SetupLogModal({
  sessionId,
  status,
  onClose,
}: {
  sessionId: number;
  status: SetupStatus;
  onClose: () => void;
}) {
  const [log, setLog] = useState<{ content: string; truncated: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .getSessionSetupLog(sessionId)
      .then((value) => {
        if (!cancelled) setLog(value);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(
          err instanceof ApiError && err.statusCode === 404
            ? "No log yet — the recipe has not written any output."
            : "Couldn't load the setup log.",
        );
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, status]);
  return (
    <Modal title="Setup log" subtitle={LABELS[status]} onClose={onClose}>
      {noteFor(status) && <div>{noteFor(status)}</div>}
      {error ? (
        <div>{error}</div>
      ) : log === null ? (
        <div>Loading…</div>
      ) : (
        <>
          {log.truncated && <div>Showing the end of the log.</div>}
          <pre className="setup-log">{log.content || "(empty)"}</pre>
        </>
      )}
    </Modal>
  );
}
