// Pure column/order/drag logic for the task board (Phase 6 Task Master,
// 6.5/#218 — originally TasksPanel.tsx, now UnifiedBoard.tsx's task columns)
// — split into its own module for the same react-refresh/
// only-export-components reason kanban.ts documents, and so it's directly
// unit-testable without mounting anything.
import { isSlotWaitDetail } from "../../src/shared/constants.js";
import type { SavedViewSortBy, SavedViewSortDir } from "../../src/shared/saved-task-views.js";
import { queueOrder, type QueuePlace } from "../../src/shared/task-queue-order.js";
import { computeReorder } from "./reorder.js";
import type { ReorderItem } from "./reorder.js";
import { TASK_STATUSES } from "./api/index.js";
import type { Task, TaskStatus } from "./api/index.js";
import { isFileOverlapHeld } from "./taskStatusModel.js";

export const TASK_COLUMNS: { id: TaskStatus; title: string }[] = [
  { id: "backlog", title: "Backlog" },
  { id: "ready", title: "Ready" },
  { id: "claimed", title: "Claimed" },
  { id: "in_progress", title: "In Progress" },
  { id: "reviewing", title: "Reviewing" },
  { id: "done", title: "Done" },
  { id: "failed", title: "Failed" },
  { id: "cancelled", title: "Cancelled" },
];

// #2841 — Claimed is a transient state ("queued, waiting for a free slot"), not a
// place a task lives, so the board shows it inside In progress with a Queued badge.
// This is a display fold only: the status itself, the drag rules and every server
// transition are unchanged. BOARD_COLUMNS is what the board and the phone strip render;
// TASK_COLUMNS (every status) is still the shape of the per-status counts, which
// foldClaimedCounts then folds, so do not add a Claimed chip back to the strip.
export const BOARD_COLUMNS: { id: TaskStatus; title: string }[] = TASK_COLUMNS.filter(
  (c) => c.id !== "claimed",
);

/** The board column a status is shown in. */
export function boardColumnOf(status: TaskStatus): TaskStatus {
  return status === "claimed" ? "in_progress" : status;
}

// Exhaustive over TaskStatus's closed union (no `default` branch) — an
// unhandled status added to TASK_STATUSES without a matching case here is a
// `make typecheck` failure ("not all code paths return a value"), the same
// convention kanban.ts's columnForSession follows for SessionSeverity.
export function statusLabel(status: TaskStatus): string {
  switch (status) {
    case "backlog":
      return "Backlog";
    case "ready":
      return "Ready";
    case "claimed":
      return "Claimed";
    case "in_progress":
      return "In Progress";
    case "reviewing":
      return "Reviewing";
    case "done":
      return "Done";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
  }
}

export type DropAction = "reorder" | "status" | "claim" | "unclaim" | "refuse";

/**
 * What dropping a card of `status` on the board column `column` does. The one
 * rule both the drop handler and the column highlight use, so a column is
 * highlighted exactly when a drop on it works.
 *
 * The plain PATCH endpoint only writes backlog <-> ready ("status"); claiming
 * and unclaiming have endpoints of their own. A running card is never moved.
 */
export function dropAction(
  status: TaskStatus,
  column: TaskStatus,
  taskMasterEnabled: boolean,
): DropAction {
  if (status === "in_progress") return "refuse";
  if (boardColumnOf(status) === column) return "reorder";
  if (status === "backlog" && column === "ready") return "status";
  if (status === "ready" && column === "backlog") return "status";
  if (status === "ready" && column === "in_progress") {
    return taskMasterEnabled ? "claim" : "refuse";
  }
  if (status === "claimed" && column === "ready") return "unclaim";
  return "refuse";
}

/** The index the "Queued" divider drops at: above everything in its column. */
export const FRONT_OF_QUEUE = -1;

/**
 * The queued task a claim dropped at `visibleIndex` of the In progress column
 * goes before, or null for the back of the queue. `scope` is the list that
 * column rendered from (filtered, or one lane). A drop above or on the running
 * cards, or on the divider, is the front of the whole queue, hidden tasks
 * included.
 */
