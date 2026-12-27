import { runTaskStep } from "./task-slow-work.js";
import { createHash } from "node:crypto";
import { and, eq, gte, isNotNull, isNull, lt, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks, type sessions } from "../db/schema.js";
import { stopHermesRunQuietly } from "./hermes-task-review.js";
import { killSession } from "./session-lifecycle.js";
import {
  CLEARED_REVIEW_RUN,
  hasCompleteReviewHandlePair,
  hasReviewHandle,
} from "./task-review-handle.js";
import { CLEARED_NEEDS_HUMAN } from "./task-merge-human.js";
import { resolveMaxAutoReturnRounds } from "./task-auto-return-rounds.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import type { SessionInfo } from "./pty-manager.js";
import type { SessionBackend } from "./session-backend.js";
import { defaultDeriveStatusInfo, deriveSessionStatus } from "./session-status.js";
import { CLOCK_SKEW_TOLERANCE_MS } from "./task-auto-rebase.js";
import {
  LATE_INGEST_RETRY_BASE_MS,
  LATE_INGEST_RETRY_MAX_MS,
  MAX_LATE_INGEST_ATTEMPTS,
  ignoredUnstructured,
  lastLateReadKey,
  lateIngestFailures,
} from "./task-late-findings-cache.js";
import { parseReviewFindings, type ParsedReviewFindings } from "./task-prompt.js";
import { postReviewFindingsComment } from "./task-github-sync.js";
import { resolveRepoRef } from "./host-git.js";
import { getPRsStatus } from "./github.js";

/**
 * A review session whose findings were ingested as `inconclusive` (it died or
 * stalled before writing anything) can still write a valid file later — a
 * human re-prompts it once its quota recovers. The ingest latch means nothing
 * would ever read it, so while the task is `reviewing` with that inconclusive
 * verdict still latched against the CURRENT review session, look for the file
 * again and, when it holds a structured verdict, hand it to `ingest` (the
 * reconciler's normal `ingestReviewOutcome` path), replacing the verdict.
 *
 * Why the file's existence stands in for "newer than the inconclusive
 * verdict": every ingest unlinks the round's findings file, and a file that
 * was present but unstructured is not ingested here. So any structured file
 * now present was written after that ingest. The backend exposes no mtime;
 * the same `readTaskReviewFindings` is used, so a remote host works too.
 * An unstructured (freeform) late file is NOT ingested: a chatty re-prompt
 * reply would otherwise replace `inconclusive` with `changes-requested`, which
 * blocks auto-approve with nothing to auto-return it. The verdict stays
 * `inconclusive`, nothing is posted, and the file's content hash is remembered
 * per task (in memory) so later ticks skip parsing it again. A rewrite is only seen once the
 * read-dedupe key moves (a new turn end), since the key gates the read itself.
 * The readiness gate below (a finished turn or an exit) is
 * what keeps a half-written file out. A re-arm clears
 * the review handle so this stops matching, and `ingest` is a CAS on the
 * verdict still being `inconclusive` for that session.
 */

