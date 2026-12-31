// The one order of the queue, for auto-claim, dispatch and the board:
//   1. "Do next", earliest mark first, each with the tasks it waits for ahead
//      of it;
//      A Ready task of a marked epic ranks as marked at the epic's time;
//   2. work that continues earlier work;
//   3. `Priority:` high, normal, low;
//   4. the project's priority high, normal, low;
//   5. tasks placed by hand, by `boardOrder`;
//   6. the others by how many open tasks they unblock, `boardOrder`, id.
// Pure: no database and no DOM.

import { resolveTaskPriority, type TaskPriority } from "./task-priority.js";

export interface QueueBlocker {
  owner: string;
  repo: string;
  number: number;
}

/** An open task: not archived, `done`, `failed` or `cancelled`. */
export interface QueueTask {
  id: number;
  status: string;
  boardOrder: number;
  body: string | null;
  issueNumber: number | null;
  /** A task row carries no repo of its own; its issue URL does. */
  htmlUrl: string | null;
  dependencyCount: number | null;
  blockers: readonly QueueBlocker[];
  /** When it was marked "Do next" (epoch ms). */
  doNextAt: number | null;
  placedByHand: boolean;
  /** It continues earlier work (a retry or a resume). */
  resumeQueued?: boolean;
  /** Its project's priority; unset means normal. */
  projectPriority?: string | null;
  parentIssueNumber?: number | null;
  parentIssueRepo?: string | null;
  /** When its epic was marked "Do next" (epoch ms). */
  epicDoNextAt?: number | null;
}

export interface QueuePlace {
  /** Position among all open tasks, 0 first. */
  rank: number;
  priority: TaskPriority;
  projectPriority: TaskPriority;
  continued: boolean;
  /** The epic mark this one ranks with, as `epicKeyFor` names it. Null when it
   * ranks with no mark, or with a task's own. */
  doNextEpic: string | null;
  /** The marked task whose "Do next" this one ranks with: itself, or one that
   * waits for it. Null when no mark applies. */
  doNextFor: number | null;
  /** On a marked task only: the first task it waits for that is in Backlog. */
  waitsInBacklog: number | null;
}

const PRIORITY_RANK: Record<TaskPriority, number> = { high: 0, normal: 1, low: 2 };

const ISSUE_URL_RE = /\/([^/]+)\/([^/]+)\/issues\/\d+$/;

function projectPriorityOf(value: string | null | undefined): TaskPriority {
  return value === "high" || value === "low" ? value : "normal";
}

/** One epic's key: "owner/repo#number", lower case. */
export function epicKeyFor(repo: string, number: number): string {
  return `${repo}#${number}`.toLowerCase();
}

/** The mark a task ranks with: its own time, else its epic's while it is Ready. */
function markOf(task: QueueTask): { at: number; epic: string | null } | null {
  if (task.doNextAt !== null) return { at: task.doNextAt, epic: null };
  if (task.status !== "ready") return null;
  if (task.epicDoNextAt == null || !task.parentIssueRepo || task.parentIssueNumber == null) {
    return null;
  }
  return { at: task.epicDoNextAt, epic: epicKeyFor(task.parentIssueRepo, task.parentIssueNumber) };
}

function issueKey(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}#${number}`.toLowerCase();
}

function taskIssueKey(task: QueueTask): string | null {
  if (task.issueNumber === null || task.htmlUrl === null) return null;
  const match = ISSUE_URL_RE.exec(task.htmlUrl);
  return match ? issueKey(match[1], match[2], task.issueNumber) : null;
}

interface BacklogDistance {
  id: number;
  /** Blocker edges from the task to it; 0 for a Backlog task itself. */
  distance: number;
}

/**
 * For each task that is in Backlog or waits for one that is: the nearest such
 * task, the first in blocker order among equally near ones. One walk for all
 * tasks, since an epic's mark can mark hundreds of them.
 */
