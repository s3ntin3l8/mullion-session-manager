import { useState } from "react";
import { ApiError } from "./api/index.js";
import { useDashboardStore } from "./store/index.js";

// #1015 (archive) — no confirm step, unlike a delete: archiving is reversible
// (Unarchive clears only archivedAt, see api/tasks.ts's own doc comment).
// Rendered by TaskActions for done/failed tasks (Archive or Unarchive) and for
// any archived task (Unarchive only). The server's POST refuses archiving an
// unfinished task (routes/tasks.ts's POST /api/tasks/:id/archive): it would
// hide a task while its worker still runs; DELETE accepts any status.
export function ArchiveTaskAction({
  taskId,
  archivedAt,
  onDone,
}: {
  taskId: number;
  archivedAt: string | null;
  /** Called once the request succeeds (the overflow menu closes itself here). */
  onDone?: () => void;
}) {
  const archiveTask = useDashboardStore((s) => s.archiveTask);
  const unarchiveTask = useDashboardStore((s) => s.unarchiveTask);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setSubmitting(true);
    setError(null);
    try {
      if (archivedAt !== null) await unarchiveTask(taskId);
      else await archiveTask(taskId);
      onDone?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to update archive state");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <button
        className="notif-gate-btn"
        disabled={submitting}
        onClick={(e) => {
          // Inside the overflow menu a click would close the popover and
          // unmount this mid-request, hiding a failure; keep it open.
          e.stopPropagation();
          void run();
        }}
      >
        {archivedAt !== null ? "Unarchive" : "Archive"}
      </button>
      {error && <span className="task-detail-error">{error}</span>}
    </>
  );
}
