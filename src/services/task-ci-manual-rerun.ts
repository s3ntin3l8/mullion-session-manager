import type { FastifyInstance } from "fastify";
import { and, eq, isNull, ne, or } from "drizzle-orm";
import { tasks } from "../db/schema.js";
import type { projects } from "../db/schema.js";
import { resolveGitHubToken } from "./github-integration.js";
import { rerunFailedJobs } from "./github-write.js";
import { actionsRunIdFromCheckUrl, isRedCheckConclusion, latestCheckRunsByName } from "./github.js";
import { resolveRepoRef } from "./host-git.js";
import { readPrCheckRuns } from "./pr-check-runs.js";
import { isCodeScanningCheck } from "./task-ci-return-hold.js";

export type ManualRerunResult =
  { ok: true; runs: number } | { ok: false; status: 409 | 502; message: string };

/**
 * A human's "Re-run failed jobs" on a task parked for a red check whose log said
 * timeout or infrastructure (`ciFailureKind`). Never automatic, and spent once per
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
  const head = task.lastReviewedHeadSha;
  if (task.status !== "reviewing" || task.ciFailureKind === null || head === null) {
    return {
      ok: false,
      status: 409,
      message: "Re-running only applies to a task parked on a timed-out or flaky CI check",
    };
  }
  if (task.ciManualRerunHeadSha === head) {
    return {
      ok: false,
      status: 409,
      message: "The failed jobs were already re-run for this commit",
    };
  }
  const repoRef = await resolveRepoRef(app, project);
  // `dispatch`, not `write`: re-running needs `actions: write` (see holdRedCiWithoutProgress).
  const token = repoRef ? await resolveGitHubToken(app, repoRef, "dispatch") : null;
  if (!repoRef || !token) {
    return { ok: false, status: 502, message: "No GitHub token that can re-run Actions jobs" };
  }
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
    .set({ ciManualRerunHeadSha: head })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "reviewing"),
        eq(tasks.lastReviewedHeadSha, head),
        or(isNull(tasks.ciManualRerunHeadSha), ne(tasks.ciManualRerunHeadSha, head)),
      ),
    )
    .run();
  if (claimed.changes === 0) {
    return {
      ok: false,
      status: 409,
      message: "The failed jobs were already re-run for this commit",
    };
  }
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
  app.log.info(
    { taskId: task.id, headSha: head, runs: accepted },
    "task rerun: re-ran failed jobs on a human's request",
  );
  return { ok: true, runs: accepted };
}