export async function ingestLateFindings(
  app: FastifyInstance,
  input: {
    task: typeof tasks.$inferSelect;
    session: typeof sessions.$inferSelect;
    info: SessionInfo | null;
    backend: SessionBackend;
    /** "deferred": nothing was written yet and nothing failed; ask again next tick. */
    ingest: (parsed: ParsedReviewFindings, finished: boolean) => Promise<"deferred" | void>;
  },
): Promise<void> {
  const { task, session, info, backend } = input;
  if (task.lastReviewVerdict !== "inconclusive") return;
  if (task.lastReviewVerdictAt === null) return;
  if (typeof task.reviewRunId === "string") return; // a Hermes run, not a session
  if (task.reviewSessionId !== session.id) return;
  if (task.reviewFindingsIngestedSessionId !== task.reviewSessionId) return;

  // Nothing can be ingested while the reviewer is mid-turn, and this runs on
  // every tick for every latched task: decide readiness BEFORE paying for a
  // (possibly remote) read. Same rule as the normal path — a finished turn or
  // an exit. A finished turn that ended no later than the verdict cannot have
  // written anything new; an exit is always worth a read.
  const derived = deriveSessionStatus({
    dbStatus: session.status,
    info: defaultDeriveStatusInfo(info),
  });
  if (derived.status !== "finished" && derived.status !== "exited") return;
  const turnEndedAt = info?.lastTurnEndedAt ?? null;
  // The turn end may come from a remote host's clock and the verdict from
  // this one, so a turn end within the skew tolerance of the verdict is still
  // read (the same tolerance the rebase code applies to its comparison).
  if (
    derived.status === "finished" &&
    turnEndedAt !== null &&
    turnEndedAt <= task.lastReviewVerdictAt.getTime() - CLOCK_SKEW_TOLERANCE_MS
  ) {
    return;
  }

  const readKey = [
    session.id,
    derived.status,
    // An exited reviewer writes nothing more, so its turn end is irrelevant:
    // one read per task and session. A finished one only writes in a new turn.
    derived.status === "finished" ? turnEndedAt : "",
    task.lastReviewVerdictAt.getTime(),
  ].join(":");
  if (lastLateReadKey.get(task.id) === readKey) return;
  // A persistently failing ingest for this very key waits out its backoff; a
  // moved key (a new turn end or verdict) is a different file and re-arms.
  const failing = lateIngestFailures.get(task.id);
  if (failing?.key === readKey && Date.now() < failing.nextAttemptAt) return;

  let findings: string | null;
  try {
    findings = await backend.readTaskReviewFindings(task.id, task.autoReturnRounds);
  } catch (err) {
    app.log.warn(
      { err, taskId: task.id },
      "task reconcile: failed to re-read late review findings — retrying next tick",
    );
    return;
  }
  if (findings === null) {
    lastLateReadKey.set(task.id, readKey);
    return;
  }
  const key = `${session.id}:${createHash("sha256").update(findings).digest("hex")}`;
  if (ignoredUnstructured.get(task.id) === key) {
    lastLateReadKey.set(task.id, readKey);
    return;
  }
  const parsed = parseReviewFindings(findings);
  if (!parsed.structured) {
    ignoredUnstructured.set(task.id, key);
    lastLateReadKey.set(task.id, readKey);
    return;
  }
  ignoredUnstructured.delete(task.id);
  // Recorded once ingest succeeded: a throw (a transient post failure) leaves
  // the key unset so a later tick retries the same file. The throw is
  // contained here, so one task's failing ingest cannot abort the other rows
  // or the sweeps after this one. The first MAX_LATE_INGEST_ATTEMPTS failures
  // retry on the next tick; after that the retry waits a doubling interval
  // (1 min up to 15 min) and is logged per attempt. The file is never dropped:
  // an ingest outage of any length still ends in an ingest once it recovers.
  try {
    // A deferral is no failure: no count, no error log, and the key stays unset.
    if ((await input.ingest(parsed, derived.status === "finished")) === "deferred") return;
  } catch (err) {
    const prev = lateIngestFailures.get(task.id);
    const count = prev?.key === readKey ? prev.count + 1 : 1;
    const backoffMs =
      count < MAX_LATE_INGEST_ATTEMPTS
        ? 0
        : Math.min(
            LATE_INGEST_RETRY_BASE_MS * 2 ** (count - MAX_LATE_INGEST_ATTEMPTS),
            LATE_INGEST_RETRY_MAX_MS,
          );
    lateIngestFailures.set(task.id, { key: readKey, count, nextAttemptAt: Date.now() + backoffMs });
    if (count === 1 || count >= MAX_LATE_INGEST_ATTEMPTS) {
      app.log.error(
        { err, taskId: task.id, attempts: count, retryInMs: backoffMs },
        count === 1
          ? "task reconcile: late review findings ingest failed — retrying next tick"
          : `task reconcile: late review findings ingest keeps failing — next retry in ${Math.round(backoffMs / 1000)}s (the file is kept; a new turn or verdict also re-arms it)`,
      );
    }
    return;
  }
  lateIngestFailures.delete(task.id);
  lastLateReadKey.set(task.id, readKey);
}

