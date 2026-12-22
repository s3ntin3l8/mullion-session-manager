import { useState } from "react";
import { api } from "./api/index.js";
import { Button } from "./ui/sidebar/index.js";
import { ErrorText } from "./ui/ErrorText.js";
import { useDashboardStore } from "./store/index.js";
import { useDiffComments, useDiffCommentsStore } from "./store/diffComments.js";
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

function CommentItem({ checkoutKey, comment }: { checkoutKey: string; comment: DiffComment }) {
  const [draft, setDraft] = useState<string | null>(null);
  const store = useDiffCommentsStore.getState();
  const where = `${comment.path}:${commentRangeLabel(comment.lines)}`;
  if (draft !== null) {
    const save = () => {
      if (!draft.trim()) return;
      store.edit(checkoutKey, comment.id, draft.trim());
      setDraft(null);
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
                setDraft(null);
              } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                save();
              }
            }}
          />
        </label>
        <div className="session-diff-composer-actions">
          <Button size="sm" variant="primary" disabled={!draft.trim()} onClick={save}>
            Save
          </Button>
          <Button size="sm" onClick={() => setDraft(null)}>
            Cancel
          </Button>
        </div>
      </li>
    );
  }
  return (
    <li className="diff-comments-item">
      <span className="diff-comments-where mono" title={where}>
        {where}
      </span>
      <span className="diff-comments-text">{comment.text}</span>
      <span className="diff-comments-actions">
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Edit comment on ${where}`}
          onClick={() => setDraft(comment.text)}
        >
          Edit
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Remove comment on ${where}`}
          onClick={() => store.remove(checkoutKey, comment.id)}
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
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
    if (!target || tooLarge || sending) return;
    const sent = comments.map((c) => c.id);
    setSending(true);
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
      setSending(false);
    }
  };

  return (
    <section className="diff-comments" aria-label="Pending review comments">
      <h4 className="diff-comments-title">{count} to send</h4>
      <ul className="diff-comments-list">
        {comments.map((c) => (
          <CommentItem key={c.id} checkoutKey={checkoutKey} comment={c} />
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

/** The bar for the checkout a surface shows: that session's, or the project's default. */
export function CheckoutCommentsBar({
  projectId,
  sessionId,
}: {
  projectId: number;
  sessionId?: number | null;
}) {
  const key = useCheckoutKey(projectId, sessionId);
  return key === null ? null : <DiffCommentsBar checkoutKey={key} projectId={projectId} />;
}
