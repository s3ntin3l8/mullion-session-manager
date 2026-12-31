// The groups inside a board column (#4495): which one a task belongs to, and the
// order the board shows them in. Presentation only: nothing here reorders the
// queue or writes a task.
import type { Task, TaskStatus } from "../api/index.js";
import { needsYouReason } from "../github/taskMasterSummary.js";
import { canStartNow } from "../tasksBoard.js";
import { isAwaitingMerge, isMergeUnconfirmed } from "./awaitingMerge.js";

export type TaskGroupId =
  | "proposed"
  | "backlog"
  | "running"
  | "queue"
  | "not-queued"
  | "on-hold"
  | "blocked"
  | "needs-you"
  | "in-review"
  | "changes"
  | "waiting-ci"
  | "merge-failed"
  | "waiting-merge"
  | "done";

export interface TaskGroupDef {
  id: TaskGroupId;
  title: string;
  /** Never drawn with a heading: the running tasks. */
  untitled?: boolean;
  /** Keeps its heading when it is the column's only group. */
  headingAlone?: boolean;
  /** Queue and Not queued: an empty one is drawn while the other holds a card,
   * so that card can be dropped into it. */
  keepEmpty?: boolean;
  unfoldable?: boolean;
  startsFolded?: boolean;
}

const REVIEW_HOLDS_FOR_WORKER: ReadonlySet<string> = new Set([
  "ci-failing",
  "merge-conflict",
  "rebase-needed",
  "pr-comments",
]);

function reviewingGroup(t: Task): TaskGroupId {
  if (needsYouReason(t) !== null) return "needs-you";
  if (
    t.pendingReviewReturn ||
    t.lastReviewVerdict === "changes-requested" ||
    t.reviewPhase === "rebasing" ||
    t.reviewPhase === "rebase-rate-limited" ||
    (t.autoApproveHold && REVIEW_HOLDS_FOR_WORKER.has(t.autoApproveHold))
  )
    return "changes";
  return t.approvalState === "auto-pending" ? "waiting-ci" : "in-review";
}

/** The group a task is in, or null in a column without groups. A value this
 * build does not know falls into the column's last matching group. */
export function taskGroup(t: Task): TaskGroupId | null {
  switch (t.status) {
    case "backlog":
      return t.proposalState === "proposed" ? "proposed" : "backlog";
    case "ready":
      if (canStartNow(t)) return t.startQueue ? "queue" : "not-queued";
      return t.blockedState === "blocked" ? "blocked" : "on-hold";
    case "in_progress":
      return "running";
    case "reviewing":
      return reviewingGroup(t);
    case "done":
      if ((t.mergeError && !t.mergeWaiting && !isMergeUnconfirmed(t)) || needsYouReason(t) !== null)
        return "merge-failed";
      return isAwaitingMerge(t) ? "waiting-merge" : "done";
    default:
      return null;
  }
}

// Board order, by column.
const COLUMN_GROUPS: Partial<Record<TaskStatus, readonly TaskGroupDef[]>> = {
  backlog: [
    { id: "proposed", title: "Proposed by Mullion", headingAlone: true },
    { id: "backlog", title: "Backlog" },
  ],
  in_progress: [{ id: "running", title: "Running", untitled: true }],
  ready: [
    { id: "queue", title: "Queue", keepEmpty: true },
    { id: "not-queued", title: "Not queued", keepEmpty: true },
    { id: "on-hold", title: "On hold", startsFolded: true },
    { id: "blocked", title: "Blocked", startsFolded: true },
  ],
  reviewing: [
    { id: "needs-you", title: "Needs you", headingAlone: true, unfoldable: true },
    { id: "in-review", title: "In review" },
    { id: "changes", title: "Changes or rebase" },
    { id: "waiting-ci", title: "Waiting for CI or merge", startsFolded: true },
  ],
  done: [
    {
      id: "merge-failed",
      title: "Merge failed or needs you",
      headingAlone: true,
      unfoldable: true,
    },
    { id: "waiting-merge", title: "Waiting for merge" },
    { id: "done", title: "Done" },
  ],
};

export interface TaskGroup {
  def: TaskGroupDef;
  /** In the order the column's list has them. */
  tasks: Task[];
}

/** A column's non-empty (or kept) groups in board order, or null for a column without any. */
export function columnGroups(status: TaskStatus, tasks: readonly Task[]): TaskGroup[] | null {
  const defs = COLUMN_GROUPS[status];
  if (!defs) return null;
  const byId = new Map<TaskGroupId | null, Task[]>();
  for (const task of tasks) {
    const id = taskGroup(task);
    const list = byId.get(id);
    if (list) list.push(task);
    else byId.set(id, [task]);
  }
  const startable = byId.has("queue") || byId.has("not-queued");
  return defs.flatMap((def) => {
    const members = byId.get(def.id) ?? (def.keepEmpty && startable ? [] : undefined);
    return members ? [{ def, tasks: members }] : [];
  });
}

/** Whether a group of a column with `count` groups is drawn with its heading. */
export function hasHeading(def: TaskGroupDef, count: number): boolean {
  return !def.untitled && (count > 1 || def.headingAlone === true);
}