// Task 409707 — a review agent can stall silently: no reported
// `errorState`/`errorDetail` at all (the adapter gap this issue tracks — a
// REPORTED `rate_limit` is already covered by `isRateLimitGraceActive`/
// `isTaskInRateLimitGrace` above), just `idle` with no turn-end payload.
// `processReviewingTasks` above correctly ingests that as
// `lastReviewVerdict = "inconclusive"` once `REVIEW_FINDINGS_GRACE_MS`
// elapses, but `reviewFindingsIngestedSessionId` then latches permanently
// against that same stalled session (see that column's own doc comment in
// schema.ts) — re-prompting it after quota/whatever recovers has no effect,
// since nothing ever reads its output again. Unlike a capped task
// (`reannounceCappedTasksAfterHumanPush` above), an inconclusive verdict
// never calls `autoReturnTask` (`wantsAutoReturn` requires
// `verdict === "changes-requested"`), so `autoReturnRounds` never reaches
// the project's cap on its own — a task stuck on repeated silent review
// stalls would otherwise never become "capped and announced" either, and so
// never picked up by that sweep. This is the sole automatic recovery path
// for exactly that case.
export const INCONCLUSIVE_REVIEW_REARM_GRACE_MS = 60 * 60_000;

// See `tasks.inconclusiveReviewRearmCount`'s own doc comment (schema.ts) for
// why this can't reuse `autoReturnRounds`/`resolveMaxAutoReturnRounds` as its
// bound. Deliberately small and fixed, not project-configurable like the
// round cap — this sweep exists to survive one bad adapter tick, not to
// negotiate indefinitely with a genuinely broken reviewer.
export const MAX_AUTOMATIC_INCONCLUSIVE_REARMS = 1;

export interface InconclusiveRetryTask {
  status: string;
  lastReviewVerdict: string | null;
  lastReviewVerdictAt: Date | null;
  reviewSessionId: number | null;
  reviewFindingsIngestedSessionId: number | null;
  reviewRunId: string | null;
  reviewRunIngestedId: string | null;
  autoReturnCapAnnouncedAt: Date | null;
  inconclusiveReviewRearmCount: number;
  autoReturnRounds: number;
  reviewProviderLimitedSessionId?: number | null;
}

/** When an inconclusive review will be re-armed automatically, or `null` when
 * it will not be. Shared by `reannounceInconclusiveReviewsAfterGrace` and the
 * API task serializer so the two cannot drift apart. */
export function inconclusiveRetryDueAt(
  task: InconclusiveRetryTask,
  project: { maxAutoReturnRounds: number | null },
  taskMasterConfig: { enabled: boolean; maxAutoReturnRounds: number },
): Date | null {
  if (!taskMasterConfig.enabled) return null;
  if (task.status !== "reviewing" || task.lastReviewVerdict !== "inconclusive") return null;
  if (task.lastReviewVerdictAt === null) return null;
  if (!hasCompleteReviewHandlePair(task)) return null;
  if (task.autoReturnCapAnnouncedAt !== null) return null;
  if (typeof task.reviewProviderLimitedSessionId === "number") return null;
  if (task.inconclusiveReviewRearmCount >= MAX_AUTOMATIC_INCONCLUSIVE_REARMS) return null;
  if (
    task.autoReturnRounds >=
    resolveMaxAutoReturnRounds(project, taskMasterConfig.maxAutoReturnRounds)
  ) {
    return null;
  }
  return new Date(task.lastReviewVerdictAt.getTime() + INCONCLUSIVE_REVIEW_REARM_GRACE_MS);
}

