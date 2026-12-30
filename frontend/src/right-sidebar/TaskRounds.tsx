import { useEffect, useState } from "react";
import { api, type Session, type Task } from "../api/index.js";
import type { TaskSessionUsage, TaskUsage } from "../../../src/shared/types.js";
import { ORCHESTRATOR } from "../featureBuild.js";
import { formatDuration } from "../formatDuration.js";
import { roundLabel } from "../lib/roundLabels.js";
import { useDashboardStore } from "../store/index.js";
import { StatusChip } from "../ui/sidebar/index.js";
import { tokensText, totalTokens } from "./taskRoundsModel.js";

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

/** The sum over several rounds, and how many of them it leaves out. */
function SummedTokens({ rows }: { rows: TaskSessionUsage[] }) {
  const { sum, missing } = totalTokens({
    sessions: rows,
    externalReviews: [],
    byRoundReason: {},
  });
  return (
    <div className="sb-dim">
      {tokensText(sum)}
      {sum && missing > 0 && ` · ${missing} round${missing === 1 ? "" : "s"} not recorded`}
    </div>
  );
}

/** One line for one round, or for several summed: then the latest one names the
 * agent and is the one opened. */
function RoundLine({ task, name, rows }: { task: Task; name: string; rows: TaskSessionUsage[] }) {
  const sessions = useDashboardStore((s) => s.sessions);
  const openSessionInWorkspace = useDashboardStore((s) => s.openSessionInWorkspace);
  const latest = rows[rows.length - 1]!;
  const session = sessions.find((s) => s.id === latest.sessionId);
  const running = rows.some((row) =>
    isRunning(
      task,
      row.sessionId,
      sessions.find((s) => s.id === row.sessionId),
    ),
  );
  return (
    <li className="task-round">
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
          {latest.agent}
          {latest.model ? ` · ${latest.model}` : ""}
        </span>
        {running && <RunningMark />}
      </div>
      <SummedTokens rows={rows} />
      <div className="sb-dim">
        {rows.length === 1
          ? timeText(latest.startedAt, latest.endedAt)
          : `${rows.length} sessions since ${startedText(rows[0]!.startedAt)}`}
      </div>
    </li>
  );
}

/** A feature build's part children, summed; opens to one line per child. */
function PartsLine({ task, rows }: { task: Task; rows: TaskSessionUsage[] }) {
  const title = (sessionId: number) =>
    task.featureParts?.find((part) => part.sessionId === sessionId)?.title;
  return (
    <li className="task-round">
      <details>
        <summary>
          <span className="task-round-name">Parts</span>{" "}
          <span className="sb-dim">
            {rows.length} session{rows.length === 1 ? "" : "s"}
          </span>
          <SummedTokens rows={rows} />
        </summary>
        <ol className="task-rounds task-rounds-parts">
          {rows.map((row) => (
            <RoundLine
              key={row.sessionId}
              task={task}
              // A part started again no longer names its earlier child.
              name={title(row.sessionId) ?? roundLabel(row.roundReason)}
              rows={[row]}
            />
          ))}
        </ol>
      </details>
    </li>
  );
}

export function TaskRounds({ task }: { task: Task }) {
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

  // #4817 — a feature build has one line for the orchestrator and one that sums
  // its parts; its reviews stay lines of their own.
  const parts = task.featureMode ? usage.sessions.filter((row) => row.roundReason === "part") : [];
  const orchestrator = task.featureMode
    ? usage.sessions.filter((row) => row.role === "worker" && row.roundReason !== "part")
    : [];
  const grouped = new Set([...orchestrator, ...parts]);
  const rows = [
    ...usage.sessions
      .filter((row) => !grouped.has(row))
      .map((row) => ({ key: `s${row.sessionId}`, at: row.startedAt, row })),
    ...usage.externalReviews.map((review) => ({
      key: `h${review.startedAt}`,
      at: review.startedAt,
      review,
    })),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (rows.length === 0 && grouped.size === 0)
    return error || <div className="sb-dim">No rounds recorded.</div>;

  const total = totalTokens(usage);

  return (
    <>
      {error}
      <ol className="task-rounds">
        {orchestrator.length > 0 && (
          <RoundLine task={task} name={ORCHESTRATOR} rows={orchestrator} />
        )}
        {parts.length > 0 && <PartsLine task={task} rows={parts} />}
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
          return (
            <RoundLine
              key={entry.key}
              task={task}
              name={roundLabel(row.roundReason, row.role)}
              rows={[row]}
            />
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
