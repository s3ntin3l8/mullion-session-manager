import type { OpenThreadsWarning } from "./useTaskActions.js";

const conversations = (n: number) => `${n} review conversation${n === 1 ? "" : "s"}`;

/** #4647 — approving over review findings that are still open: the human says
 * what happens to Mullion's own threads. Other people's are never touched. */
export function OpenThreadsApprovalConfirm({
  warning: { own, others },
  submitting,
  onResolve,
  onLeave,
  onCancel,
}: {
  warning: OpenThreadsWarning;
  submitting: boolean;
  onResolve: () => void;
  onLeave: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="task-detail-actions" data-testid="open-threads-confirm">
      <span className="task-detail-hint">
        {own} review finding{own === 1 ? " is" : "s are"} still open. A repository that requires
        resolved conversations will not merge the pull request while they are.
        {others > 0 &&
          ` ${conversations(others)} opened by others ${others === 1 ? "stays" : "stay"} open and may still block the merge.`}
      </span>
      <button
        type="button"
        className="notif-gate-btn notif-gate-approve"
        disabled={submitting}
        onClick={onResolve}
      >
        Resolve them and approve
      </button>
      <button type="button" className="notif-gate-btn" disabled={submitting} onClick={onLeave}>
        Approve and leave them open
      </button>
      <button type="button" className="notif-gate-btn" disabled={submitting} onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}