export function claimBeforeId(
  allTasks: Task[],
  scope: Task[],
  visibleIndex: number,
): number | null {
  const running = orderTasksForColumn(scope, "in_progress").length;
  const target =
    visibleIndex < running
      ? orderTasksForColumn(allTasks, "claimed")[0]
      : orderTasksForColumn(scope, "claimed")[visibleIndex - running];
  return target?.id ?? null;
}

const isOpen = (t: Task) =>
  t.archivedAt === null && t.status !== "done" && t.status !== "failed" && t.status !== "cancelled";

function queuePlaces(tasks: readonly Task[]): Map<number, QueuePlace> {
  return queueOrder(
    tasks.filter(isOpen).map((t) => ({
      ...t,
      doNextAt: t.doNextAt ? Date.parse(t.doNextAt) : null,
    })),
  );
}

/**
 * `tasks` with each open one's place in the queue on it. Worked out over the
 * whole list, so a column, a lane or a filtered view keeps the order the server
 * claims in even when it hides a task's blockers or waiters.
 */
export function withQueuePlaces(tasks: readonly Task[]): Task[] {
  const places = queuePlaces(tasks);
  return tasks.map((t) => ({ ...t, queue: places.get(t.id) ?? null }));
}

/** The columns whose order is the queue's (shared/task-queue-order.ts). */
export const isQueueStatus = (status: TaskStatus): status is "ready" | "claimed" =>
  status === "ready" || status === "claimed";

// Groups + orders tasks by their persisted boardOrder (Phase 6's own
// render/ordering tier, distinct from status). Unlike kanban.ts's sessions
// (which have no server-side order at all, hence its own client-only
// `kanbanOrder`), a task's order is already a real column — this just sorts
// by it, with `id` as a stable tiebreaker for equal/default boardOrder
// values (e.g. two tasks both left at the 0 default). Ready and Claimed follow
// the queue's order instead.
export function orderTasksForColumn(tasks: Task[], status: TaskStatus): Task[] {
  if (isQueueStatus(status)) {
    const column = tasks.filter((t) => t.status === status);
    // Not placed yet (withQueuePlaces): the list given is the whole context.
    const places = column.some((t) => t.queue === undefined) ? queuePlaces(tasks) : null;
    const rank = (t: Task) =>
      (places ? places.get(t.id) : t.queue)?.rank ?? Number.MAX_SAFE_INTEGER;
    return column.sort((a, b) => rank(a) - rank(b) || a.id - b.id);
  }
  // Proposals (issues Mullion's own bot filed) lead the backlog: they wait on a
  // human, and the column shows them under their own heading.
  const proposed = (t: Task) => (status === "backlog" && t.proposalState === "proposed" ? 0 : 1);
  return tasks
    .filter((t) => t.status === status)
    .sort((a, b) => proposed(a) - proposed(b) || a.boardOrder - b.boardOrder || a.id - b.id);
}

/**
 * The timestamp that means "how long has this been in this status": the card's
 * age, and what "Sort by: Time in status" compares. queuedAt for claimed (queued
 * for a slot; claimedAt is null until dispatch starts it), claimedAt for
 * in_progress (the current worker spell), reviewingAt while reviewing,
 * completedAt once settled, createdAt otherwise. A failed task falls in that
 * last group for want of a failedAt column, so the card says "created".
 */
export function statusTimestamp(task: Task): string | null {
  switch (task.status) {
    case "claimed":
      return task.queuedAt;
    case "in_progress":
      return task.claimedAt;
    case "reviewing":
      return task.reviewingAt;
    case "done":
    case "cancelled":
      return task.completedAt;
    case "backlog":
    case "ready":
    case "failed":
      return task.createdAt;
  }
}

/** How the board shows each status. It never changes `boardOrder`. */
export interface TaskSort {
  by: SavedViewSortBy;
  dir: SavedViewSortDir;
}

export const QUEUE_ORDER: TaskSort = { by: "queue", dir: "newest" };

/** A stored sort; anything unknown means queue order, newest first. */
export function readTaskSort(by: unknown, dir: unknown): TaskSort {
  return {
    by: by === "issue" || by === "time" ? by : QUEUE_ORDER.by,
    dir: dir === "oldest" ? "oldest" : QUEUE_ORDER.dir,
  };
}

