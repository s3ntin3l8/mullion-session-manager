import { useCallback, useEffect, useRef, useState } from "react";
import { api, type SubagentTranscriptEntry } from "../api/index.js";
import { useDashboardStore } from "../store/index.js";
import { themeClassName } from "../store/theme.js";
import { Modal } from "../ui/Modal.js";

// Issue #3997 — a read-only view of one subagent's conversation, opened from its
// chip. Pages come from GET /api/sessions/:id/subagents/:agentId/transcript
// (#3996). Every entry's text is rendered as a React text node, never as HTML
// (the transcript is whatever the subagent and its tools printed).
//
// Focus, Escape and the backdrop are Modal's: it traps focus while open and
// gives it back to the control that opened it when it closes.

const ROLE_LABEL: Record<SubagentTranscriptEntry["role"], string> = {
  user: "User",
  assistant: "Assistant",
  tool: "Tool",
};

type LoadState = "loading" | "ready" | "error";

interface SubagentTranscriptProps {
  sessionId: number;
  agentId: string;
  label: string;
  /** A running subagent keeps writing, so it gets a Refresh control. */
  live: boolean;
  onClose: () => void;
}

export function SubagentTranscript({
  sessionId,
  agentId,
  label,
  live,
  onClose,
}: SubagentTranscriptProps) {
  const theme = useDashboardStore((s) => s.theme);
  const [entries, setEntries] = useState<SubagentTranscriptEntry[]>([]);
  const [nextSeq, setNextSeq] = useState(0);
  const [more, setMore] = useState(false);
  const [state, setState] = useState<LoadState>("loading");
  const [error, setError] = useState("");
  // Set while a page beyond the first is in flight (load more / refresh), so the
  // entries already on screen stay put instead of flashing back to "Loading".
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<string | null>(null);
  // Only the newest request may write: a slow answer to a superseded one is dropped.
  const requestRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Callers flag what they are waiting on first (`start`), so the mount effect
  // below sets no state of its own: the initial state is already "loading".
  const load = useCallback(
    async (from: number) => {
      const request = ++requestRef.current;
      try {
        let afterSeq = from;
        let page = await api.getSubagentTranscript(sessionId, agentId, afterSeq);
        // A different file means the cursor was for another transcript (a resume or
        // a compaction): start over rather than splice two conversations together.
        if (afterSeq > 0 && fileRef.current !== null && page.file !== fileRef.current) {
          afterSeq = 0;
          page = await api.getSubagentTranscript(sessionId, agentId, 0);
        }
        if (!mountedRef.current || request !== requestRef.current) return;
        fileRef.current = page.file;
        const { entries: fresh } = page;
        setEntries((prev) => (afterSeq === 0 ? fresh : [...prev, ...fresh]));
        setNextSeq(page.nextSeq);
        setMore(page.more);
        setError("");
        setState("ready");
      } catch (err) {
        if (!mountedRef.current || request !== requestRef.current) return;
        setError(err instanceof Error ? err.message : "Could not read the conversation");
        // A failed follow-up keeps what was already read.
        if (from === 0) setState("error");
        else setState("ready");
      } finally {
        if (mountedRef.current && request === requestRef.current) setBusy(false);
      }
    },
    [sessionId, agentId],
  );

  useEffect(() => {
    // First page on mount; load() only sets state once the request settles.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load(0);
  }, [load]);

  const start = (from: number) => {
    if (from === 0) setState("loading");
    else setBusy(true);
    void load(from);
  };

  const failedFollowUp = state === "ready" && error !== "";

  return (
    <Modal
      onClose={onClose}
      title={`${label} — conversation`}
      ariaLabel={`${label} conversation`}
      // Portaled out of .cmux-root by the chip, so it carries the theme itself.
      backdropClassName={themeClassName(
        theme,
        "create-modal-backdrop subagent-transcript-backdrop",
      )}
      modalClassName="create-modal subagent-transcript-modal"
      bodyClassName="create-modal-body subagent-transcript-body"
      footer={
        <>
          {live && (
            <button
              type="button"
              className="create-modal-cancel"
              aria-disabled={busy || state === "loading"}
              onClick={
                busy || state === "loading"
                  ? undefined
                  : () => start(state === "ready" ? nextSeq : 0)
              }
            >
              Refresh
            </button>
          )}
          <button type="button" className="create-modal-submit" onClick={onClose}>
            Close
          </button>
        </>
      }
    >
      {state === "loading" && (
        <p className="subagent-transcript-status" role="status">
          Loading conversation…
        </p>
      )}
      {state === "error" && (
        <div className="subagent-transcript-status" role="alert">
          <p>{error}</p>
          <button type="button" className="create-modal-cancel" onClick={() => start(0)}>
            Try again
          </button>
        </div>
      )}
      {state === "ready" && entries.length === 0 && (
        <p className="subagent-transcript-status">
          {live ? "Nothing here yet." : "This conversation is empty."}
        </p>
      )}
      {entries.length > 0 && (
        <ol className="subagent-transcript-list">
          {entries.map((entry) => (
            <li key={entry.seq} className={`subagent-transcript-entry role-${entry.role}`}>
              <span className="subagent-transcript-role">
                {ROLE_LABEL[entry.role] ?? entry.role}
              </span>
              <pre className="subagent-transcript-text">{entry.text}</pre>
              {entry.truncated && <span className="subagent-transcript-cut">(shortened)</span>}
            </li>
          ))}
        </ol>
      )}
      {failedFollowUp && (
        <p className="subagent-transcript-status" role="alert">
          {error}
        </p>
      )}
      {state === "ready" && more && (
        <button
          type="button"
          className="create-modal-cancel subagent-transcript-more"
          aria-disabled={busy}
          onClick={busy ? undefined : () => start(nextSeq)}
        >
          {busy ? "Loading…" : "Load more"}
        </button>
      )}
    </Modal>
  );
}
