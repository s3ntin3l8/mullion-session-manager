import { useMemo, useState } from "react";
import { api, ApiError } from "./api/index.js";
import type { Task } from "./api/index.js";
import { parseUnifiedDiff } from "./diffUtils.js";
import { DiffView } from "./DiffView.js";
import { useAsyncData } from "./hooks/useAsyncData.js";
import { useDashboardStore } from "./store/index.js";
import { parseWorkflowChange } from "./workflowChange.js";

// Bidi controls and zero-width characters can make a line read differently from
// what runs, so they are shown as their code point instead.
const HIDDEN_CHARS = /[\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

function revealHidden(text: string): string {
  return text.replace(
    HIDDEN_CHARS,
    (c) => `<U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}>`,
  );
}

// The patch is mounted only while shown, and keyed on the sha by its parent, so
// a newly held commit never renders the previous one's diff.
function WorkflowDiff({ taskId, sha }: { taskId: number; sha: string }) {
  const refreshTasks = useDashboardStore((s) => s.refreshTasks);
  const [state, setState] = useState<{ patch?: string; truncated?: boolean; error?: string }>({});
  const lines = useMemo(() => parseUnifiedDiff(revealHidden(state.patch ?? "")), [state.patch]);
  useAsyncData(
    () => api.getWorkflowDiff(taskId, sha),
    (r) => setState(r),
    (err) => {
      // The held commit moved on: the refresh brings the new one, which
      // remounts this with its patch.
      if (err instanceof ApiError && err.statusCode === 409) void refreshTasks();
      setState({ error: err instanceof ApiError ? err.message : "Failed to load the diff" });
    },
    [taskId, sha],
  );

  if (state.error) return <span className="task-detail-error">{state.error}</span>;
  if (state.patch === undefined) return <span className="task-detail-hint">Loading diff…</span>;
  if (state.patch === "") {
    return (
      <span className="task-detail-hint">
        No difference from the default branch in .github/workflows/.
      </span>
    );
  }
  return (
    <>
      {state.truncated && (
        <span className="task-detail-error" role="alert">
          Only part of this diff is shown: it is over 1 MiB. Review the commit itself before
          approving.
        </span>
      )}
      <div className="session-file-change-diff task-detail-workflow-diff">
        <DiffView lines={lines} />
      </div>
    </>
  );
}

// A branch that edits `.github/workflows/` is held, not pushed, until the
// operator approves its head commit (backend task-workflow-gate.ts); later
// commits that leave `.github/workflows/` untouched keep that approval.
// Shows the files, and on request their patch, so the approval is informed. The sha rides along: if the
// branch moved after this was rendered, the server accepts only when the
// approved workflow change still covers the new head (same workflows tree),
// and otherwise refuses as stale with the fresh change to show.
export function WorkflowChangeApproval({ task }: { task: Task }) {
  const { taskMasterEnabled, approveWorkflowChange, dismissWorkflowChange, refreshTasks } =
    useDashboardStore();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showDiff, setShowDiff] = useState(false);
  const change = parseWorkflowChange(task.workflowChange);
  if (!change) return null;

  return (
    <div className="task-detail-workflow-change" role="group" aria-label="Workflow change">
      <div className="task-detail-workflow-change-title">
        This branch edits CI workflows — approval needed before it is pushed
      </div>
      <ul className="task-detail-workflow-change-files">
        {change.files.map((f) => (
          <li key={f}>
            <code>{f}</code>
          </li>
        ))}
      </ul>
      {showDiff && change.sha !== "" && (
        <WorkflowDiff key={change.sha} taskId={task.id} sha={change.sha} />
      )}
      <div className="task-detail-actions">
        <button
          type="button"
          className="notif-gate-btn"
          aria-expanded={showDiff}
          disabled={change.sha === ""}
          onClick={() => setShowDiff((v) => !v)}
        >
          {showDiff ? "Hide diff" : "Show diff"}
        </button>
        <button
          type="button"
          className="notif-gate-btn"
          disabled={submitting || !taskMasterEnabled}
          onClick={async () => {
            setSubmitting(true);
            setError(null);
            try {
              await dismissWorkflowChange(task.id);
            } catch (err) {
              if (err instanceof ApiError && err.statusCode === 409) await refreshTasks();
              setError(
                err instanceof ApiError ? err.message : "Failed to dismiss the workflow change",
              );
            } finally {
              setSubmitting(false);
            }
          }}
        >
          Dismiss
        </button>
        <button
          className="notif-gate-btn notif-gate-approve"
          disabled={submitting || !taskMasterEnabled || change.sha === ""}
          onClick={async () => {
            setSubmitting(true);
            setError(null);
            try {
              await approveWorkflowChange(task.id, change.sha);
            } catch (err) {
              // A stale approval can clear a hold that no longer applies or
              // replace it with a new head. Refresh before showing an error so
              // an obsolete panel doesn't leave the next action hidden.
              if (err instanceof ApiError && err.statusCode === 409) await refreshTasks();
              setError(
                err instanceof ApiError ? err.message : "Failed to approve the workflow change",
              );
            } finally {
              setSubmitting(false);
            }
          }}
        >
          Approve workflow change
        </button>
        {change.sha === "" && (
          <span className="task-detail-hint">
            The head commit could not be read, so this cannot be approved yet.
          </span>
        )}
        {error && <span className="task-detail-error">{error}</span>}
      </div>
    </div>
  );
}
