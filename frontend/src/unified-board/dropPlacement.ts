// Where a card dragged over a column would land (#4489): between which two
// rows the line goes, and which task it goes before. Read from the column as
// drawn, so a filter, a lane or a blocked stack needs no case of its own.

export interface DropRow {
  /** What the line is drawn on. */
  key: string;
  /** The task a drop above this row goes before. */
  taskId: number;
  top: number;
  bottom: number;
  proposed: boolean;
  /** Set for a card inside an open blocked stack. */
  stackKey: string | null;
  firstInStack: boolean;
  lastInStack: boolean;
}

export interface DropLine {
  key: string;
  edge: "before" | "after";
}

export const stackLineKey = (stackKey: string) => `stack:${stackKey}`;

export interface DropPlan {
  /** A task id, or null for the end. */
  before: number | null;
  line: DropLine | null;
}

function cardRow(el: HTMLElement, stackKey: string | null = null): DropRow {
  const { top, bottom } = el.getBoundingClientRect();
  return {
    key: el.dataset.taskId!,
    taskId: Number(el.dataset.taskId),
    top,
    bottom,
    proposed: el.dataset.proposed !== undefined,
    stackKey,
    firstInStack: false,
    lastInStack: false,
  };
}

/** The cards and collapsed stacks of a column body, top to bottom. */
export function readDropRows(body: Element): DropRow[] {
  const rows: DropRow[] = [];
  // A column's groups are wrappers around their own rows.
  const children = Array.from(body.children).flatMap((el) =>
    el.classList.contains("task-group") ? Array.from(el.children) : [el],
  );
  for (const el of children as HTMLElement[]) {
    if (el.classList.contains("task-card")) {
      rows.push(cardRow(el));
    } else if (el.classList.contains("task-stack")) {
      const key = el.dataset.stackKey!;
      const members = Array.from(
        el.querySelectorAll<HTMLElement>(".task-stack-cards > .task-card"),
      ).map((card) => cardRow(card, key));
      if (members.length === 0) {
        // Closed: one row, for its first member.
        const { top, bottom } = el.getBoundingClientRect();
        rows.push({
          key: stackLineKey(key),
          taskId: Number(el.dataset.firstTaskId),
          top,
          bottom,
          proposed: el.dataset.proposed !== undefined,
          stackKey: null,
          firstInStack: false,
          lastInStack: false,
        });
        continue;
      }
      // The summary row above the first card counts as above it.
      members[0].firstInStack = true;
      members[members.length - 1].lastInStack = true;
      rows.push(...members);
    }
  }
  return rows;
}

/** The group of a column body the pointer is over: the last that starts above
 * it, so the space under the column belongs to its last group. */
export function groupAt(body: Element, clientY: number): Element | null {
  const groups = Array.from(body.children).filter((el) => el.classList.contains("task-group"));
  const below = [...groups].reverse().find((el) => el.getBoundingClientRect().top <= clientY);
  return below ?? groups[0] ?? null;
}

/**
 * What a drop at `clientY` does, or null when it would change nothing (directly
 * above or below the dragged card). `placeCounts` is false while the board shows
 * an order other than the queue's: then there is no line.
 */
export function planDrop(
  rows: DropRow[],
  clientY: number,
  draggedId: number | null,
  placeCounts: boolean,
): DropPlan | null {
  const dragged = rows.findIndex((r) => r.taskId === draggedId);
  // Put back where it was picked up: nothing to do, and nothing to explain.
  const own = rows[dragged];
  if (!placeCounts && own && clientY >= own.top && clientY < own.bottom) return null;
  if (!placeCounts || rows.length === 0) return { before: null, line: null };

  let slot = rows.findIndex((r) => clientY < (r.top + r.bottom) / 2);
  if (slot === -1) slot = rows.length;
  // Proposals lead the backlog and nothing else can sit among them.
  slot = Math.max(slot, rows.filter((r) => r.proposed).length);
  if (dragged !== -1 && (slot === dragged || slot === dragged + 1)) return null;

  const atEnd = slot === rows.length;
  const row = rows[atEnd ? slot - 1 : slot];
  // A card from outside a stack cannot show above its first card or below its
  // last one, only outside the whole stack.
  const outsideStack =
    row.stackKey !== null &&
    (atEnd ? row.lastInStack : row.firstInStack) &&
    !rows.some((r) => r.stackKey === row.stackKey && r.taskId === draggedId);
  return {
    before: atEnd ? null : row.taskId,
    line: {
      key: outsideStack ? stackLineKey(row.stackKey!) : row.key,
      edge: atEnd ? "after" : "before",
    },
  };
}
