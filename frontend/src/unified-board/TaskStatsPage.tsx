import { useEffect, useRef, useState } from "react";
import { api } from "../api/index.js";
import { useAsyncData } from "../hooks/useAsyncData.js";
import { usePhoneBackStack } from "../hooks/usePhoneBackStack.js";
import { describeError } from "../lib/describeError.js";
import { ChevronLeftIcon } from "../ui/icons.js";
import { Segmented } from "../ui/primitives.js";
import type { TaskStats } from "../../../src/shared/types.js";
import { TaskStatsSections } from "./TaskStatsSections.js";

type Result = { key: string } & ({ data: TaskStats } | { error: string });

/**
 * The factory stats (#4484), laid over the Tasks board. Loads when it opens and
 * when a choice changes; it never polls.
 */
export function TaskStatsPage({
  projects,
  initialProjectId,
  phone,
  onBack,
}: {
  projects: Array<{ id: number; name: string }>;
  initialProjectId: number | null;
  phone: boolean;
  onBack: () => void;
}) {
  const [days, setDays] = useState<7 | 30>(7);
  const [projectId, setProjectId] = useState(initialProjectId);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<Result | null>(null);
  // The answer belongs to the choices it was asked with: until it matches, the
  // page is loading.
  const key = `${days}:${projectId ?? "all"}:${attempt}`;
  useAsyncData(
    () =>
      api.getTaskStats({
        days,
        projectId: projectId ?? undefined,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
    (data) => setResult({ key, data }),
    (err) => setResult({ key, error: describeError(err) }),
    [key],
  );
  const current = result?.key === key ? result : null;

  usePhoneBackStack(phone, onBack);
  const backRef = useRef<HTMLButtonElement>(null);
  // Read while rendering: the commit hides the board, the opener with it.
  const [opener] = useState(() => document.activeElement);
  // On the phone this element scrolls the board, and cutting the board to one
  // screen (task-stats.css) loses the position. Read before the commit does.
  const [boardTop] = useState(
    () => document.querySelector(".kanban-board-overlay")?.scrollTop ?? 0,
  );
  useEffect(() => {
    const scroller = document.querySelector(".kanban-board-overlay");
    if (scroller) scroller.scrollTop = 0;
    backRef.current?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
      // After the focus, which may scroll the opener into view.
      if (scroller) scroller.scrollTop = boardTop;
    };
  }, [opener, boardTop]);

  return (
    <div className="task-stats">
      <div className="task-stats-inner">
        <div className="task-stats-head">
          <button ref={backRef} type="button" className="task-pop-btn" onClick={onBack}>
            <ChevronLeftIcon size={14} aria-hidden="true" />
            Back
          </button>
          <h2>Stats</h2>
          <Segmented
            ariaLabel="Period"
            options={[
              { value: "7", label: "7 days" },
              { value: "30", label: "30 days" },
            ]}
            value={String(days)}
            onChange={(v) => setDays(v === "30" ? 30 : 7)}
          />
          <select
            className="task-stats-project"
            aria-label="Project"
            value={projectId ?? ""}
            onChange={(e) => setProjectId(e.target.value === "" ? null : Number(e.target.value))}
          >
            <option value="">All projects</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
        {current === null ? (
          <p className="task-stats-note" role="status">
            Loading stats…
          </p>
        ) : "error" in current ? (
          <div className="task-stats-note" role="alert">
            <p>Couldn't load stats. {current.error}</p>
            <button type="button" className="task-pop-btn" onClick={() => setAttempt((n) => n + 1)}>
              Retry
            </button>
          </div>
        ) : current.data.current.merged === 0 ? (
          <p className="task-stats-note" role="status">
            No tasks were merged in the last {days} days.
          </p>
        ) : (
          <TaskStatsSections stats={current.data} />
        )}
      </div>
    </div>
  );
}
