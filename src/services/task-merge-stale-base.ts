// The merge sweep's last question before it merges by itself: did the base
// branch change one of the PR's files after its checks ran? If so the branch is
// refreshed and the checks run again. Bounded twice over, so it can never hold
// a PR forever.
import { eq } from "drizzle-orm";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { tasks } from "../db/schema.js";
import { resolveChecksReadToken, resolveGitHubToken } from "./github-integration.js";
import type { GitHubRepoRef } from "./git-remote.js";
import { mergeRetryBackoff } from "./task-merge-backoff.js";
import { recordMergeError } from "./task-merge-human.js";
import { REBASE_ATTEMPT_STALE_MS } from "./task-auto-rebase.js";
import { readBaseChangesSinceChecks } from "./task-pr-base-changes.js";

/** How often one task's branch is refreshed for this before it merges as is. */
export const MAX_STALE_BASE_REFRESHES = 2;
/** How many unanswered checks or failed refreshes in a row are waited out. */
export const MAX_STALE_BASE_FAILURES = 3;

/** Ends the note of a refreshed branch, which the `blocked` arm keeps. */
export const STALE_BASE_NOTE_SUFFIX = ": updated the branch, waiting for checks";

const MAX_NAMED_FILES = 5;

/**
 * What a refresh did: pushed a new head or started a worker that will
 * (`refreshed`), found one under way (`waiting`), could not run or push
 * (`failed`, waited out before merging anyway), or met a conflict the
 * auto-rebase will not take on (`held`: never merged by this sweep), or found
 * nothing left to merge and ended the task, or found its merge no longer
 * pending (`ended`: nothing more is written).
 */
export type RefreshOutcome = "refreshed" | "waiting" | "failed" | "held" | "ended";

function staleNote(baseRef: string, files: string[]): string {
  const names = files.slice(0, MAX_NAMED_FILES).map((f) => path.posix.basename(f));
  const more = files.length > MAX_NAMED_FILES ? ", …" : "";
  return `${baseRef} changed ${files.length} file${files.length === 1 ? "" : "s"} of this pull request after its checks ran (${names.join(", ")}${more})${STALE_BASE_NOTE_SUFFIX}`;
}

/** Counts in a row, in memory: a restart only starts the wait over. */
function setFailures(taskId: number, failures: number): void {
  const entry = mergeRetryBackoff.get(taskId);
  mergeRetryBackoff.record(taskId, entry?.lastAttemptedAt ?? Date.now(), {
    attempts: entry?.attempts ?? 1,
    extra: { staleBaseFailures: failures },
  });
}

/** True when this failure is still to be waited out. */
function waitOutFailure(app: FastifyInstance, taskId: number): boolean {
  const failures = (mergeRetryBackoff.get(taskId)?.staleBaseFailures ?? 0) + 1;
  setFailures(taskId, failures);
  if (failures < MAX_STALE_BASE_FAILURES) return true;
  app.log.warn(
    { taskId, failures },
    "task reconcile: could not check or refresh a stale base, merging anyway",
  );
  return false;
}

/** True when the PR must not be merged on this tick. */
export async function holdForStaleBase(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  args: {
    repoRef: GitHubRepoRef;
    token: string;
    prNumber: number;
    headSha: string;
    baseRef: string;
  },
  refresh: (note: string) => Promise<RefreshOutcome>,
): Promise<boolean> {
  const { repoRef, token, prNumber, headSha, baseRef } = args;
  // A human's "Merge anyway" on this head.
  if (task.mergeOverrideHeadSha === headSha) return false;
  const changes = await readBaseChangesSinceChecks({
    owner: repoRef.owner,
    repo: repoRef.repo,
    prNumber,
    headSha,
    baseRef,
    token,
    checksToken:
      (await resolveChecksReadToken(app, repoRef)) ??
      (await resolveGitHubToken(app, repoRef, "read")) ??
      token,
  });
  if (changes.state === "unknown") {
    if (!waitOutFailure(app, task.id)) return false;
    recordMergeError(
      app,
      task.id,
      `Could not tell whether ${baseRef} changed this pull request's files after its checks ran — retrying`,
    );
    return true;
  }
  if (changes.state === "current") {
    setFailures(task.id, 0);
    return false;
  }
  // A rebase worker still at it is the last refresh, not yet landed.
  const rebasing =
    task.rebaseStartedAt !== null &&
    Date.now() - task.rebaseStartedAt.getTime() < REBASE_ATTEMPT_STALE_MS;
  if (!rebasing && task.staleBaseRefreshes >= MAX_STALE_BASE_REFRESHES) {
    app.log.info(
      { taskId: task.id, prNumber, files: changes.files },
      "task reconcile: the base changed the PR's files again, merging after two refreshes",
    );
    return false;
  }
  const outcome = await refresh(staleNote(baseRef, changes.files));
  if (outcome === "failed") return waitOutFailure(app, task.id);
  // Its ledger entry is already gone; counting here would bring it back.
  if (outcome === "ended") return true;
  setFailures(task.id, 0);
  if (outcome === "refreshed") {
    app.db
      .update(tasks)
      .set({ staleBaseRefreshes: task.staleBaseRefreshes + 1 })
      .where(eq(tasks.id, task.id))
      .run();
  }
  return true;
}