// Tasks without the value come last in both directions; equal ones return 0, so
// a stable sort over a queue-ordered list leaves them in queue order.
function compareBySort(sort: TaskSort): (a: Task, b: Task) => number {
  const value = (t: Task): number | null => {
    if (sort.by === "issue") return t.issueNumber;
    const at = statusTimestamp(t);
    return at ? Date.parse(at) : null;
  };
  const sign = sort.dir === "newest" ? -1 : 1;
  return (a, b) => {
    const x = value(a);
    const y = value(b);
    if (x === null || y === null) return Number(x === null) - Number(y === null);
    return sign * (x - y);
  };
}

// What one board column lists: the tasks of its status, plus Claimed ones in In
// progress (after the running ones: queued work is waiting behind them). Each group
// keeps its own order (orderTasksForColumn).
// `unblocks` (the "Unblocks others" filter) lists the highest count first instead,
// and a `sort` other than queue order replaces both. Either stays inside the same
// groups: running before queued, proposals before the backlog.
export function boardColumnTasks(
  tasks: Task[],
  columnId: TaskStatus,
  unblocks?: ReadonlyMap<number, number>,
  sort: TaskSort = QUEUE_ORDER,
): Task[] {
  const compare =
    sort.by !== "queue"
      ? compareBySort(sort)
      : unblocks && ((a: Task, b: Task) => (unblocks.get(b.id) ?? 0) - (unblocks.get(a.id) ?? 0));
  const ordered = (status: TaskStatus) => {
    const list = orderTasksForColumn(tasks, status);
    if (!compare) return list;
    const proposed = (t: Task) => (status === "backlog" && t.proposalState === "proposed" ? 0 : 1);
    return list.sort((a, b) => proposed(a) - proposed(b) || compare(a, b));
  };
  if (columnId !== "in_progress") return ordered(columnId);
  return [...ordered("in_progress"), ...ordered("claimed")];
}

const awaitsWork = (t: Task) => t.archivedAt === null && t.proposalState !== "proposed";

/**
 * A Ready task with nothing of its own in the way: the "Can start now" view. Ready
 * cards carry a queue number by the same test, less projects with auto-claim off.
 */
export function canStartNow(t: Task, now = Date.now()): boolean {
  return (
    t.status === "ready" &&
    awaitsWork(t) &&
    t.blockedState === "clear" &&
    !isFileOverlapHeld(t) &&
    !(t.rateLimitUntil && Date.parse(t.rateLimitUntil) > now)
  );
}

/**
 * Each claimable queued task's place in line, starting at 1: "Do next" tasks
 * (and what they wait for) first, whether queued or Ready; then Claimed tasks in
 * the order dispatch takes them, then Ready ones in the order auto-claim does.
 * A task the sweeps would skip now (archived, unapproved, blocked, a Ready one
 * not yet checked, rate-limit parked, in a project with auto-claim off, held or
 * failing at dispatch) has no place.
 * One exception: a task waiting only for capacity (a full host or project, or
 * the review limit) keeps its number, though a later task or retry can start
 * before it.
 */
export function queuePositions(
  tasks: Task[],
  now = Date.now(),
  autoClaimOff: ReadonlySet<number> = new Set(),
): Map<number, number> {
  const placed = tasks.some((t) => t.queue === undefined) ? withQueuePlaces(tasks) : tasks;
  // Every dispatch hold leaves its reason on the row.
  const claimed = orderTasksForColumn(placed, "claimed").filter(
    (t) =>
      awaitsWork(t) &&
      t.blockedState !== "blocked" &&
      (t.failureReason === null || isSlotWaitDetail(t.failureReason)),
  );
  const ready = orderTasksForColumn(placed, "ready").filter(
    (t) => canStartNow(t, now) && !autoClaimOff.has(t.projectId),
  );
  // Auto-claim queues a marked Ready task even while the slots are full.
  const marked = (t: Task) => t.queue?.doNextFor != null;
  const line = [
    ...[...claimed, ...ready].filter(marked).sort((a, b) => a.queue!.rank - b.queue!.rank),
    ...claimed.filter((t) => !marked(t)),
    ...ready.filter((t) => !marked(t)),
  ];
  return new Map(line.map((t, i) => [t.id, i + 1]));
}

