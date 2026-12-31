import { useDashboardStore } from "../store/index.js";
import { ChevronDownIcon, ChevronRightIcon } from "../ui/icons.js";
import type { TaskGroupDef } from "./taskGroups.js";

/** The heading of a group inside a column: name, count, and the fold. */
export function TaskGroupHeading({
  def,
  count,
  open,
  locked,
  onToggle,
}: {
  def: TaskGroupDef;
  count: number;
  open: boolean;
  /** Held open: a group that never folds, or one a search or quick view shows. */
  locked: boolean;
  onToggle: () => void;
}) {
  const paused = useDashboardStore((s) => s.settings?.taskMaster?.autoClaimPaused === true);
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <div className="kanban-column-subhead task-group-heading" data-group={def.id}>
      <button
        type="button"
        aria-expanded={open}
        // Not `disabled`: focus still has to be able to land here.
        aria-disabled={locked || undefined}
        onClick={locked ? undefined : onToggle}
      >
        {!locked && <Chevron size={12} aria-hidden="true" />}
        <span className="task-group-title">{def.title}</span>{" "}
        <span className="kanban-column-count">{count}</span>
        {def.id === "queue" && paused && <span className="task-slots-paused"> Paused</span>}
      </button>
    </div>
  );
}
