// The board's multi-select, as pure functions over sets of task ids. The hook
// (useTaskSelection.ts) holds the state; TaskColumn supplies the column orders.
import type { Task } from "../api/index.js";
import type { ColumnItem } from "./taskLanes.js";

export function toggleSelected(selected: ReadonlySet<number>, id: number): Set<number> {
  const next = new Set(selected);
  if (!next.delete(id)) next.add(id);
  return next;
}

export function withSelected(
  selected: ReadonlySet<number>,
  ids: readonly number[],
  on: boolean,
): Set<number> {
  const next = new Set(selected);
  for (const id of ids) {
    if (on) next.add(id);
    else next.delete(id);
  }
  return next;
}

/**
 * Shift-click: adds every card from `anchor` to `id` in `order`, the column as
 * shown. An anchor that is not in this column adds just the clicked card.
 */
export function selectRange(
  selected: ReadonlySet<number>,
  order: readonly number[],
  anchor: number | null,
  id: number,
): Set<number> {
  const from = anchor === null ? -1 : order.indexOf(anchor);
  const to = order.indexOf(id);
  if (from === -1 || to === -1) return withSelected(selected, [id], true);
  return withSelected(selected, order.slice(Math.min(from, to), Math.max(from, to) + 1), true);
}

/** A column's cards on screen, top to bottom: a closed stack shows none. */
export function shownColumnIds(
  items: readonly ColumnItem[],
  openStacks: ReadonlySet<string>,
): number[] {
  return items.flatMap((item) => {
    if (item.kind === "card") return [item.task.id];
    return openStacks.has(item.key) ? item.members.map((m) => m.task.id) : [];
  });
}

/**
 * Every task the current filters show: what "Select all" takes and what a
 * selection is cut down to. Cards in closed stacks count; the columns that
 * "Hide done" folds to a header do not.
 */
export function selectableIds(tasks: readonly Task[], hideDone: boolean): Set<number> {
  return new Set(
    tasks
      .filter(
        (t) =>
          !hideDone || (t.status !== "done" && t.status !== "failed" && t.status !== "cancelled"),
      )
      .map((t) => t.id),
  );
}

/** Drops what is no longer shown; the same set back when nothing was. */
export function pruneSelection(
  selected: ReadonlySet<number>,
  shown: ReadonlySet<number>,
): ReadonlySet<number> {
  const kept = [...selected].filter((id) => shown.has(id));
  return kept.length === selected.size ? selected : new Set(kept);
}
