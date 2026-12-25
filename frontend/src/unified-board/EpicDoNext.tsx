// #4490 — an epic's "Do next" mark: the button on its lane header, at the epic
// link in the task detail and in the epic's own view.
import { useShallow } from "zustand/react/shallow";
import { api } from "../api/index.js";
import type { Task } from "../api/index.js";
import { describeError } from "../lib/describeError.js";
import { useDashboardStore } from "../store/index.js";
import { newUndoToken, offerUndo } from "../undoAction.js";

const OPEN = new Set(["backlog", "ready", "claimed", "in_progress", "reviewing"]);

function epicDoNextState(tasks: readonly Task[], repo: string, number: number) {
  const key = repo.toLowerCase();
  const children = tasks.filter(
    (t) => t.parentIssueNumber === number && t.parentIssueRepo?.toLowerCase() === key,
  );
  const marked = children.some((t) => t.epicDoNextAt != null);
  return {
    marked,
    inBacklog: children.filter((t) => t.status === "backlog" && t.archivedAt === null).length,
    // Nothing to offer on a finished or closed epic, but a mark can always go.
    shown:
      marked ||
      (children.some((t) => t.archivedAt === null && OPEN.has(t.status)) &&
        !children.some((t) => t.parentIssueState === "closed")),
  };
}

export function EpicDoNext({ repo, number }: { repo: string; number: number }) {
  const { marked, inBacklog, shown } = useDashboardStore(
    useShallow((s) => epicDoNextState(s.tasks, repo, number)),
  );
  if (!shown) return null;
  const toggle = async () => {
    const { refreshTasks, pushToast } = useDashboardStore.getState();
    try {
      if (marked) {
        await api.removeEpicMark(repo, number);
        await refreshTasks();
        return;
      }
      const token = newUndoToken();
      await api.markEpic(repo, number, token);
      await refreshTasks();
      offerUndo(token, `Marked epic #${number} Do next`);
    } catch (err) {
      pushToast({ kind: "error", message: describeError(err) });
    }
  };
  return (
    <span className="epic-donext">
      <button
        type="button"
        className="epic-donext-btn"
        aria-pressed={marked}
        title={
          marked ? `Remove Do next from epic #${number}` : `Start epic #${number}'s tasks first`
        }
        onClick={() => void toggle()}
      >
        {marked ? "Remove Do next" : "Do next"}
      </button>
      {marked && inBacklog > 0 && (
        <span className="epic-donext-backlog">{inBacklog} left in Backlog</span>
      )}
    </span>
  );
}