export async function reannounceInconclusiveReviewsAfterGrace(app: FastifyInstance): Promise<void> {
  const resolvedTaskMaster = resolveTaskMasterConfig(app);
  if (!resolvedTaskMaster.enabled) return;
  await flagExhaustedInconclusiveReviews(app);

  const now = Date.now();
  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        eq(tasks.status, "reviewing"),
        eq(tasks.lastReviewVerdict, "inconclusive"),
        // Nothing stalled left to re-arm otherwise — also keeps this bound
        // an "attempts," not "ticks": right after a successful re-arm the
        // review handle is null again until the next spawn or dispatch, so a
        // second tick landing before that can't double-fire even at a higher
        // MAX than 1. The review is either a session or an external run (#2369);
        // either pair must be complete — a handle AND its ingested marker.
        or(
          and(isNotNull(tasks.reviewFindingsIngestedSessionId), isNotNull(tasks.reviewSessionId)),
          and(isNotNull(tasks.reviewRunIngestedId), isNotNull(tasks.reviewRunId)),
        ),
        // A capped, announced task is reannounceCappedTasksAfterHumanPush's
        // own territory — it requires an actual human push, not a timer;
        // excluded here so the two sweeps never both touch the same row.
        isNull(tasks.autoReturnCapAnnouncedAt),
        // #4610 — a held review is waiting, not stalled; the verdict is older.
        isNull(tasks.reviewProviderLimitedSessionId),
        lt(tasks.inconclusiveReviewRearmCount, MAX_AUTOMATIC_INCONCLUSIVE_REARMS),
      ),
    )
    .all();
  if (rows.length === 0) return;

  for (const { task, project } of rows) {
    await runTaskStep(app, task.id, "inconclusiveReviews", async () => {
      if (!hasReviewHandle(task)) return; // guaranteed by the query above
      const dueAt = inconclusiveRetryDueAt(task, project, resolvedTaskMaster);
      if (dueAt === null || now < dueAt.getTime()) return;

      // Whichever handle the stalled review has — one of the two is null.
      const staleReviewSessionId = task.reviewSessionId;
      const staleReviewRunId = task.reviewRunId;
      const updated = app.db
        .update(tasks)
        .set({
          reviewSessionId: null,
          reviewFindingsIngestedSessionId: null,
          reviewSeedDelivered: null,
          reviewSpawnClaimedAt: null,
          ...CLEARED_REVIEW_RUN,
          inconclusiveReviewRearmCount: task.inconclusiveReviewRearmCount + 1,
        })
        .where(
          and(
            eq(tasks.id, task.id),
            eq(tasks.status, "reviewing"),
            eq(tasks.lastReviewVerdict, "inconclusive"),
            staleReviewSessionId === null
              ? isNull(tasks.reviewSessionId)
              : eq(tasks.reviewSessionId, staleReviewSessionId),
            staleReviewRunId === null
              ? isNull(tasks.reviewRunId)
              : eq(tasks.reviewRunId, staleReviewRunId),
            eq(tasks.inconclusiveReviewRearmCount, task.inconclusiveReviewRearmCount),
          ),
        )
        .run();
      if (updated.changes === 0) return;

      // Same reasoning as the in_progress -> reviewing transition's own kill
      // call (#772) — the write above just nulled reviewSessionId, orphaning
      // the stalled session with no task row pointing at it anymore. Killed
      // AFTER the CAS succeeds, not before: a lost race against a concurrent
      // approve/reject/give-up must not leave a session killed out from under
      // a row this sweep no longer actually touched.
      stopHermesRunQuietly(app, staleReviewRunId);
      if (staleReviewSessionId !== null) {
        void killSession(app, staleReviewSessionId).catch((err) => {
          app.log.warn(
            { err, taskId: task.id, reviewSessionId: staleReviewSessionId },
            "task reconcile: failed to kill the stalled review session",
          );
        });
      }
    });
  }
}

/**
 * The other half of the re-arm sweep above: once a task's automatic re-arm is
 * spent and the latest round ended without a verdict again, nothing else will
 * ever act on it, so say so. Same predicate as the sweep (reviewing, inconclusive,
 * the latest round ingested, not already parked) with the count at the bound
 * instead of below it — the two never both match one row. Parks it exactly like
 * the round cap (announce stamp + `needsHumanReason`), CAS'd on the stamp still
 * being null so it fires once, not every tick. A human Retry review
 * (`/re-review`), a human push (`reannounceCappedTasksAfterHumanPush`) or a
 * later verdict (`ingestReviewOutcome`) clears it.
 */
