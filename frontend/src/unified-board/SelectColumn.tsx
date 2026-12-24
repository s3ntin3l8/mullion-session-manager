import type { Task } from "../api/index.js";
import type { TaskSelection } from "./useTaskSelection.js";

/** A column header's "select all": its cards, closed stacks included. */
export function SelectColumn({
  title,
  tasks,
  selection,
}: {
  title: string;
  tasks: readonly Task[];
  selection: TaskSelection;
}) {
  const chosen = tasks.filter((t) => selection.ids.has(t.id)).length;
  return (
    <input
      type="checkbox"
      className="task-column-check"
      aria-label={`Select all in ${title}`}
      checked={chosen === tasks.length}
      ref={(el) => {
        if (el) el.indeterminate = chosen > 0 && chosen < tasks.length;
      }}
      onChange={() =>
        selection.setMany(
          tasks.map((t) => t.id),
          chosen !== tasks.length,
        )
      }
    />
  );
}
