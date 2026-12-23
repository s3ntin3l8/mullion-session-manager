// The order ready tasks are auto-claimed, and queued ones dispatched, in:
// `Priority:` directive, then `boardOrder` (the queue position, which a drag changes), then how many open
// tasks each one unblocks, then id.

import { and, isNull, notInArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import { parseBlockedBy } from "./task-dependencies.js";
import { resolveTaskPriority, type TaskPriority } from "./task-priority-resolve.js";

export interface ClaimOrderRow {
  id: number;
  boardOrder: number;
  body: string | null;
  issueNumber: number | null;
  htmlUrl: string | null;
}

/** An open task, as far as "what does it wait on" goes. */
export interface ClaimOrderBlockedTask {
  id: number;
  dependencyCount: number | null;
  blockedBy: string | null;
}

export interface ClaimOrderContext {
  openTasks: readonly ClaimOrderBlockedTask[];
  onInvalidPriority?: (taskId: number, value: string) => void;
}

const PRIORITY_RANK: Record<TaskPriority, number> = { high: 0, normal: 1, low: 2 };

const ISSUE_URL_RE = /\/([^/]+)\/([^/]+)\/issues\/\d+$/;

function issueKey(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}#${number}`.toLowerCase();
}

/** A task row carries no repo of its own; its issue URL does. */
function rowIssueKey(row: ClaimOrderRow): string | null {
  if (row.issueNumber === null || row.htmlUrl === null) return null;
  const match = ISSUE_URL_RE.exec(row.htmlUrl);
  return match ? issueKey(match[1], match[2], row.issueNumber) : null;
}

/** Which open tasks name each issue as a blocker. */
function waitersByIssue(openTasks: readonly ClaimOrderBlockedTask[]): Map<string, Set<number>> {
  const waiters = new Map<string, Set<number>>();
  for (const task of openTasks) {
    // Same short-circuit as dependencyGate: a zero count means any stored
    // blockedBy is left over from an edge that has since been removed.
    if (task.dependencyCount === 0) continue;
    for (const blocker of parseBlockedBy(task.blockedBy) ?? []) {
      const key = issueKey(blocker.owner, blocker.repo, blocker.number);
      const set = waiters.get(key) ?? new Set<number>();
      waiters.set(key, set.add(task.id));
    }
  }
  return waiters;
}

/** `rows` sorted into claim order, as a new array. Pure. */
export function claimOrder<T extends ClaimOrderRow>(
  rows: readonly T[],
  context: ClaimOrderContext,
): T[] {
  const waiters = waitersByIssue(context.openTasks);
  return rows
    .map((row) => {
      const key = rowIssueKey(row);
      const waiting = key === null ? undefined : waiters.get(key);
      return {
        row,
        rank: PRIORITY_RANK[
          resolveTaskPriority(row.body, (value) => context.onInvalidPriority?.(row.id, value))
        ],
        unblocks: waiting ? waiting.size - (waiting.has(row.id) ? 1 : 0) : 0,
      };
    })
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        a.row.boardOrder - b.row.boardOrder ||
        b.unblocks - a.unblocks ||
        a.row.id - b.row.id,
    )
    .map((entry) => entry.row);
}

// Both sweeps run every tick, so each bad value is logged once per process,
// up to a cap on how many are remembered. Reaching the cap is logged once too.
const MAX_WARNED_PRIORITIES = 1000;
const warnedPriorities = new Set<string>();
let suppressionLogged = false;

/** The context `claimOrder` needs, read from the database. "Open" is any task
 * that is not archived, `done` or `failed`. */
export function readClaimOrderContext(app: FastifyInstance): ClaimOrderContext {
  return {
    openTasks: app.db
      .select({
        id: tasks.id,
        dependencyCount: tasks.dependencyCount,
        blockedBy: tasks.blockedBy,
      })
      .from(tasks)
      .where(and(notInArray(tasks.status, ["done", "failed"]), isNull(tasks.archivedAt)))
      .all(),
    onInvalidPriority: (taskId, value) => {
      const key = `${taskId}:${value}`;
      if (warnedPriorities.has(key)) return;
      if (warnedPriorities.size >= MAX_WARNED_PRIORITIES) {
        if (suppressionLogged) return;
        suppressionLogged = true;
        app.log.warn("[task-claim-order] further unknown Priority: warnings suppressed");
        return;
      }
      warnedPriorities.add(key);
      app.log.warn(
        { taskId, priority: value },
        "[task-claim-order] unknown Priority: value in the issue body — treating as normal",
      );
    },
  };
}

/** `claimOrder` with its context read from the database, which is skipped when
 * there is nothing to sort: both sweeps run every tick. */
export function claimOrderFromDb<T extends ClaimOrderRow>(
  app: FastifyInstance,
  rows: readonly T[],
): T[] {
  return rows.length === 0 ? [] : claimOrder(rows, readClaimOrderContext(app));
}