function nearestBacklog(
  openTasks: readonly QueueTask[],
  blockersOf: ReadonlyMap<number, readonly QueueTask[]>,
  waiters: ReadonlyMap<number, ReadonlySet<number>>,
): Map<number, BacklogDistance> {
  const distance = new Map<number, number>();
  const nearestFirst: number[] = [];
  const reach = (id: number, at: number) => {
    if (distance.has(id)) return;
    distance.set(id, at);
    nearestFirst.push(id);
  };
  for (const task of openTasks) if (task.status === "backlog") reach(task.id, 0);
  for (let i = 0; i < nearestFirst.length; i++) {
    const at = distance.get(nearestFirst[i])! + 1;
    for (const waiter of waiters.get(nearestFirst[i]) ?? []) reach(waiter, at);
  }

  const found = new Map<number, BacklogDistance>();
  for (const id of nearestFirst) {
    const at = distance.get(id)!;
    const via =
      at === 0 ? undefined : blockersOf.get(id)!.find((b) => distance.get(b.id) === at - 1);
    found.set(id, { id: via ? found.get(via.id)!.id : id, distance: at });
  }
  return found;
}

/** Each open task's place in the queue. Linear in tasks and blocker edges. */
export function queueOrder(
  openTasks: readonly QueueTask[],
  onInvalidPriority?: (taskId: number, value: string) => void,
): Map<number, QueuePlace> {
  const byIssue = new Map<string, QueueTask>();
  for (const task of openTasks) {
    const key = taskIssueKey(task);
    if (key !== null) byIssue.set(key, task);
  }

  const blockersOf = new Map<number, QueueTask[]>();
  const waiters = new Map<number, Set<number>>();
  for (const task of openTasks) {
    // Same short-circuit as dependencyGate: a zero count means any stored
    // blocker is left over from an edge that has since been removed.
    if (task.dependencyCount === 0) continue;
    const found: QueueTask[] = [];
    for (const b of task.blockers) {
      const blocker = byIssue.get(issueKey(b.owner, b.repo, b.number));
      if (!blocker || blocker.id === task.id) continue;
      found.push(blocker);
      waiters.set(blocker.id, (waiters.get(blocker.id) ?? new Set()).add(task.id));
    }
    blockersOf.set(task.id, found);
  }

  const entries = new Map(
    openTasks.map((task) => [
      task.id,
      {
        task,
        priority: resolveTaskPriority(task.body, (value) => onInvalidPriority?.(task.id, value)),
        projectPriority: projectPriorityOf(task.projectPriority),
        unblocks: waiters.get(task.id)?.size ?? 0,
        continued: task.status === "ready" && task.resumeQueued === true,
      },
    ]),
  );
  const unmarkedOrder = (a: QueueTask, b: QueueTask): number => {
    const x = entries.get(a.id)!;
    const y = entries.get(b.id)!;
    return (
      Number(y.continued) - Number(x.continued) ||
      PRIORITY_RANK[x.priority] - PRIORITY_RANK[y.priority] ||
      PRIORITY_RANK[x.projectPriority] - PRIORITY_RANK[y.projectPriority] ||
      Number(b.placedByHand) - Number(a.placedByHand) ||
      (a.placedByHand ? 0 : y.unblocks - x.unblocks) ||
      a.boardOrder - b.boardOrder ||
      a.id - b.id
    );
  };
  const sorted = [...openTasks].sort(unmarkedOrder);

  const places = new Map<number, QueuePlace>();
  const place = (task: QueueTask, doNextFor: number | null, doNextEpic: string | null) => {
    const entry = entries.get(task.id)!;
    places.set(task.id, {
      rank: places.size,
      priority: entry.priority,
      projectPriority: entry.projectPriority,
      continued: entry.continued,
      doNextEpic,
      doNextFor,
      waitsInBacklog: null,
    });
  };

  // Blockers first, depth first from each mark. A task is visited once across
  // all marks, so the earliest mark counts and a cycle ends where it closes.
  const visited = new Set<number>();
  // The sort is stable: tasks of one epic mark keep the order they had.
  const marks = new Map(sorted.map((t) => [t.id, markOf(t)]));
  const marked = sorted
    .filter((t) => marks.get(t.id) !== null)
    .sort((a, b) => marks.get(a.id)!.at - marks.get(b.id)!.at);
  for (const root of marked) {
    if (visited.has(root.id)) continue;
    visited.add(root.id);
    const stack = [{ task: root, next: 0 }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top.next === 0) blockersOf.get(top.task.id)?.sort(unmarkedOrder);
      const blocker = blockersOf.get(top.task.id)?.[top.next++];
      if (!blocker) {
        stack.pop();
        place(top.task, root.id, marks.get(root.id)!.epic);
      } else if (!visited.has(blocker.id)) {
        visited.add(blocker.id);
        stack.push({ task: blocker, next: 0 });
      }
    }
  }
  for (const task of sorted) if (!places.has(task.id)) place(task, null, null);

  // Named on every marked task, including one an earlier mark already covered.
  const backlog = marked.length > 0 ? nearestBacklog(openTasks, blockersOf, waiters) : null;
  for (const root of marked) {
    // The first of its blockers that is nearest to a Backlog task leads there.
    let best: BacklogDistance | undefined;
    for (const blocker of blockersOf.get(root.id) ?? []) {
      const found = backlog!.get(blocker.id);
      if (found && (!best || found.distance < best.distance)) best = found;
    }
    // A cycle can lead back to a marked task that is in Backlog itself.
    if (best && best.id !== root.id) places.get(root.id)!.waitsInBacklog = best.id;
  }
  return places;
}

