// The one order of the queue, for auto-claim, dispatch and the board:
//   1. "Do next", earliest mark first, each with the tasks it waits for ahead
//      of it;
//   2. `Priority:` high, normal, low;
//   3. tasks placed by hand, by `boardOrder`;
//   4. the others by how many open tasks they unblock, `boardOrder`, id.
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
}

export interface QueuePlace {
  /** Position among all open tasks, 0 first. */
  rank: number;
  priority: TaskPriority;
  /** The marked task whose "Do next" this one ranks with: itself, or one that
   * waits for it. Null when no mark applies. */
  doNextFor: number | null;
  /** On a marked task only: the first task it waits for that is in Backlog. */
  waitsInBacklog: number | null;
}

const PRIORITY_RANK: Record<TaskPriority, number> = { high: 0, normal: 1, low: 2 };

const ISSUE_URL_RE = /\/([^/]+)\/([^/]+)\/issues\/\d+$/;

function issueKey(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}#${number}`.toLowerCase();
}

function taskIssueKey(task: QueueTask): string | null {
  if (task.issueNumber === null || task.htmlUrl === null) return null;
  const match = ISSUE_URL_RE.exec(task.htmlUrl);
  return match ? issueKey(match[1], match[2], task.issueNumber) : null;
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
        unblocks: waiters.get(task.id)?.size ?? 0,
      },
    ]),
  );
  const unmarkedOrder = (a: QueueTask, b: QueueTask): number => {
    const x = entries.get(a.id)!;
    const y = entries.get(b.id)!;
    return (
      PRIORITY_RANK[x.priority] - PRIORITY_RANK[y.priority] ||
      Number(b.placedByHand) - Number(a.placedByHand) ||
      (a.placedByHand ? 0 : y.unblocks - x.unblocks) ||
      a.boardOrder - b.boardOrder ||
      a.id - b.id
    );
  };
  const sorted = [...openTasks].sort(unmarkedOrder);

  const places = new Map<number, QueuePlace>();
  const place = (task: QueueTask, doNextFor: number | null) => {
    places.set(task.id, {
      rank: places.size,
      priority: entries.get(task.id)!.priority,
      doNextFor,
      waitsInBacklog: null,
    });
  };

  // Blockers first, depth first from each mark. A task is visited once across
  // all marks, so the earliest mark counts and a cycle ends where it closes.
  const visited = new Set<number>();
  const marked = sorted
    .filter((t) => t.doNextAt !== null)
    .sort((a, b) => a.doNextAt! - b.doNextAt!);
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
        place(top.task, root.id);
      } else if (!visited.has(blocker.id)) {
        visited.add(blocker.id);
        stack.push({ task: blocker, next: 0 });
      }
    }
  }
  for (const task of sorted) if (!places.has(task.id)) place(task, null);

  // Named on every marked task, including one an earlier mark already covered.
  for (const root of marked) {
    const seen = new Set([root.id]);
    const queue = [root];
    for (let i = 0; i < queue.length; i++) {
      for (const blocker of blockersOf.get(queue[i].id) ?? []) {
        if (seen.has(blocker.id)) continue;
        seen.add(blocker.id);
        queue.push(blocker);
      }
    }
    const backlog = queue.find((t) => t.id !== root.id && t.status === "backlog");
    if (backlog) places.get(root.id)!.waitsInBacklog = backlog.id;
  }
  return places;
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
    return p.doNextFor === null && p.priority === own.priority;
  };
  const ranksAbove = (t: QueueTask) => {
    const p = places.get(t.id)!;
    return p.doNextFor !== null || PRIORITY_RANK[p.priority] < PRIORITY_RANK[own.priority];
  };
  const group = rest.filter(inGroup);
  const start = rest.filter(ranksAbove).length;
  const end = start + group.length;

  let notice: string | null = null;
  if (neighbour !== null && index < start) {
    const above = places.get(rest[start - 1].id)!;
    const what = above.doNextFor !== null ? "Do next" : above.priority;
    notice = `Priority: ${own.priority} stays below ${what} tasks`;
  } else if (neighbour !== null && index > end) {
    notice = `Priority: ${own.priority} stays above ${places.get(rest[end].id)!.priority} tasks`;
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