/** Per-status counts as the board shows them: queued tasks count under In progress. */
export function foldClaimedCounts(counts: Record<TaskStatus, number>): Record<TaskStatus, number> {
  return { ...counts, in_progress: counts.in_progress + counts.claimed, claimed: 0 };
}

// Maps each TaskStatus to a stable numeric index so reorder.ts's
// computeReorder (whose ReorderItem.groupId is `number | null`, matching
// WorkspaceSwitcher.tsx's own numeric group ids) can be reused for the
// reindex math here too, rather than reimplementing it. Purely an
// implementation detail of this function — never exposed.
const STATUS_INDEX: Record<TaskStatus, number> = Object.fromEntries(
  TASK_STATUSES.map((status, index) => [status, index]),
) as Record<TaskStatus, number>;

export interface TaskReorderUpdate {
  id: number;
  status: TaskStatus;
  boardOrder: number;
}

// Computes the {id, status, boardOrder} writes needed after dragging
// `draggedId` to `targetIndex` within `targetStatus`'s column — cross-column
// (status change) or same-column (pure reindex), both handled by
// computeReorder's own source/target-bucket logic (WorkspaceSwitcher.tsx's
// precedent: a real, persisted reorder, not kanban.ts's in-memory-only
// `kanbanOrder`). Callers are expected to only invoke this for a
// `targetStatus` that dropAction allows — this function itself doesn't
// enforce that, since it has no way to also validate the *source* status
// without the caller's context (a card already sitting in a non-drag-
// editable column, e.g. reordering within "claimed", still needs the same
// reindex math; only *changing* status is restricted).
export function computeTaskReorder(
  tasks: Task[],
  draggedId: number,
  targetStatus: TaskStatus,
  targetIndex: number,
): TaskReorderUpdate[] {
  // Hermes review, PR #477 — computeReorder's own bucketOf sorts by
  // `position` (boardOrder) but breaks ties by whatever order `tasks`
  // arrived in, which for the live store is GET /api/tasks's own
  // `ORDER BY status, boardOrder, createdAt` — not the same tiebreak
  // orderTasksForColumn uses to actually render the column (boardOrder,
  // then id). Two tasks sharing a boardOrder (e.g. both left at the column
  // default of 0) could therefore reindex into a different order than what
  // was on screen. Pre-sorting here with the exact same (boardOrder, id)
  // comparator as orderTasksForColumn makes the two agree.
  const sorted = [...tasks].sort((a, b) => a.boardOrder - b.boardOrder || a.id - b.id);
  const items: ReorderItem[] = sorted.map((t) => ({
    id: t.id,
    groupId: STATUS_INDEX[t.status],
    position: t.boardOrder,
  }));
  const updates = computeReorder(items, draggedId, targetIndex, STATUS_INDEX[targetStatus]);
  return updates.map((u) => ({
    id: u.id,
    status: TASK_STATUSES[u.groupId as number],
    boardOrder: u.position,
  }));
}

// A project filter renders a column from a subset of `tasks` (see
// UnifiedBoard.tsx's `visibleTasks`), but computeTaskReorder above must
// still run against the FULL, unfiltered column — it reindexes every task
// in the target bucket, including ones a filter is currently hiding, and
// running it against only the visible subset would silently drop those
// hidden tasks' boardOrder right off the end of the column. TaskColumn's
// own onDrop only ever hands back an index into whatever list it rendered
// (`unified-board/TaskColumn.tsx`), so a filtered drop needs that visible
// index translated into what it would have been against the full column
// before it reaches computeTaskReorder.
//
// This does NOT correct computeReorder's own index semantics (`reorder.ts`'s
// bucketOf excludes the dragged item before splicing at `targetIndex`) — it
// reproduces them. `full` here, like `visibleTasks` passed in, still
// includes the dragged task; an anchor-id lookup against it therefore lands
// on the exact same index computeTaskReorder already expects when no filter
// is active, by construction (visibleTasks === full then, so
// `full.findIndex(anchor) === visibleIndex` trivially). Do not try to also
// account for the dragged item's own position — that's computeReorder's
// job, not this one's.
export function absoluteDropIndex(
  allTasks: Task[],
  visibleTasks: Task[],
  targetStatus: TaskStatus,
  visibleIndex: number,
): number {
  const full = orderTasksForColumn(allTasks, targetStatus);
  const visibleColumn = orderTasksForColumn(visibleTasks, targetStatus);
  if (visibleIndex >= visibleColumn.length) return full.length;
  const anchor = visibleColumn[visibleIndex];
  const found = full.findIndex((t) => t.id === anchor.id);
  return found === -1 ? full.length : found;
}

