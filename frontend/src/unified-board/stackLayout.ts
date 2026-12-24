// Pure helpers for the stacked board (#3011): when the board's own width has
// room for fewer than three status lanes, it shows one section per status
// instead, active statuses first. Kept apart from StackedBoard.tsx (a different name: the two would collide on a case-insensitive filesystem) for the
// react-refresh/only-export-components reason tasksBoard.ts documents.
import type { Task, TaskStatus } from "../api/index.js";
import { needsYouReason } from "../github/taskMasterSummary.js";
import { BOARD_COLUMNS, boardColumnTasks } from "../tasksBoard.js";
import type { TaskSort } from "../tasksBoard.js";

// Three lanes at the unified board's own column floor (160px, empty-states.css
// `.kanban-unified-columns .kanban-column`), two 14px gaps between them and the
// board's 16px padding on each side. Narrower than this, a third lane would
// only be reachable by scrolling sideways, so the board stacks instead.
export const LANE_MIN_WIDTH = 160;
export const LANE_GAP = 14;
export const BOARD_PADDING = 16;
export const STACKED_BELOW_WIDTH = 3 * LANE_MIN_WIDTH + 2 * LANE_GAP + 2 * BOARD_PADDING;

/**
 * Whether a board this wide stacks its statuses. A width of 0 means "not
 * measured" (no layout yet, a hidden board, jsdom): that keeps the lanes, the
 * board's shape before this existed.
 */
export function boardStacks(width: number): boolean {
  return width > 0 && width < STACKED_BELOW_WIDTH;
}

// Narrower than this the board's toolbar is the compact one (#4384): the full
// row of controls wraps into three or four lines there.
export const COMPACT_TOOLBAR_BELOW_WIDTH = 900;

/** Whether a board this wide gets the compact toolbar. 0 means "not measured",
 * as in `boardStacks`, and keeps the full one. */
export function boardCompactsToolbar(width: number): boolean {
  return width > 0 && width < COMPACT_TOOLBAR_BELOW_WIDTH;
}

// The order the stacked board lists its statuses: the ones being worked on
// first (design section 2, frame 2b), then the ones that are not. Failed is not
// in the design's five sections, but a failed task always needs the owner, so
// it sits right after the active ones, open, and only while it holds a task.
// Backlog and Done start collapsed.
// A Record over the whole TaskStatus union, so a status added to it fails the
// build here instead of silently dropping its tasks off the stacked board.
// Claimed has no section: its tasks are listed under In progress.
const STACK_RANK: Record<TaskStatus, number | null> = {
  reviewing: 0,
  in_progress: 1,
  ready: 2,
  failed: 3,
  backlog: 4,
  done: 5,
  cancelled: 6,
  claimed: null,
};
export const STACK_ORDER: readonly TaskStatus[] = (Object.keys(STACK_RANK) as TaskStatus[])
  .filter((id) => STACK_RANK[id] !== null)
  .sort((a, b) => (STACK_RANK[a] ?? 0) - (STACK_RANK[b] ?? 0));

const COLLAPSED_BY_DEFAULT: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  "backlog",
  "done",
  "cancelled",
]);

/** One status of the board: the entry the strip, the left rail and the sections list. */
export interface StatusEntry {
  id: TaskStatus;
  title: string;
  count: number;
  /** A task in this status needs the owner: the entry carries a dot. */
  needsYou: boolean;
  /** How many of the status's tasks need the owner (the rail names it). */
  needsYouCount: number;
}

export interface StackSection {
  id: TaskStatus;
  title: string;
  /** The section's tasks in the shown order (Claimed folded into In progress). */
  tasks: Task[];
  /** Whether a task in it needs the owner (the board's "Needs me" definition). */
  needsYou: boolean;
  /** How many of its tasks need the owner. */
  needsYouCount: number;
}

/** The stacked board's sections for the board's (already filtered) tasks. */
export function stackSections(
  tasks: Task[],
  unblocks?: ReadonlyMap<number, number>,
  sort?: TaskSort,
): StackSection[] {
  const sections: StackSection[] = [];
  for (const id of STACK_ORDER) {
    const sectionTasks = boardColumnTasks(tasks, id, unblocks, sort);
    if ((id === "failed" || id === "cancelled") && sectionTasks.length === 0) continue;
    const needsYouCount = sectionTasks.filter((t) => needsYouReason(t) !== null).length;
    sections.push({
      id,
      title: BOARD_COLUMNS.find((c) => c.id === id)?.title ?? id,
      tasks: sectionTasks,
      needsYou: needsYouCount > 0,
      needsYouCount,
    });
  }
  return sections;
}

/**
 * Which sections start open: every section but Backlog and Done, plus the one
 * holding the selected task, so the card the user just tapped is never folded
 * away by the switch to stacked.
 */
export function initialOpenSections(selectedStatus: TaskStatus | null): Set<TaskStatus> {
  const open = new Set(STACK_ORDER.filter((id) => !COLLAPSED_BY_DEFAULT.has(id)));
  if (selectedStatus !== null) open.add(selectedStatus);
  return open;
}
