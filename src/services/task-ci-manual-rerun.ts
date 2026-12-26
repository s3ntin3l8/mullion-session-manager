import type { FastifyInstance } from "fastify";
import { and, eq, isNull, ne, or } from "drizzle-orm";
import { tasks } from "../db/schema.js";
import type { projects } from "../db/schema.js";
import { resolveGitHubToken } from "./github-integration.js";
import { getPullRequestByNumber, rerunFailedJobs } from "./github-write.js";
import { actionsRunIdFromCheckUrl, isRedCheckConclusion, latestCheckRunsByName } from "./github.js";
import { resolveRepoRef } from "./host-git.js";
import { readPrCheckRuns } from "./pr-check-runs.js";
import { isCodeScanningCheck } from "./task-ci-return-hold.js";
import { markRerunRequested } from "./task-ci-rerun.js";

export type ManualRerunResult =
  { ok: true; runs: number } | { ok: false; status: 409 | 502; message: string };

/**
 * A human's "Re-run failed jobs" on a task parked for a red check whose log said
 * timeout or infrastructure (`ciFailureKind`), or on a `done` task whose merge a
 * cancelled check holds (`merge-check-cancelled`, read at the PR's current
 * head). Never automatic, and spent once per
 * head: the claim (`ciManualRerunHeadSha`) is taken by a CAS BEFORE the GitHub
 * call, so a double click or a second tab cannot make two requests. It is given
 * back only when GitHub could not be asked at all (so the click can be retried),
 * never when GitHub answered. The park stays: `releaseGreenRedCiPark` and
 * `releaseCancelledCiPark` lift it once the head passes.
 */
export async function requestFailedJobsRerun(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
): Promise<ManualRerunResult> {
  const afterApproval =
    task.status === "done" &&
    task.needsHumanReason === "merge-check-cancelled" &&
    task.mergedAt === null &&
    task.prNumber !== null;
  const parked =
    task.status === "reviewing" && task.ciFailureKind !== null && task.lastReviewedHeadSha !== null;
  if (!afterApproval && !parked) {
    return {
      ok: false,
      status: 409,
      message: "Re-running only applies to a task parked on a timed-out, flaky or cancelled check",
    };
  }
  const spentResult = {
    ok: false,
    status: 409,
    message: "The failed jobs were already re-run for this commit",
  } as const;
  const repoRef = await resolveRepoRef(app, project);
  // `dispatch`, not `write`: re-running needs `actions: write` (see holdRedCiWithoutProgress).
  const token = repoRef ? await resolveGitHubToken(app, repoRef, "dispatch") : null;
  if (!repoRef || !token) {
    return { ok: false, status: 502, message: "No GitHub token that can re-run Actions jobs" };
  }
  // After approval an automatic rebase may have moved the branch past the
  // reviewed commit, so ask GitHub where the PR is now.
  let head = task.lastReviewedHeadSha!;
  if (afterApproval) {
    try {
      const readToken = (await resolveGitHubToken(app, repoRef, "read")) ?? token;
      const pr = await getPullRequestByNumber(
        readToken,
        repoRef.owner,
        repoRef.repo,
        task.prNumber!,
      );
      if (pr.merged || pr.state !== "open") {
        return { ok: false, status: 409, message: "The pull request is no longer open" };
      }
      head = pr.headSha;
    } catch (err) {
      app.log.warn({ err, taskId: task.id }, "task rerun: could not read the PR head");
      return { ok: false, status: 502, message: "Could not read the PR from GitHub" };
    }
  }
  if (task.ciManualRerunHeadSha === head) return spentResult;
  const read = await readPrCheckRuns(app, task, token, repoRef, head, "manual-rerun");
  if (!read.ok) {
    return {
      ok: false,
      status: 502,
      message: `Could not read the commit's checks: ${read.detail}`,
    };
  }
  const runIds = [
    ...new Set(
      latestCheckRunsByName(read.runs)
        .filter(
          (c) =>
            (isRedCheckConclusion(c.conclusion) || c.conclusion === "cancelled") &&
            !isCodeScanningCheck(c),
        )
        .flatMap((c) => {
          const id = actionsRunIdFromCheckUrl(c.url, repoRef);
          return id === undefined ? [] : [id];
        }),
    ),
  ];
  if (runIds.length === 0) {
    return {
      ok: false,
      status: 409,
      message: "No failed GitHub Actions run on this commit to re-run",
    };
  }
  const claimed = app.db
    .update(tasks)
    .set({
      ciManualRerunHeadSha: head,
      // A head the sweep has not seen yet keeps its own full automatic limit.
      ...(afterApproval && task.ciCancelledRerunHeadSha !== head
        ? { ciCancelledRerunHeadSha: head, ciCancelledRerunCount: 0 }
        : {}),
    })
    .where(
      and(
        eq(tasks.id, task.id),
        afterApproval
          ? and(eq(tasks.status, "done"), isNull(tasks.mergedAt))
          : and(eq(tasks.status, "reviewing"), eq(tasks.lastReviewedHeadSha, head)),
        or(isNull(tasks.ciManualRerunHeadSha), ne(tasks.ciManualRerunHeadSha, head)),
      ),
    )
    .run();
  if (claimed.changes === 0) return spentResult;
  let accepted = 0;
  let failure: unknown;
  for (const runId of runIds) {
    try {
      if (await rerunFailedJobs(token, repoRef.owner, repoRef.repo, runId)) accepted++;
    } catch (err) {
      failure = err;
      app.log.warn({ err, taskId: task.id, runId }, "task rerun: could not ask GitHub to re-run");
    }
  }
  if (accepted === 0) {
    // Not asked (rate limit, network) gives the claim back; asked and refused keeps it spent.
    if (failure !== undefined) {
      app.db
        .update(tasks)
        .set({ ciManualRerunHeadSha: null })
        .where(and(eq(tasks.id, task.id), eq(tasks.ciManualRerunHeadSha, head)))
        .run();
      return {
        ok: false,
        status: 502,
        message: "GitHub could not be asked to re-run the jobs; try again",
      };
    }
    return { ok: false, status: 409, message: "GitHub refused to re-run these jobs" };
  }
  // The old check reads cancelled for a moment: keep the sweep from acting on it.
  markRerunRequested(task.id, head);
  app.log.info(
    { taskId: task.id, headSha: head, runs: accepted },
    "task rerun: re-ran failed jobs on a human's request",
  );
  return { ok: true, runs: accepted };
}
