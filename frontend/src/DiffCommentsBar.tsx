import { useEffect, useRef, useState } from "react";
import { api } from "./api/index.js";
import { Button } from "./ui/sidebar/index.js";
import { ErrorText } from "./ui/ErrorText.js";
import { useDashboardStore } from "./store/index.js";
import {
  useDiffComments,
  useDiffCommentsSending,
  useDiffCommentsStore,
} from "./store/diffComments.js";
import { sessionsInCheckout } from "./lib/checkoutSharing.js";
import { describeError } from "./lib/describeError.js";
import {
  MAX_COMMENT_MESSAGE_BYTES,
  commentRangeLabel,
  formatCommentsMessage,
  messageBytes,
  type DiffComment,
} from "./lib/diffComments.js";
import { sessionIdFromPanelId } from "./panelUtils.js";
import { useCheckoutKey } from "./hooks/useCheckoutKey.js";

// The pending review comments of one checkout, and the one send that hands
// them to an agent (issue #3981). The target list is built from `checkoutKey`,
// never from the sidebar's checkout session id: that is null for a session
// working in the project's own checkout.

function CommentItem({
  checkoutKey,
  comment,
  sending,
  onRemoved,
}: {
  checkoutKey: string;
  comment: DiffComment;
  sending: boolean;
  onRemoved: (id: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const itemRef = useRef<HTMLLIElement>(null);
  const refocusEdit = useRef(false);
  useEffect(() => {
    // Closing the editor unmounts the focused textarea: put focus back on Edit.
    if (draft === null && refocusEdit.current) {
      refocusEdit.current = false;
      itemRef.current?.querySelector<HTMLElement>("[data-edit-btn]")?.focus();
    }
  }, [draft]);
  const closeEditor = () => {
    refocusEdit.current = true;
    setDraft(null);
  };
  const store = useDiffCommentsStore.getState();
  const where = `${comment.path}:${commentRangeLabel(comment.lines)}`;
  if (draft !== null) {
    const save = () => {
      // A send in flight already snapshotted the old text; an edit now would be dropped.
      if (!draft.trim() || sending) return;
      store.edit(checkoutKey, comment.id, draft.trim());
      closeEditor();
    };
    return (
      <li className="diff-comments-item">
        <label className="session-diff-composer-label">
          <span>
            Edit comment on <span className="mono">{where}</span>
          </span>
          <textarea
            className="session-diff-composer-input"
            rows={3}
            value={draft}
            autoFocus
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                closeEditor();
              } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                save();
              }
            }}
          />
        </label>
        <div className="session-diff-composer-actions">
          <Button size="sm" variant="primary" disabled={!draft.trim() || sending} onClick={save}>
            Save
          </Button>
          <Button size="sm" onClick={closeEditor}>
            Cancel
          </Button>
        </div>
      </li>
    );
  }
  return (
    <li ref={itemRef} className="diff-comments-item">
      <span className="diff-comments-where mono" title={where}>
        {where}
      </span>
      <span className="diff-comments-text">{comment.text}</span>
      <span className="diff-comments-actions">
        <Button
          size="sm"
          variant="ghost"
          data-edit-btn
          disabled={sending}
          aria-label={`Edit comment on ${where}`}
          onClick={() => setDraft(comment.text)}
        >
          Edit
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={sending}
          aria-label={`Remove comment on ${where}`}
          onClick={() => {
            onRemoved(comment.id);
            store.remove(checkoutKey, comment.id);
          }}
        >
          Remove
        </Button>
      </span>
    </li>
  );
}

