// The base-conflict repeats (#4352): a rebased branch is checked against the
// freshly fetched base before it is pushed (task-push route) or handed to
// review (the conflict round's handoff), and the worker is asked to rebase
// again while the answer is still cheap. At most
// MAX_BASE_CONFLICT_REPEATS per rebase attempt or conflict round, counted on
// the task row. Separate from the rebase, review-round and nudge budgets.
import { and, eq, lt, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import { fetchedHeadMergesIntoBase, type BaseMergeCheck } from "./git-merge-check.js";
import { viaRemote } from "./host-git.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import type { SessionInfo } from "./pty-manager.js";
import { turnEndedOnApiError, type SessionStatus } from "./session-status.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { NUDGE_TURN_GRACE_MS } from "./task-nudge.js";
import { isTaskInRateLimitGrace, roundEndedInRateLimit } from "./task-rate-limit-grace.js";
import { readBranchTip } from "./task-rebase-ancestry.js";
import { promptLiveTaskWorker } from "./task-reseed.js";

type TaskRow = typeof tasks.$inferSelect;
type Conflicts = Extract<BaseMergeCheck, { state: "conflicts" }>;

export const MAX_BASE_CONFLICT_REPEATS = 2;

/** Written when a new rebase attempt or auto-return round starts. */
export const CLEARED_BASE_CONFLICT_REPEATS = {
  baseConflictRepeats: 0,
  baseConflictRepeatAt: null,
  baseConflictRepeatTurnEnd: null,
} as const;

const LISTED_PATHS = 20;

/**
 * Whether the task branch tip on `hostId` merges into the freshly fetched
 * base. Never throws: an unreadable tip, a failed fetch, an unreachable host
 * or an agent that predates the check is `unknown`.
 */
export async function checkTaskBranchMergesIntoBase(
  app: FastifyInstance,
  task: Pick<TaskRow, "id" | "worktreePath" | "branchName">,
  hostId: string,
): Promise<BaseMergeCheck> {
  const { worktreePath: cwd, branchName: branch } = task;
  if (!cwd || !branch) return { state: "unknown" };
  try {
    const head = (await readBranchTip(app, hostId, cwd, branch))?.toLowerCase();
    if (!head) return { state: "unknown" };
    if (hostId === LOCAL_HOST_ID) return await fetchedHeadMergesIntoBase(cwd, head);
    const res = await viaRemote(
      app,
      hostId,
      (client) => client.git.baseRef(cwd, head, { merge: true }),
      "git",
    );
    // An older agent answers without `merge`.
    const merge = res.ok ? res.value.merge : undefined;
    if (merge?.state === "clean") return merge;
    if (merge?.state === "conflicts" && Array.isArray(merge.paths)) return merge;
    return { state: "unknown" };
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id },
      "task base-conflict check: could not check the branch against the base",
    );
    return { state: "unknown" };
  }
}

/** What the worker is told, up to the last step, which differs per caller. */
export function baseConflictGuidance(check: Conflicts, then: string, feature = false): string {
  const shown = check.paths.slice(0, LISTED_PATHS).map((p) => `\`${p}\``);
  const extra = check.paths.length - shown.length;
  const paths =
    shown.length === 0 ? "" : `: ${shown.join(", ")}${extra > 0 ? ` and ${extra} more` : ""}`;
  if (feature) {
    return (
      `The feature branch does not merge cleanly into the latest ${check.baseRef}, which was just ` +
      `fetched${paths}. Run \`git fetch origin\`, merge \`${check.baseRef}\` into it (never ` +
      "rebase it: that would flatten the merged parts) and resolve every conflict. Re-run the " +
      "repo's verification gate, commit everything, run `mullion task done` and end your turn."
    );
  }
  return (
    `Your branch does not merge cleanly into the latest ${check.baseRef}, which was just ` +
    `fetched${paths}. Run \`git fetch origin\`, rebase onto \`${check.baseRef}\` again (never ` +
    "merge it in) and resolve every conflict: regenerate generated files, and renumber a " +
    "migration whose number the base has since taken. Re-run the repo's verification gate, " +
    `commit everything, ${then}`
  );
}

