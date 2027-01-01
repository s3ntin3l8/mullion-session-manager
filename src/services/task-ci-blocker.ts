import { runTaskStep, runTaskWork } from "./task-slow-work.js";
import { isTaskHostHeld } from "./session-live-info.js";
import type { FastifyInstance } from "fastify";
import { and, eq, isNotNull } from "drizzle-orm";
import { projects, tasks } from "../db/schema.js";
import { GitHubApiError } from "./github.js";
import { GitHubWriteScopeError } from "./github-request.js";
import type { GitHubRepoRef } from "./git-remote.js";
import { resolveGitHubToken } from "./github-integration.js";
import { addIssueBlockedBy, getIssueClosure, type IssueClosure } from "./github-issue-blocker.js";
import { getPullRequestByNumber, updatePullRequestBranch } from "./github-write.js";
import { resolveRepoRef } from "./host-git.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { CLEARED_NEEDS_HUMAN } from "./task-merge-human.js";

// A `ci-unfixable` park can name the issue that tracks the root cause
// (`Tracked in #N` in the worker's declaration). The reconciler confirms it,
// stores it in `tasks.ciBlockerIssue`, and resumes the task when it closes.

const TRACKED_IN = /(?<![\w/#])Tracked in #(\d{1,9})(?!\d)/i;

/** The first `Tracked in #N` in a (sanitised) declaration; null when there is none. */
export function parseTrackedIssue(reason: string): number | null {
  const m = TRACKED_IN.exec(reason);
  return m ? Number(m[1]) : null;
}

/**
 * The root-cause issue a worker cited, if it is real: an OPEN issue (not a pull
 * request, not the task's own issue) in the task's own repository. Anything else
 * — unknown, closed, a PR, an unreadable answer — is `null` and the park is the
 * plain one. A `#N` can only name this repository, so another repository's
 * issue never gets this far.
 */
export async function resolveCiBlocker(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  repoRef: GitHubRepoRef,
  reason: string,
): Promise<{ number: number; id: number } | null> {
  const number = parseTrackedIssue(reason);
  if (number === null || number === task.issueNumber) return null;
  try {
    const token = await resolveGitHubToken(app, repoRef, "issues");
    if (!token) return null;
    const issue = await getIssueClosure(token, repoRef.owner, repoRef.repo, number);
    if (issue.state !== "open" || issue.isPullRequest) return null;
    return { number, id: issue.id };
  } catch (err) {
    app.log.info(
      { err, taskId: task.id, issueNumber: number },
      "task reconcile: could not confirm the issue a ci-unfixable declaration cites — parking without it",
    );
    return null;
  }
}

/** Best effort: a GitHub `blocked_by` edge from the task's issue to the cited one. */
export async function linkCiBlocker(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  repoRef: GitHubRepoRef,
  blocker: { number: number; id: number },
): Promise<void> {
  if (task.issueNumber === null) return;
  try {
    const token = await resolveGitHubToken(app, repoRef, "write");
    if (!token) return;
    await addIssueBlockedBy(token, repoRef.owner, repoRef.repo, task.issueNumber, blocker.id);
  } catch (err) {
    app.log.info(
      { err, taskId: task.id, blocker: blocker.number },
      "task reconcile: could not add the blocked_by link to the root-cause issue",
    );
  }
}

// The poll sweep asks GitHub about each distinct blocker at most this often; a
// close webhook bypasses it.
const POLL_INTERVAL_MS = 60_000;
const lastPolledAt = new Map<string, number>();
// The head a branch update was already accepted for, so a poller cache that has
// not caught up cannot send a second update with a stale expected head.
const updatedHead = new Map<number, string>();
/** Heads whose write-scope refusal was already logged, so it is said once. */
const refusedHead = new Map<number, string>();

/** Exported for tests only — both maps are module-scope state. */
export function resetCiBlockerSweepForTests(): void {
  lastPolledAt.clear();
  updatedHead.clear();
  refusedHead.clear();
}

function isHeadMismatch(err: unknown): boolean {
  return (
    err instanceof GitHubApiError &&
    err.statusCode === 422 &&
    /expected head sha/i.test(err.message)
  );
}

function isConflictRefusal(err: unknown): boolean {
  return err instanceof GitHubApiError && (err.statusCode === 409 || err.statusCode === 422);
}

/**
 * Resumes every `reviewing` task parked `ci-unfixable` on an issue that has
 * closed as COMPLETED ("not planned" and duplicates leave it parked: nothing was
 * fixed). The branch is updated onto the base (`updatePullRequestBranch`, guarded
 * by the parked head); on a conflict (409/422) the park is lifted and the task's
 * repair round takes it. Any other failure waits for the next tick:
 * a transient one retries, a write-scope refusal is logged once per head. The new head re-arms the task through
 * `reannounceCappedTasksAfterHumanPush`, CI re-runs, and a still-red check follows
 * the ordinary red-CI loop, with no special case. Called every reconcile tick and,
 * with `closed`, straight from the issue-closed webhook. Never throws.
 */
export async function resumeCiBlockedTasks(
  app: FastifyInstance,
  opts: { closed?: { owner: string; repo: string; number: number } } = {},
): Promise<void> {
  try {
    if (!resolveTaskMasterConfig(app).enabled) return;
    const rows = app.db
      .select({ task: tasks, project: projects })
      .from(tasks)
      .innerJoin(projects, eq(tasks.projectId, projects.id))
      .where(
        and(
          eq(tasks.status, "reviewing"),
          eq(tasks.needsHumanReason, "ci-unfixable"),
          isNotNull(tasks.ciBlockerIssue),
          isNotNull(tasks.prNumber),
          isNotNull(tasks.lastReviewedHeadSha),
        ),
      )
      .all();
    const closures = new Map<string, IssueClosure | null>();
    for (const { task, project } of rows) {
      await runTaskStep(app, task.id, "ciBlockedTasks", async () => {
        const repoRef = await resolveRepoRef(app, project);
        if (isTaskHostHeld(app, task)) return;
        if (!repoRef || task.ciBlockerIssue === null) return;
        const key = `${repoRef.owner}/${repoRef.repo}#${task.ciBlockerIssue}`;
        const closed = opts.closed;
        if (
          closed &&
          (closed.owner !== repoRef.owner ||
            closed.repo !== repoRef.repo ||
            closed.number !== task.ciBlockerIssue)
        ) {
          return;
        }
        if (!closures.has(key)) {
          const last = lastPolledAt.get(key);
          if (!closed && last !== undefined && Date.now() - last < POLL_INTERVAL_MS) {
            closures.set(key, null);
          } else {
            lastPolledAt.set(key, Date.now());
            closures.set(key, await readClosure(app, repoRef, task.ciBlockerIssue));
          }
        }
        const issue = closures.get(key);
        if (!issue || issue.state !== "closed" || issue.stateReason !== "completed") return;
        await runTaskWork(app, task.id, () => resumeOne(app, task, repoRef));
      });
    }
  } catch (err) {
    app.log.warn({ err }, "task reconcile: the ci-unfixable blocker sweep failed");
  }
}

async function readClosure(
  app: FastifyInstance,
  repoRef: GitHubRepoRef,
  number: number,
): Promise<IssueClosure | null> {
  try {
    const token = await resolveGitHubToken(app, repoRef, "issues");
    return token ? await getIssueClosure(token, repoRef.owner, repoRef.repo, number) : null;
  } catch (err) {
    app.log.warn({ err, issueNumber: number }, "task reconcile: could not read a blocker issue");
    return null;
  }
}

async function resumeOne(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  repoRef: GitHubRepoRef,
): Promise<void> {
  const parkedHead = task.lastReviewedHeadSha;
  if (parkedHead === null || task.prNumber === null) return;
  try {
    const token = await resolveGitHubToken(app, repoRef, "write");
    if (!token) return;
    const pr = await getPullRequestByNumber(token, repoRef.owner, repoRef.repo, task.prNumber);
    // A moved head is a push: `reannounceCappedTasksAfterHumanPush` re-arms the task.
    if (pr.state !== "open" || pr.headSha !== parkedHead) return;
    if (updatedHead.get(task.id) === parkedHead) return;
    try {
      await updatePullRequestBranch(token, repoRef.owner, repoRef.repo, pr.number, parkedHead);
      updatedHead.set(task.id, parkedHead);
      app.log.info(
        { taskId: task.id, issueNumber: task.ciBlockerIssue, prNumber: pr.number },
        "task reconcile: the issue a ci-unfixable park waited on closed — updated the PR branch",
      );
    } catch (err) {
      // The PR moved between the read and the call: the next tick sees the new head.
      if (isHeadMismatch(err)) return;
      // Only a genuine refusal (a conflict) is a repair round's job. A PUT is not
      // retried by the fetch layer, so a rate limit, 5xx or network error would
      // otherwise lift the park on a PR with no conflict: leave it for the
      // next tick.
      if (err instanceof GitHubWriteScopeError) {
        // The token cannot write here (403/404): retrying never helps, so say so once.
        if (refusedHead.get(task.id) !== parkedHead) {
          refusedHead.set(task.id, parkedHead);
          app.log.warn(
            { err, taskId: task.id, prNumber: pr.number },
            "task reconcile: the write token may not update the PR branch — resume the task by hand",
          );
        }
        return;
      }
      if (!isConflictRefusal(err)) {
        app.log.info(
          { err, taskId: task.id, prNumber: pr.number },
          "task reconcile: updating the PR branch failed transiently — retrying next tick",
        );
        return;
      }
      app.log.info(
        { err, taskId: task.id, prNumber: pr.number },
        "task reconcile: GitHub would not update the branch — leaving the conflict to a repair round",
      );
      // Lift the park: the next-step sweep sends the conflict to the task's own worker.
      app.db
        .update(tasks)
        .set({ ...CLEARED_NEEDS_HUMAN, autoReturnCapAnnouncedAt: null })
        .where(and(eq(tasks.id, task.id), eq(tasks.needsHumanReason, "ci-unfixable")))
        .run();
    }
  } catch (err) {
    app.log.warn({ err, taskId: task.id }, "task reconcile: could not resume a ci-unfixable task");
  }
}