export function DiffCommentsBar({
  checkoutKey,
  projectId,
}: {
  checkoutKey: string;
  projectId: number;
}) {
  const comments = useDiffComments(checkoutKey);
  const project = useDashboardStore((s) => s.projects.find((p) => p.id === projectId));
  const sessions = useDashboardStore((s) => s.sessions);
  const activePanelId = useDashboardStore((s) => s.activePanelId);
  const [picked, setPicked] = useState<number | null>(null);
  const sending = useDiffCommentsSending(checkoutKey);
  const sectionRef = useRef<HTMLElement>(null);
  const focusAfterRemove = useRef<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // A removed item unmounts with the focus on it: move to the neighbour's
    // Remove button (the next, else the previous) or, with none left, nothing.
    const at = focusAfterRemove.current;
    if (at === null) return;
    focusAfterRemove.current = null;
    const buttons = sectionRef.current?.querySelectorAll<HTMLElement>(
      ".diff-comments-actions button",
    );
    const items = sectionRef.current?.querySelectorAll<HTMLElement>(".diff-comments-item");
    const item = items?.[Math.min(at, (items?.length ?? 1) - 1)];
    (item?.querySelector<HTMLElement>(".diff-comments-actions button") ?? buttons?.[0])?.focus();
  }, [comments.length]);

  if (comments.length === 0 || !project) return null;

  const targets = sessionsInCheckout(checkoutKey, sessions, project);
  const focusedId = sessionIdFromPanelId(activePanelId);
  const target =
    targets.find((s) => s.id === picked) ??
    targets.find((s) => s.id === focusedId) ??
    targets[0] ??
    null;
  const message = formatCommentsMessage(comments);
  const bytes = messageBytes(message);
  const tooLarge = bytes > MAX_COMMENT_MESSAGE_BYTES;
  const count = `${comments.length} ${comments.length === 1 ? "comment" : "comments"}`;

  const send = async () => {
    const store = useDiffCommentsStore.getState();
    // Read the shared flag fresh: a second bar for this checkout may have set it.
    if (!target || tooLarge || store.sending[checkoutKey]) return;
    const sent = comments.map((c) => c.id);
    store.setSending(checkoutKey, true);
    setError(null);
    try {
      await api.queuePrompt(target.id, message);
      // Only now: a refused or failed send keeps every comment.
      useDiffCommentsStore.getState().removeMany(checkoutKey, sent);
      useDashboardStore.getState().pushToast({
        message: `Sent ${count} to ${target.name ?? `session ${target.id}`}`,
        kind: "success",
      });
    } catch (err) {
      setError(describeError(err, "Could not send the comments."));
    } finally {
      useDiffCommentsStore.getState().setSending(checkoutKey, false);
    }
  };

  return (
    <section ref={sectionRef} className="diff-comments" aria-label="Pending review comments">
      <h4 className="diff-comments-title">{count} to send</h4>
      <ul className="diff-comments-list">
        {comments.map((c, i) => (
          <CommentItem
            key={c.id}
            checkoutKey={checkoutKey}
            comment={c}
            sending={sending}
            onRemoved={() => {
              focusAfterRemove.current = i;
            }}
          />
        ))}
      </ul>
      <div className="diff-comments-send">
        <label className="diff-comments-target">
          <span>Send to</span>
          <select
            value={target?.id ?? ""}
            disabled={targets.length === 0 || sending}
            onChange={(e) => setPicked(Number(e.target.value))}
          >
            {targets.length === 0 && <option value="">No live agent here</option>}
            {targets.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name ?? `Session ${s.id}`}
              </option>
            ))}
          </select>
        </label>
        <Button
          size="sm"
          variant="primary"
          disabled={!target || tooLarge || sending}
          onClick={() => void send()}
        >
          {sending ? "Sending…" : `Send ${count}`}
        </Button>
      </div>
      {targets.length === 0 && (
        <div className="sc-dim" role="status">
          No live agent session works in this checkout, so there is nobody to send to.
        </div>
      )}
      {tooLarge && (
        <ErrorText>
          Too large to send ({Math.ceil(bytes / 1024)} KiB; the limit is{" "}
          {MAX_COMMENT_MESSAGE_BYTES / 1024} KiB). Remove or shorten some comments.
        </ErrorText>
      )}
      {error && <ErrorText>{error}</ErrorText>}
    </section>
  );
}

/** The bar for the checkout a surface shows: that session's, the project's on a
 * named host, or the project's default. */
export function CheckoutCommentsBar({
  projectId,
  sessionId,
  hostId,
}: {
  projectId: number;
  sessionId?: number | null;
  hostId?: string;
}) {
  const key = useCheckoutKey(projectId, sessionId, hostId);
  return key === null ? null : (
    <DiffCommentsBar key={key} checkoutKey={key} projectId={projectId} />
  );
}