/**
 * Counts one repeat, before it is sent. False when they are used up, or
 * `extra` no longer matches the row.
 */
export function spendBaseConflictRepeat(
  app: FastifyInstance,
  taskId: number,
  paths: readonly string[],
  extra: {
    where?: ReturnType<typeof and>;
    set?: Partial<typeof tasks.$inferInsert>;
  } = {},
): boolean {
  const row = app.db
    .update(tasks)
    .set({ ...extra.set, baseConflictRepeats: sql`${tasks.baseConflictRepeats} + 1` })
    .where(
      and(
        eq(tasks.id, taskId),
        lt(tasks.baseConflictRepeats, MAX_BASE_CONFLICT_REPEATS),
        extra.where,
      ),
    )
    .returning({ count: tasks.baseConflictRepeats })
    .get();
  if (!row) return false;
  app.log.info(
    { taskId, count: row.count, max: MAX_BASE_CONFLICT_REPEATS, paths },
    "task base-conflict check: the branch conflicts with the base — asking the worker to rebase again",
  );
  return true;
}

/**
 * Before a conflict round's `in_progress` -> `reviewing` handoff: true when the
 * task must stay `in_progress` this tick (a follow-up was just typed, or one
 * is still unanswered); false to hand off as before.
 */
export async function holdForBaseConflict(
  app: FastifyInstance,
  task: TaskRow,
  info: SessionInfo,
  hostId: string,
  derivedStatus: SessionStatus,
  now: Date,
): Promise<boolean> {
  // `lastAutoReturnReason` outlives the round (a reject or retry keeps it);
  // the seed marker says the conflict round itself is what just ended.
  if (
    task.lastAutoReturnReason !== "conflict" ||
    task.resumeRoundReason !== "conflict" ||
    task.resumeSeedPrompt === null
  ) {
    return false;
  }
  // A worker whose turn died on an error or a rate limit cannot act on it.
  if (
    info.workFinishedAt === null ||
    info.errorState === "api_error" ||
    turnEndedOnApiError(derivedStatus) ||
    isTaskInRateLimitGrace(task, resolveTaskMasterConfig(app).rateLimitGraceMinutes) ||
    roundEndedInRateLimit(task)
  ) {
    return false;
  }
  // The turn a follow-up was sent after is not answered again. Both stamps are
  // the worker host's own clock. Typing a prompt normally clears the finished
  // turn, so this only holds while the old one still reads; past the grace,
  // hand off. A follow-up that starts no turn is left to the stall nudge and
  // the budget, like an uncommitted-work nudge.
  if (
    task.baseConflictRepeatAt !== null &&
    task.baseConflictRepeatTurnEnd !== null &&
    (info.agentTurnInFlight === true || info.workFinishedAt <= task.baseConflictRepeatTurnEnd)
  ) {
    return now.getTime() - task.baseConflictRepeatAt.getTime() < NUDGE_TURN_GRACE_MS;
  }
  if (task.baseConflictRepeats >= MAX_BASE_CONFLICT_REPEATS) return false;

  const check = await checkTaskBranchMergesIntoBase(app, task, hostId);
  if (check.state !== "conflicts") return false;

  // The check fetched: a Reject or Retry may have landed meanwhile.
  const counted = spendBaseConflictRepeat(app, task.id, check.paths, {
    where: and(eq(tasks.status, "in_progress"), eq(tasks.sessionId, task.sessionId!)),
    set: { baseConflictRepeatAt: now, baseConflictRepeatTurnEnd: info.workFinishedAt },
  });
  if (!counted) return false;

  const outcome = await promptLiveTaskWorker(
    app,
    task,
    baseConflictGuidance(
      check,
      "and end your turn: Mullion pushes the branch itself.",
      task.featureMode,
    ),
    "task base-conflict follow-up",
  );
  return outcome === "typed";
}
