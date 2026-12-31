// A card's queue marks (#4228): its menu's "Do next", and the badges that say
// why it sits where it does.
import { resolveTaskPriority } from "../../../src/shared/task-priority.js";
import type { Task } from "../api/index.js";
import { describeError } from "../lib/describeError.js";
import { useDashboardStore } from "../store/index.js";
import { canClaim, canDoNext, canUnclaim } from "../taskActionRules.js";
import { KebabMenu } from "../ui/KebabMenu.js";
import { openEpicInSidebar } from "../lib/sidebarLinks.js";
import { epicOfMark } from "../taskActionRules.js";
import { newUndoToken, offerUndo } from "../undoAction.js";

const taskRef = (t: Task) => (t.issueNumber !== null ? `#${t.issueNumber}` : `task ${t.id}`);

const showError = (err: unknown) => {
  useDashboardStore.getState().pushToast({ kind: "error", message: describeError(err) });
};

const claim = (id: number) => {
  useDashboardStore.getState().claimTask(id).catch(showError);
};
const unclaim = (id: number) => {
  useDashboardStore.getState().unclaimTask(id).catch(showError);
};

export function TaskCardMenu({
  task,
  taskMasterEnabled,
}: {
  task: Task;
  taskMasterEnabled: boolean;
}) {
  const marked = task.doNextAt !== null && task.doNextAt !== undefined;
  // Marked through its epic only: removed there, not on the card (#4490).
  const fromEpic = epicOfMark(task);
  // The menu's form of a drag between Queue and Not queued.
  const queueItems = [
    // Continued work is in Queue already, without a `queuedAt`.
    ...(!task.resumeQueued && canClaim(task, taskMasterEnabled)
      ? [{ key: "claim", label: "Claim", onClick: () => claim(task.id) }]
      : []),
    ...(canUnclaim(task)
      ? [{ key: "unclaim", label: "Unclaim", onClick: () => unclaim(task.id) }]
      : []),
  ];
  const doNext = marked || canDoNext(task);
  if (!doNext && queueItems.length === 0) return null;
  const toggle = () => {
    if (marked) {
      useDashboardStore.getState().setDoNext(task.id, false).catch(showError);
      return;
    }
    const token = newUndoToken();
    useDashboardStore
      .getState()
      .setDoNext(task.id, true, token)
      .then(() => offerUndo(token, `Marked ${taskRef(task)} Do next`), showError);
  };
  const item =
    fromEpic !== null
      ? {
          key: "epic",
          label: `Do next comes from epic #${fromEpic}`,
          onClick: () => void openEpicInSidebar(useDashboardStore.getState().tasks, task),
        }
      : { key: "do-next", label: marked ? "Remove Do next" : "Do next", onClick: toggle };
  return (
    // The menu is portaled, but React still bubbles its clicks to the card.
    <span className="task-card-menu" onClick={(e) => e.stopPropagation()}>
      <KebabMenu
        title={`Task actions: ${task.title}`}
        triggerClassName="kebab-trigger-btn task-card-menu-btn"
        menuPlacement="auto"
        sheet={{ title: task.title, closeLabel: "Close task actions" }}
        items={doNext ? [...queueItems, item] : queueItems}
      />
    </span>
  );
}

export function TaskQueueBadges({ task }: { task: Task }) {
  const marked = task.doNextAt !== null && task.doNextAt !== undefined;
  const priority = resolveTaskPriority(task.body);
  const neededForId =
    !marked && task.queue?.doNextFor != null && task.queue.doNextFor !== task.id
      ? task.queue.doNextFor
      : null;
  const neededFor = useDashboardStore((s) =>
    neededForId === null ? undefined : s.tasks.find((t) => t.id === neededForId),
  );
  const fromEpic = epicOfMark(task);
  const backlogId = marked || fromEpic !== null ? (task.queue?.waitsInBacklog ?? null) : null;
  const inBacklog = useDashboardStore((s) =>
    backlogId === null ? undefined : s.tasks.find((t) => t.id === backlogId),
  );
  return (
    <>
      {task.status === "ready" && task.resumeQueued && (
        <span className="task-card-donext" title="Continues earlier work">
          Continues
        </span>
      )}
      {marked && <span className="task-card-donext">Do next</span>}
      {fromEpic !== null && (
        <span className="task-card-donext" title={`Epic #${fromEpic} is marked Do next`}>
          Do next
        </span>
      )}
      {neededFor && (
        <span className="task-card-donext" title={`Needed for: ${neededFor.title}`}>
          Needed for {taskRef(neededFor)}
        </span>
      )}
      {inBacklog && (
        <span className="task-card-donext" title={`Waits for: ${inBacklog.title}`}>
          Waits for {taskRef(inBacklog)} in Backlog
        </span>
      )}
      {priority !== "normal" && (
        <span className={`task-card-priority task-card-priority-${priority}`}>
          {priority === "high" ? "High" : "Low"}
          <span className="visually-hidden"> priority</span>
        </span>
      )}
    </>
  );
}