/**
 * What a drop at `visibleIndex` of a Ready or queued column lands next to, as
 * the place endpoint takes it; empty is the bottom. `scope` is the list that
 * column rendered from. Dragged downwards, a card lands after the one it was
 * dropped on, else before it.
 */
export function dropNeighbour(
  scope: Task[],
  draggedId: number,
  targetStatus: TaskStatus,
  visibleIndex: number,
): { beforeTaskId?: number; afterTaskId?: number } {
  const column = orderTasksForColumn(scope, targetStatus);
  const from = column.findIndex((t) => t.id === draggedId);
  const target = column[Math.max(0, visibleIndex)];
  if (!target) return {};
  if (target.id === draggedId) return { beforeTaskId: draggedId };
  return from !== -1 && from < visibleIndex
    ? { afterTaskId: target.id }
    : { beforeTaskId: target.id };
}

// Phone board: four segments instead of one chip per status. Active folds In
// Progress (which already holds the queued tasks) and Reviewing, Done folds
// Failed and Cancelled, so the control fits a 390px phone without scrolling. A segment shows
// all of its statuses' columns, stacked (mobile.css stacks .kanban-unified-columns).
export type PhoneSegmentId = "backlog" | "ready" | "active" | "done";

export const PHONE_SEGMENTS: readonly {
  id: PhoneSegmentId;
  title: string;
  statuses: readonly TaskStatus[];
}[] = [
  { id: "backlog", title: "Backlog", statuses: ["backlog"] },
  { id: "ready", title: "Ready", statuses: ["ready"] },
  { id: "active", title: "Active", statuses: ["in_progress", "reviewing"] },
  { id: "done", title: "Done", statuses: ["done", "failed", "cancelled"] },
];

/** Tasks in a segment, from per-status counts that already fold Claimed. */
export function phoneSegmentCount(
  counts: Record<TaskStatus, number>,
  segment: { statuses: readonly TaskStatus[] },
): number {
  return segment.statuses.reduce((sum, status) => sum + counts[status], 0);
}

// Opens on Active, then Ready, when they hold something (the same "what can I
// act on" order: In Progress, Reviewing, Ready), else the first non-empty
// offered segment, else Ready (where a new task lands).
export function defaultPhoneSegment(
  counts: Record<TaskStatus, number>,
  available: readonly PhoneSegmentId[],
): PhoneSegmentId {
  const count = (id: PhoneSegmentId) =>
    phoneSegmentCount(
      counts,
      PHONE_SEGMENTS.find((s) => s.id === id)!,
    );
  const usable = (id: PhoneSegmentId) => available.includes(id) && count(id) > 0;
  return (
    (["active", "ready"] as const).find(usable) ??
    available.find((id) => count(id) > 0) ??
    (available.includes("ready") ? "ready" : (available[0] ?? "ready"))
  );
}

// The phone's lanes (#3014) that hold a task needing the owner, for the strip's
// dot. `needsYou` is the one definition (taskMasterSummary.ts's needsYouReason),
// passed in so this module stays free of it.
export function phoneSegmentsNeedingYou(
  tasks: readonly Task[],
  needsYou: (task: Task) => boolean,
): Set<PhoneSegmentId> {
  const out = new Set<PhoneSegmentId>();
  for (const task of tasks) {
    if (!needsYou(task)) continue;
    const column = boardColumnOf(task.status);
    const segment = PHONE_SEGMENTS.find((s) => s.statuses.includes(column));
    if (segment) out.add(segment.id);
  }
  return out;
}

// The lane the phone board opens on (#3014): the first lane, in strip order,
// that holds a task needing the owner; without one, defaultPhoneSegment.
export function openingPhoneSegment(
  counts: Record<TaskStatus, number>,
  available: readonly PhoneSegmentId[],
  needingYou: ReadonlySet<PhoneSegmentId>,
): PhoneSegmentId {
  return available.find((id) => needingYou.has(id)) ?? defaultPhoneSegment(counts, available);
}