async function flagExhaustedInconclusiveReviews(app: FastifyInstance): Promise<void> {
  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        eq(tasks.status, "reviewing"),
        eq(tasks.lastReviewVerdict, "inconclusive"),
        or(
          and(isNotNull(tasks.reviewFindingsIngestedSessionId), isNotNull(tasks.reviewSessionId)),
          and(isNotNull(tasks.reviewRunIngestedId), isNotNull(tasks.reviewRunId)),
        ),
        isNull(tasks.autoReturnCapAnnouncedAt),
        isNull(tasks.reviewProviderLimitedSessionId),
        gte(tasks.inconclusiveReviewRearmCount, MAX_AUTOMATIC_INCONCLUSIVE_REARMS),
      ),
    )
    .all();

  for (const { task, project } of rows) {
    await runTaskStep(app, task.id, "cappedReviews", async () => {
      // Baseline the head this round reviewed (best effort, from the poller's
      // cache) so `reannounceCappedTasksAfterHumanPush` re-arms only on a
      // genuine later push; a null baseline is treated there as "unknown" and
      // would undo this flag on the next tick (it also skips this reason when
      // the cache was cold and the baseline stays null).
      let headSha: string | null = null;
      if (task.lastReviewedHeadSha === null && task.prNumber !== null) {
        try {
          const repoRef = await resolveRepoRef(app, project);
          const cached = repoRef ? getPRsStatus(repoRef.owner, repoRef.repo) : null;
          headSha = cached?.prs.find((p) => p.number === task.prNumber)?.headSha ?? null;
        } catch {
          headSha = null;
        }
      }
      const flagged = app.db
        .update(tasks)
        .set({
          autoReturnCapAnnouncedAt: new Date(),
          needsHumanReason: "review-inconclusive",
          ...(headSha !== null ? { lastReviewedHeadSha: headSha } : {}),
        })
        .where(
          and(
            eq(tasks.id, task.id),
            eq(tasks.status, "reviewing"),
            eq(tasks.lastReviewVerdict, "inconclusive"),
            isNull(tasks.autoReturnCapAnnouncedAt),
            gte(tasks.inconclusiveReviewRearmCount, MAX_AUTOMATIC_INCONCLUSIVE_REARMS),
          ),
        )
        .run();
      if (flagged.changes === 0) return;
      app.log.warn(
        { taskId: task.id, rearms: task.inconclusiveReviewRearmCount },
        "task reconcile: the review ended without a verdict after its automatic re-arm — flagged for a human",
      );
      // Set BEFORE the post: a crash in between leaves the banner right with only
      // the comment missing. A failed post must not fail the tick.
      try {
        await postReviewFindingsComment(app, task, project, {
          body: "The review ended without a verdict twice, and Mullion has stopped re-running it automatically. A human needs to retry the review or review this PR by hand.",
        });
      } catch (err) {
        app.log.warn(
          { err, taskId: task.id },
          "task reconcile: failed to post the inconclusive-review notice",
        );
      }
    });
  }
}

/**
 * What a freshly ingested verdict clears of the flags a previous round left: a
 * `review-post-failed` hold (the next ingest releases it) and a
 * `review-inconclusive` flag with its announce stamp (the review has now
 * concluded, or was re-run).
 */
export function staleReviewFlagPatch(task: { needsHumanReason: string | null }):
  | {
      needsHumanReason: null;
      ciHoldNote: null;
      ciBlockerIssue: null;
      ciFailureKind: null;
      ciFailureCause: null;
      autoReturnCapAnnouncedAt?: null;
    }
  | Record<string, never> {
  if (task.needsHumanReason === "review-post-failed") return { ...CLEARED_NEEDS_HUMAN };
  // #4610 — the held reviewer delivered after all.
  if (task.needsHumanReason === "rate-limited") return { ...CLEARED_NEEDS_HUMAN };
  if (task.needsHumanReason === "review-inconclusive") {
    return { ...CLEARED_NEEDS_HUMAN, autoReturnCapAnnouncedAt: null };
  }
  return {};
}