/** Cards of one group can be ordered by hand among themselves. */
export function groupRank(
  place: Pick<QueuePlace, "continued" | "priority" | "projectPriority">,
): number {
  const own = PRIORITY_RANK[place.priority] * 3 + PRIORITY_RANK[place.projectPriority];
  return place.continued ? own : own + 9;
}

/** Why a card stays `side` the card it was dropped beyond. */
function outsideNotice(own: QueuePlace, other: QueuePlace, side: "above" | "below"): string {
  if (other.doNextFor !== null) return `Priority: ${own.priority} stays below Do next tasks`;
  if (other.continued !== own.continued)
    return `Continued work stays ${side === "above" ? "above" : "below"} the other tasks`;
  if (other.priority !== own.priority) {
    return `Priority: ${own.priority} stays ${side} ${other.priority} tasks`;
  }
  return `Project priority ${own.projectPriority} stays ${side} tasks of ${other.projectPriority} priority projects`;
}

/** The neighbour a card was dropped next to; neither means the bottom. */
export interface QueueDropTarget {
  beforeTaskId?: number | null;
  afterTaskId?: number | null;
}

export interface PlacementPlan {
  /** New positions, for the cards that are now placed by hand. */
  writes: { id: number; boardOrder: number }[];
  /** Why the card did not land where it was dropped. */
  notice: string | null;
}

/**
 * Where a drop lands in one column's queue. `column` is that column in queue
 * order, the dropped card included. The card stays inside its own group (same
 * `Priority:`, no "Do next"); it and the cards above it there are stored as
 * placed by hand in the order shown. Null when the neighbour is not in the
 * column.
 */
export function planPlacement(
  column: readonly QueueTask[],
  places: ReadonlyMap<number, QueuePlace>,
  taskId: number,
  target: QueueDropTarget,
): PlacementPlan | null {
  const dragged = column.find((t) => t.id === taskId);
  if (!dragged) return null;
  const rest = column.filter((t) => t.id !== taskId);
  const neighbour = target.beforeTaskId ?? target.afterTaskId ?? null;
  let index = rest.length;
  if (neighbour === taskId) return { writes: [], notice: null };
  if (neighbour !== null) {
    const at = rest.findIndex((t) => t.id === neighbour);
    if (at === -1) return null;
    index = target.beforeTaskId != null ? at : at + 1;
  }
  const own = places.get(taskId)!;
  if (own.doNextFor !== null) {
    return { writes: [], notice: "Do next tasks keep the order they were marked in" };
  }
  const inGroup = (t: QueueTask) => {
    const p = places.get(t.id)!;
    return p.doNextFor === null && groupRank(p) === groupRank(own);
  };
  const ranksAbove = (t: QueueTask) => {
    const p = places.get(t.id)!;
    return p.doNextFor !== null || groupRank(p) < groupRank(own);
  };
  const group = rest.filter(inGroup);
  const start = rest.filter(ranksAbove).length;
  const end = start + group.length;

  let notice: string | null = null;
  if (neighbour !== null && index < start) {
    notice = outsideNotice(own, places.get(rest[start - 1].id)!, "below");
  } else if (neighbour !== null && index > end) {
    notice = outsideNotice(own, places.get(rest[end].id)!, "above");
  }
  const slot = Math.min(Math.max(index, start), end) - start;
  const next = [...group.slice(0, slot), dragged, ...group.slice(slot)];
  return {
    writes: next
      .filter((t, i) => i <= slot || t.placedByHand)
      .map((t, i) => ({ id: t.id, boardOrder: i })),
    notice,
  };
}
