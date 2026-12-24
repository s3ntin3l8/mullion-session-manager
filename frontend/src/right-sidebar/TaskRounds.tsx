import { useEffect, useState } from "react";
import { api, type Session, type Task } from "../api/index.js";
import type { TaskUsage } from "../../../src/shared/types.js";
import { formatDuration } from "../formatDuration.js";
import { roundLabel } from "../lib/roundLabels.js";
import { useDashboardStore } from "../store/index.js";
import { StatusChip } from "../ui/sidebar/index.js";
import { roundTokens, tokensText, totalTokens } from "./taskRoundsModel.js";

// Issue #4177 — the task detail's "Rounds" section body: one row per task
// session, oldest first, plus the Hermes run the task stores. It mounts only
// while the section is open (SidebarSection), so the usage is read then, and
// again when the task's sessions, status or Hermes run change. No polling.

function startedText(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function timeText(startedAt: string, endedAt: string | null): string {
  const started = startedText(startedAt);
  if (endedAt === null) return started;
  return `${started} · ran ${formatDuration(Date.parse(endedAt) - Date.parse(startedAt))}`;
}

/** Whether the session is the one the task is working in right now. */
function isRunning(task: Task, sessionId: number, session: Session | undefined): boolean {
  if (!session || session.status !== "active") return false;
  return (
    (task.status === "in_progress" && task.sessionId === sessionId) ||
    (task.status === "reviewing" && task.reviewSessionId === sessionId)
  );
}

function RunningMark() {
  return <StatusChip tone="info">running</StatusChip>;
}

export function TaskRounds({ task }: { task: Task }) {
  const sessions = useDashboardStore((s) => s.sessions);
  const openSessionInWorkspace = useDashboardStore((s) => s.openSessionInWorkspace);
  const [usage, setUsage] = useState<TaskUsage | null>(null);
  const [failed, setFailed] = useState(false);
  const { id, status, sessionId, reviewSessionId, reviewRunId, reviewRunIngestedId } = task;

  useEffect(() => {
    let cancelled = false;
    api.getTaskUsage(id).then(
      (next) => {
        if (cancelled) return;
        setUsage(next);
        setFailed(false);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [id, status, sessionId, reviewSessionId, reviewRunId, reviewRunIngestedId]);

  const error = failed && (
    <div className="sb-dim" role="status">
      Could not load the rounds.
    </div>
  );
  if (!usage) return error || <div className="sb-dim">Loading…</div>;

  const rows = [
    ...usage.sessions.map((row) => ({ key: `s${row.sessionId}`, at: row.startedAt, row })),
    ...usage.externalReviews.map((review) => ({
      key: `h${review.startedAt}`,
      at: review.startedAt,
      review,
    })),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (rows.length === 0) return error || <div className="sb-dim">No rounds recorded.</div>;

  const total = totalTokens(usage);

  return (
    <>
      {error}
      <ol className="task-rounds">
        {rows.map((entry) => {
          if ("review" in entry) {
            const { review } = entry;
            return (
              <li key={entry.key} className="task-round">
                <div className="task-round-head">
                  <span className="task-round-name">Review</span>
                  <span className="sb-dim">Hermes</span>
                  {review.running && <RunningMark />}
                </div>
                <div className="sb-dim">{tokensText(null)}</div>
                <div className="sb-dim">{timeText(review.startedAt, review.endedAt)}</div>
              </li>
            );
          }
          const { row } = entry;
          const session = sessions.find((s) => s.id === row.sessionId);
          const name = roundLabel(row.roundReason, row.role);
          return (
            <li key={entry.key} className="task-round">
              <div className="task-round-head">
                {session ? (
                  <button
                    type="button"
                    className="sb-link task-round-name"
                    title="Open the session in Workspace"
                    onClick={() => openSessionInWorkspace(session.id)}
                  >
                    {name}
                  </button>
                ) : (
                  <span className="task-round-name">{name}</span>
                )}
                <span className="sb-dim">
                  {row.agent}
                  {row.model ? ` · ${row.model}` : ""}
                </span>
                {isRunning(task, row.sessionId, session) && <RunningMark />}
              </div>
              <div className="sb-dim">{tokensText(roundTokens(row))}</div>
              <div className="sb-dim">{timeText(row.startedAt, row.endedAt)}</div>
            </li>
          );
        })}
      </ol>
      <div className="task-rounds-total">
        Total: {tokensText(total.sum)}
        {total.sum && total.missing > 0 && (
          <span className="sb-dim">
            {" "}
            · {total.missing} round{total.missing === 1 ? "" : "s"} not recorded
          </span>
        )}
      </div>
    </>
  );
}
