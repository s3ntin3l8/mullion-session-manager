import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api/index.js";
import type { QueuedPrompt, Session } from "./api/index.js";
import { describeError } from "./lib/describeError.js";
import { countWaitingPrompts, setQueuedPromptCount } from "./lib/queuedPromptCounts.js";
import { formatDeadlineTime } from "./relativeTime.js";
import { Modal } from "./ui/Modal.js";
import { ClockIcon, MessageIcon, RenameIcon, TrashIcon, WarningTriangleIcon } from "./ui/icons.js";

function isWaiting(status: QueuedPrompt["status"]): boolean {
  return status === "queued" || status === "delivering";
}

function statusLabel(status: QueuedPrompt["status"]): string {
  switch (status) {
    case "queued":
      return "Queued";
    case "delivering":
      return "Delivering";
    case "delivered":
      return "Delivered";
    case "expired":
      return "Expired";
    case "refused":
      return "Refused";
    case "cancelled":
      return "Cancelled";
  }
}

export function QueuedPromptsModal({
  session,
  onClose,
}: {
  session: Session;
  onClose: () => void;
}) {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const editRef = useRef<HTMLTextAreaElement>(null);
  const editBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const focusAfterActionRef = useRef<
    { kind: "edit-btn"; id: string } | { kind: "composer" } | null
  >(null);
  const mutationSeqRef = useRef(0);
  const hasMutatedRef = useRef(false);
  const deletedIdsRef = useRef<Set<string>>(new Set());
  const updatedRowsRef = useRef<Map<string, QueuedPrompt>>(new Map());
  const [messages, setMessages] = useState<QueuedPrompt[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const canQueue = session.status === "active";

  const touchNow = useCallback(() => {
    setNow(Date.now());
  }, []);

  // Keep the shared session badge count in sync without calling external store
  // subscribers inside a React setState updater.
  useEffect(() => {
    if (loading && !hasMutatedRef.current) return;
    setQueuedPromptCount(session.id, countWaitingPrompts(messages));
  }, [session.id, messages, loading]);

  const reload = useCallback(() => {
    const seq = mutationSeqRef.current;
    void api
      .listQueuedPrompts(session.id)
      .then(({ messages: list }) => {
        if (seq !== mutationSeqRef.current) return;
        setMessages(list);
        setNow(Date.now());
        setError(null);
      })
      .catch((err: unknown) => {
        setError(describeError(err));
      })
      .finally(() => {
        setLoading(false);
      });
  }, [session.id]);

  useEffect(() => {
    let cancelled = false;
    const seq = mutationSeqRef.current;
    api
      .listQueuedPrompts(session.id)
      .then(({ messages: list }) => {
        if (cancelled) return;
        // If a mutation settled while this initial GET was in flight, filter
        // out locally deleted ids, keep locally edited rows, and merge server
        // rows with any locally added items rather than clobbering them or
        // resurrecting deletes.
        if (seq !== mutationSeqRef.current) {
          const filtered = list
            .filter((m) => !deletedIdsRef.current.has(m.id))
            .map((m) => updatedRowsRef.current.get(m.id) ?? m);
          setMessages((prev) => {
            const seen = new Set(filtered.map((m) => m.id));
            return [...filtered, ...prev.filter((m) => !seen.has(m.id))];
          });
        } else {
          setMessages(list);
        }
        setNow(Date.now());
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(describeError(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [session.id]);

  useEffect(() => {
    if (editingId) {
      editRef.current?.focus();
    }
  }, [editingId]);

  useEffect(() => {
    const target = focusAfterActionRef.current;
    if (!target) return;
    focusAfterActionRef.current = null;
    if (target.kind === "edit-btn") {
      const btn = editBtnRefs.current.get(target.id);
      if (btn) {
        btn.focus();
        return;
      }
    }
    const composer = composerRef.current;
    if (composer && !composer.disabled) {
      composer.focus();
      if (document.activeElement === composer) return;
    }
    closeBtnRef.current?.focus();
  }, [editingId, messages]);

  const submitPrompt = async () => {
    const text = draft.trim();
    if (!text || !canQueue || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const created = await api.queuePrompt(session.id, draft);
      mutationSeqRef.current += 1;
      hasMutatedRef.current = true;
      setDraft("");
      setMessages((prev) => (prev.some((m) => m.id === created.id) ? prev : [...prev, created]));
      touchNow();
      composerRef.current?.focus();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const beginEdit = (item: QueuedPrompt) => {
    setError(null);
    setEditingId(item.id);
    setEditDraft(item.text);
  };

  const cancelEdit = () => {
    focusAfterActionRef.current = editingId
      ? { kind: "edit-btn", id: editingId }
      : { kind: "composer" };
    setEditingId(null);
    setEditDraft("");
  };

  const saveEdit = async (item: QueuedPrompt) => {
    if (!editDraft.trim() || busyId !== null) return;
    setBusyId(item.id);
    setError(null);
    try {
      const updated = await api.updateQueuedPrompt(session.id, item.id, editDraft);
      mutationSeqRef.current += 1;
      hasMutatedRef.current = true;
      updatedRowsRef.current.set(updated.id, updated);
      focusAfterActionRef.current = { kind: "edit-btn", id: updated.id };
      setEditingId(null);
      setEditDraft("");
      setMessages((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
      touchNow();
    } catch (err) {
      setError(describeError(err));
      reload();
    } finally {
      setBusyId(null);
    }
  };

  const removeItem = async (item: QueuedPrompt) => {
    if (busyId !== null) return;
    setBusyId(item.id);
    setError(null);
    try {
      await api.deleteQueuedPrompt(session.id, item.id);
      mutationSeqRef.current += 1;
      hasMutatedRef.current = true;
      deletedIdsRef.current.add(item.id);
      updatedRowsRef.current.delete(item.id);
      focusAfterActionRef.current = { kind: "composer" };
      if (editingId === item.id) {
        setEditingId(null);
        setEditDraft("");
      }
      setMessages((prev) => prev.filter((m) => m.id !== item.id));
      touchNow();
    } catch (err) {
      setError(describeError(err));
      reload();
    } finally {
      setBusyId(null);
    }
  };

  const waiting = messages.filter((m) => isWaiting(m.status));
  const recent = messages.filter((m) => !isWaiting(m.status));

  return (
    <Modal
      onClose={onClose}
      icon={<MessageIcon size={16} />}
      title="Queue prompt"
      subtitle={
        canQueue
          ? "Sent as soon as this session is idle and ready."
          : "This session has ended — new prompts cannot be queued."
      }
      initialFocusRef={canQueue ? composerRef : closeBtnRef}
      modalClassName="create-modal queue-prompt-modal"
      footer={
        <>
          <span className="create-modal-footer-hint">Ctrl/⌘+Enter to queue</span>
          <button ref={closeBtnRef} type="button" className="create-modal-cancel" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className="create-modal-submit"
            disabled={!canQueue || submitting || draft.trim().length === 0}
            onClick={() => void submitPrompt()}
          >
            {submitting ? "Queueing…" : "Queue"}
          </button>
        </>
      }
    >
      <label className="create-modal-field">
        <span className="create-modal-field-label">Prompt</span>
        <textarea
          ref={composerRef}
          className="create-modal-textarea queue-prompt-textarea"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              void submitPrompt();
            }
          }}
          placeholder="Write a follow-up prompt…"
          rows={3}
          disabled={!canQueue || submitting}
        />
      </label>

      {error && (
        <div className="queue-prompt-error" role="alert">
          <WarningTriangleIcon size={14} />
          <span>{error}</span>
        </div>
      )}

      <div className="queue-prompt-section">
        <div className="queue-prompt-section-header">
          <span className="create-modal-field-label">Waiting</span>
          <span className="queue-prompt-count">{waiting.length}</span>
        </div>
        {loading && waiting.length === 0 ? (
          <p className="queue-prompt-empty">Loading…</p>
        ) : waiting.length === 0 ? (
          <p className="queue-prompt-empty">No prompts waiting.</p>
        ) : (
          <ul className="queue-prompt-list" aria-label="Waiting prompts">
            {waiting.map((item) => {
              const editing = editingId === item.id;
              const busy = busyId === item.id;
              const futureNotBefore =
                item.notBefore !== undefined && item.notBefore > now ? item.notBefore : null;
              return (
                <li key={item.id} className="queue-prompt-item">
                  <div className="queue-prompt-item-meta">
                    <span className={`queue-prompt-status queue-prompt-status--${item.status}`}>
                      {statusLabel(item.status)}
                    </span>
                    {item.source !== "human" && (
                      <span className="queue-prompt-source">{item.source}</span>
                    )}
                    {futureNotBefore !== null && (
                      <span
                        className="queue-prompt-not-before"
                        title={formatDeadlineTime(futureNotBefore, new Date(now))}
                      >
                        <ClockIcon size={11} />
                        <span>After {formatDeadlineTime(futureNotBefore, new Date(now))}</span>
                      </span>
                    )}
                    {item.status === "queued" && !editing && (
                      <span className="queue-prompt-item-actions">
                        <button
                          ref={(el) => {
                            if (el) editBtnRefs.current.set(item.id, el);
                            else editBtnRefs.current.delete(item.id);
                          }}
                          type="button"
                          className="queue-prompt-icon-btn"
                          aria-label="Edit prompt"
                          title="Edit"
                          disabled={busy}
                          onClick={() => beginEdit(item)}
                        >
                          <RenameIcon size={13} />
                        </button>
                        <button
                          type="button"
                          className="queue-prompt-icon-btn danger"
                          aria-label="Delete prompt"
                          title="Delete"
                          disabled={busy}
                          onClick={() => void removeItem(item)}
                        >
                          <TrashIcon size={13} />
                        </button>
                      </span>
                    )}
                  </div>
                  {editing ? (
                    <div className="queue-prompt-edit">
                      <textarea
                        ref={editRef}
                        className="create-modal-textarea queue-prompt-textarea"
                        aria-label="Edit queued prompt"
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            e.stopPropagation();
                            cancelEdit();
                          } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                            e.preventDefault();
                            void saveEdit(item);
                          }
                        }}
                        rows={3}
                        disabled={busy}
                      />
                      <div className="queue-prompt-edit-actions">
                        <button
                          type="button"
                          className="create-modal-cancel"
                          onClick={cancelEdit}
                          disabled={busy}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="create-modal-submit"
                          disabled={busy || editDraft.trim().length === 0}
                          onClick={() => void saveEdit(item)}
                        >
                          {busy ? "Saving…" : "Save"}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="queue-prompt-text">{item.text}</p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {recent.length > 0 && (
        <div className="queue-prompt-section">
          <div className="queue-prompt-section-header">
            <span className="create-modal-field-label">Recent</span>
            <span className="queue-prompt-count">{recent.length}</span>
          </div>
          <ul className="queue-prompt-list" aria-label="Recent prompts">
            {recent.map((item) => {
              const showReason =
                (item.status === "refused" || item.status === "expired") && Boolean(item.reason);
              return (
                <li key={item.id} className={`queue-prompt-item queue-prompt-item--${item.status}`}>
                  <div className="queue-prompt-item-meta">
                    <span className={`queue-prompt-status queue-prompt-status--${item.status}`}>
                      {statusLabel(item.status)}
                    </span>
                    {item.source !== "human" && (
                      <span className="queue-prompt-source">{item.source}</span>
                    )}
                  </div>
                  <p className="queue-prompt-text queue-prompt-text--recent">{item.text}</p>
                  {showReason && <p className="queue-prompt-reason">{item.reason}</p>}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </Modal>
  );
}
