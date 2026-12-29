// #4490 — an epic's "Do next" mark: the button on its lane header, at the epic
// link in the task detail and in the epic's own view.
import { useShallow } from "zustand/react/shallow";
import { api } from "../api/index.js";
import type { Task } from "../api/index.js";
import { isFeatureHeld } from "../featureBuild.js";
import { describeError } from "../lib/describeError.js";
import { useDashboardStore } from "../store/index.js";
import { newUndoToken, offerUndo } from "../undoAction.js";
import { Button } from "../ui/sidebar/Button.js";
import { FeatureBuildControl } from "./FeatureBuildControl.js";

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

export function EpicDoNext({
  repo,
  number,
  openSubIssues,
  size = "sm",
}: {
  repo: string;
  number: number;
  /** The epic's open sub-issues, when the caller knows them from GitHub. */
  openSubIssues?: number;
  /** "md": full-size buttons that sit directly in the caller's action row. */
  size?: "sm" | "md";
}) {
  const { marked, inBacklog, shown } = useDashboardStore(
    useShallow((s) => epicDoNextState(s.tasks, repo, number)),
  );
  // #4623 — a feature build holds the sub-issues: no "Do next", only its removal.
  const held = useDashboardStore((s) =>
    s.tasks.some(
      (t) =>
        isFeatureHeld(t) &&
        t.parentIssueNumber === number &&
        t.parentIssueRepo?.toLowerCase() === repo.toLowerCase(),
    ),
  );
  const doNext = shown && (marked || !held);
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
  const Btn = size === "md" ? Button : "button";
  const btnClass = size === "md" ? undefined : "epic-donext-btn";
  const build = (
    <FeatureBuildControl repo={repo} number={number} openSubIssues={openSubIssues} size={size} />
  );
  return (
    <span className={size === "md" ? "epic-donext epic-donext--row" : "epic-donext"}>
      {size === "md" && build}
      {doNext && (
        <Btn
          type="button"
          className={btnClass}
          aria-pressed={marked}
          title={
            marked ? `Remove Do next from epic #${number}` : `Start epic #${number}'s tasks first`
          }
          onClick={() => void toggle()}
        >
          {marked ? "Remove Do next" : "Do next"}
        </Btn>
      )}
      {size === "sm" && build}
      {marked && inBacklog > 0 && (
        <span className="epic-donext-backlog">{inBacklog} left in Backlog</span>
      )}
    </span>
  );
}
