import { useState } from "react";
import { ApiError } from "./api/index.js";
import type { Task } from "./api/types.js";
import { formatBaseCommits, formatLocalOnlyCommit, parseHeadDivergence } from "./headDivergence.js";
import { useDashboardStore } from "./store/index.js";

/** Controls and diagnostics shown inside TaskDetailView when a task is held on `head-diverged`. */
export function HeadDivergenceAction({ task }: { task: Task }) {
  const { taskMasterEnabled, adoptRemoteHead, refreshTasks } = useDashboardStore();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const info = parseHeadDivergence(task.headDivergence);

  if (!info || info.unknown) {
    return <div>Reconcile the worktree branch with the pull request to resume review.</div>;
  }

  return (
    <div className="task-detail-head-divergence" data-testid="head-divergence-detail">
      {info.canAdopt && (
        <>
          <div>
            {info.matchedCount === 0
              ? `The remote PR head (${info.prHeadSha.slice(0, 7)}) is ahead of the local branch and contains every local commit.`
              : `The remote PR head (${info.prHeadSha.slice(0, 7)}) contains all ${info.matchedCount} local commit${info.matchedCount === 1 ? "" : "s"} by patch.`}
          </div>
          <div className="task-detail-actions">
            <button
              type="button"
              className="notif-gate-btn notif-gate-approve"
              disabled={submitting || !taskMasterEnabled}
              onClick={async () => {
                setSubmitting(true);
                setError(null);
                try {
                  await adoptRemoteHead(task.id);
                } catch (err) {
                  if (err instanceof ApiError && err.statusCode === 409) await refreshTasks();
                  setError(
                    err instanceof ApiError ? err.message : "Failed to adopt the remote head",
                  );
                } finally {
                  setSubmitting(false);
                }
              }}
            >
              Adopt remote head
            </button>
          </div>
        </>
      )}
      {!info.canAdopt && (
        <div>
          {info.dirty && <div>The worktree has uncommitted changes.</div>}
          {info.detachedOrBusy && (
            <div>HEAD is detached, on another branch, or a git operation is in progress.</div>
          )}
          {info.localOnlyCommits.length > 0 && (
            <div>
              <div>
                Local-only commit{info.localOnlyCommits.length === 1 ? "" : "s"} not on the remote:
              </div>
              <ul>
                {info.localOnlyCommits.map((c) => (
                  <li key={c.sha}>
                    <code>{formatLocalOnlyCommit(c)}</code>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {info.baseCommits && (
            <div>
              The local branch also has {formatBaseCommits(info.baseCommits)} that the remote PR
              head does not.
            </div>
          )}
          {!info.dirty && !info.detachedOrBusy && info.localOnlyCommits.length === 0 && (
            <div>Reconcile the worktree branch with the pull request to resume review.</div>
          )}
        </div>
      )}
      {error && (
        <div className="task-detail-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
