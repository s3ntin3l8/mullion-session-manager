// The re-run of a cancelled check's Actions run, shared by the review loop
// (`holdCancelledCi`) and the merge sweep (`holdCancelledMergeChecks`): one
// limit per head commit and one waiting time between attempts.

import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import type { GitHubRepoRef } from "./git-remote.js";
import { resolveGitHubToken } from "./github-integration.js";
import { isWorkflowRunActive, rerunFailedJobs } from "./github-write.js";
import { actionsRunIdFromCheckUrl } from "./github.js";

export const MAX_CI_RERUNS_PER_HEAD = 2;
// A rerun takes a moment to replace the old check on the head; sweeping again
// inside this window would read the stale one and burn the next attempt.
export const CI_RERUN_SETTLE_MS = 3 * 60_000;
const MAX_CI_RERUN_ENTRIES = 500;
const ciRerunRequestedAt = new Map<number, { at: number; headSha: string }>();

/** Starts the settle window for a task's rerun (bounded, oldest evicted first). */
export function markRerunRequested(taskId: number, headSha: string): void {
  if (!ciRerunRequestedAt.has(taskId) && ciRerunRequestedAt.size >= MAX_CI_RERUN_ENTRIES) {
    const oldest = ciRerunRequestedAt.keys().next().value;
    if (oldest !== undefined) ciRerunRequestedAt.delete(oldest);
  }
  ciRerunRequestedAt.set(taskId, { at: Date.now(), headSha });
}

export function isRerunSettling(taskId: number, headSha: string): boolean {
  const last = ciRerunRequestedAt.get(taskId);
  return !!last && last.headSha === headSha && Date.now() - last.at < CI_RERUN_SETTLE_MS;
}

export function forgetRerunSettle(taskId: number): void {
  ciRerunRequestedAt.delete(taskId);
}

/** Exported for tests only — the settle window is module-scope state. */
export function resetCiRerunSettleForTests(): void {
  ciRerunRequestedAt.clear();
}

/**
 * Writes the per-head counter of cancelled-check re-runs, CAS'd on the state the
 * caller read, so two racing ticks cannot both spend the same attempt.
 */
export function writeCancelledRerunCount(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  status: "reviewing" | "done",
  headSha: string,
  count: number,
): boolean {
  const written = app.db
    .update(tasks)
    .set({ ciCancelledRerunHeadSha: headSha, ciCancelledRerunCount: count })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, status),
        task.ciCancelledRerunHeadSha === null
          ? isNull(tasks.ciCancelledRerunHeadSha)
          : eq(tasks.ciCancelledRerunHeadSha, task.ciCancelledRerunHeadSha),
        eq(tasks.ciCancelledRerunCount, task.ciCancelledRerunCount),
      ),
    )
    .run();
  return written.changes > 0;
}

export type CancelledRerun =
  /** A re-run was accepted now, or recently enough that its answer is not in yet. */
  | { outcome: "requested" | "settling"; spent: number }
  /** The owning run still has jobs going, or GitHub could not be asked: try later. */
  | { outcome: "busy" | "unasked"; spent: number }
  /** Nothing more to try on this head. */
  | {
      outcome: "exhausted";
      cause: "limit" | "refused" | "no-token" | "not-actions";
      spent: number;
    };

/** Re-runs the Actions runs that own the cancelled checks of one head, if it may. */
export async function rerunCancelledChecks(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  current: { headSha: string; repoRef: GitHubRepoRef },
  checks: readonly { name: string; url?: string }[],
  status: "reviewing" | "done",
): Promise<CancelledRerun> {
  const { headSha, repoRef } = current;
  const spent = task.ciCancelledRerunHeadSha === headSha ? task.ciCancelledRerunCount : 0;
  if (isRerunSettling(task.id, headSha)) return { outcome: "settling", spent };
  const runIds = [
    ...new Set(
      checks.flatMap((c) => {
        const id = actionsRunIdFromCheckUrl(c.url, repoRef);
        return id === undefined ? [] : [id];
      }),
    ),
  ];
  if (runIds.length === 0) return { outcome: "exhausted", cause: "not-actions", spent };
  const limit = spent >= MAX_CI_RERUNS_PER_HEAD;
  // `dispatch`: re-running needs `actions: write` (see holdRedCiWithoutProgress).
  const token = await resolveGitHubToken(app, repoRef, "dispatch");
  if (!token) return { outcome: "exhausted", cause: limit ? "limit" : "no-token", spent };
  // GitHub refuses to re-run a run with jobs still queued or running; asking
  // then would read as a refusal. An earlier re-run may also still be going.
  try {
    for (const runId of runIds) {
      if (await isWorkflowRunActive(token, repoRef.owner, repoRef.repo, runId)) {
        return { outcome: "busy", spent };
      }
    }
  } catch (err) {
    app.log.warn({ err, taskId: task.id, headSha }, "task reconcile: could not read the run");
    return { outcome: "unasked", spent };
  }
  if (limit) return { outcome: "exhausted", cause: "limit", spent };

  let accepted = 0;
  let failure: unknown;
  for (const runId of runIds) {
    try {
      if (await rerunFailedJobs(token, repoRef.owner, repoRef.repo, runId)) accepted++;
    } catch (err) {
      failure = err;
      app.log.warn(
        { err, taskId: task.id, headSha, runId },
        "task reconcile: could not ask GitHub to re-run the Actions run behind a cancelled check",
      );
    }
  }
  if (accepted === 0) {
    return failure === undefined
      ? { outcome: "exhausted", cause: "refused", spent }
      : { outcome: "unasked", spent };
  }
  if (writeCancelledRerunCount(app, task, status, headSha, spent + 1)) {
    markRerunRequested(task.id, headSha);
    app.log.info(
      {
        taskId: task.id,
        headSha,
        checks: checks.map((c) => c.name),
        runs: accepted,
        attempt: spent + 1,
      },
      "task reconcile: a check is cancelled on the head — re-ran the Actions run that owns it",
    );
  }
  return { outcome: "requested", spent: spent + 1 };
}
