// The review-findings ingest sweep, split out of task-reconciler.ts (#3686).
// `reconcileTasks` (task-reconciler.ts) sequences it; the order is
// load-bearing.

import { onTaskHost } from "./session-live-info.js";
import { runTaskStep } from "./task-slow-work.js";
import { and, eq, isNotNull, isNull, ne, or } from "drizzle-orm";
import { reviewRoundLabel } from "./task-round-label.js";
import type { FastifyInstance } from "fastify";
import { projects, sessions, tasks } from "../db/schema.js";
import type { SessionInfo } from "./pty-manager.js";
import { killSession } from "./session-lifecycle.js";
import { resolveSessionHostId, resolveTaskWorkerHost } from "./session-live-info.js";
import { livePrHead, sessionReviewedHead } from "./task-behind-worktree.js";
import { detectReviewStall, type ReviewStallReason } from "./task-review-stall.js";
import { TASK_REVIEW_STATUS } from "./session-adopt.js";
import { healUntrackedTaskSession } from "./session-adopt-remote.js";
import {
  resolveBackend,
  resolveSessionsDirWithFallback,
  type SessionBackend,
} from "./session-backend.js";
import {
  defaultDeriveStatusInfo,
  deriveSessionStatus,
  turnEndedOnApiError,
} from "./session-status.js";
import { getStoredSettings } from "./settings.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { CLEARED_REVIEW_RUN, hasIngestedCurrentReview } from "./task-review-handle.js";
import { cutShortNote } from "./hermes-task-review.js";
import { commandSupportsSeed } from "./task-agent-resolve.js";
import { type PendingReviewPost } from "./task-github-sync.js";
import { attemptPendingReviewPost } from "./task-review-post.js";
import { unlinkFindingsFileIfPresent } from "./task-review-spawn.js";
import { isQuietVerdict, pruneQuietVerdicts } from "./task-quiet-verdict.js";
import { commandAgentBin } from "./hook-adapters/index.js";
import { pruneLateFindingsCaches } from "./task-late-findings-cache.js";
import { ingestLateFindings, staleReviewFlagPatch } from "./task-late-findings.js";
import { resolveTaskIssueContextSafe } from "./task-issue-context.js";
import {
  taskCommitTitlePath,
  taskRereviewRequestPath,
  parseReviewFindings,
  renderReviewFindingsMarkdown,
  isApprovingVerdict,
} from "./task-prompt.js";
import { buildRepairPrompt } from "./task-repair-prompt.js";
import { collectableNits, collectedNitsNote, recordCollectedNits } from "./task-collected-nits.js";
import { holdLimitedReviewSession } from "./task-review-session-hold.js";
import { resolveWorkerDelegation } from "./task-delegation.js";
import { rereviewRequestKey } from "./task-review-signals.js";
import { CLEARED_NEEDS_HUMAN } from "./task-merge-human.js";
import { resolveRepoRef } from "./host-git.js";
import { deriveTaskBranchName } from "./git-worktree.js";
import { getPRsStatus } from "./github.js";
import {
  isRateLimitGraceActive,
  isTaskInRateLimitGrace,
  recordRateLimitEvent,
} from "./task-rate-limit-grace.js";
import { rateLimitedEmptyHandoff } from "./task-in-progress-grace.js";
import { resolveMaxAutoReturnRounds } from "./task-auto-return-rounds.js";
import { autoReturnTask } from "./task-reconciler-auto-return.js";
import { resetAutoApproveBackoff } from "./task-reconciler-shared.js";
import { isParkedWithoutCommit, isSameCommit } from "./task-unchanged-round.js";

// Task Master trial 220921 / PR #743's incident — `derived.status ===
// "finished"` used to be trusted as "the review is over, and if there's no
// findings file, there never will be" the INSTANT it was observed, with no
// allowance for a review agent that's still writing its own output. That
// incident's review agent posted a real `verdict: "clean"` file 21 SECONDS
// after this reconciler's tick had already read `finished` off a stale
// latch, concluded "inconclusive," and durably recorded
// `reviewFindingsIngestedSessionId` — permanently. The real file could then
// never be read again (see the `parsed === null` branch of `isUsableSignal`
// below): a recoverable timing miss became an unrecoverable dead task.
//
// This constant is the fix's other half: for a MISSING file specifically
// (`parsed === null`), "finished" alone is no longer enough — the review
// session's own age (`sessions.createdAt`, already joined into this query,
// so no schema change) must also have crossed this grace window. A real
// review commonly involves running the repo's own verification gate before
// writing findings — task-reviewer's own bundle skill (src/bundle/skills/,
// #955) covers this, but `buildReviewPrompt` (task-prompt.ts) itself never
// instructs it, deliberately: a bare "run the gate" line there would be
// unsafe, since the obvious way to satisfy it (a formatter's write mode,
// `--fix`, a snapshot update) dirties the WORKER's own worktree this
// session is forbidden to modify. Either way, several minutes of silence
// with no file yet is the ordinary case, not evidence of a crash.
// `derived.status === "exited"` still ingests
// immediately regardless of this window — a session that has genuinely
// exited can't write anything more no matter how long is waited.
//
// This window alone is NOT sufficient, though (Hermes review, PR #754):
// crossing it while the session is demonstrably still active
// (`derived.severity === "busy"` — working/compacting/subagent/background)
// must not conclude "nothing is coming" either — a slow verification suite
// genuinely still running past 30 minutes would otherwise hit the exact
// same permanent-latch dead end this constant exists to fix, just relocated
// here instead of at 21 seconds. See `isUsableSignal`'s own comment for the
// busy exclusion this pairs with.
const REVIEW_FINDINGS_GRACE_MS = 30 * 60_000;

/**
 * The review-findings loop — a SEPARATE poll from the claimed/in_progress
 * one below (see reconcileTasks's own doc comment for why a "reviewing"
 * task otherwise has no liveness/budget dependency here at all: this is the
 * one narrow exception, scoped to reading a finished review session's
 * output, never to session death or the time budget).
 *
 * For every "reviewing" task with a review session whose derived status is
 * "finished" (or whose written verdict has sat still in a quiet session, see
 * task-quiet-verdict.ts) AND whose output hasn't already been processed
 * (`reviewFindingsIngestedSessionId !== reviewSessionId` — see that
 * column's own doc comment in schema.ts for why this check exists: a task
 * can sit "reviewing" with zero findings for a long time, polled every
 * tick, and without this marker it would be re-ingested and re-commented
 * forever):
 *
 *  - reads the round-suffixed findings file the review prompt told the
 *    agent to write to (`taskReviewFindingsPath`, task-prompt.ts) and
 *    parses it (`parseReviewFindings`) into a verdict — a missing or empty
 *    file is NOT read as "clean": `buildReviewPrompt` tells the agent to
 *    ALWAYS write the file, so an absent one means the review never really
 *    happened (crash, killed session, an agent that ignored the contract),
 *    and is posted as inconclusive instead. See `parseReviewFindings`'s own
 *    doc comment for the full contract, including its tolerant fallback for
 *    an agent that writes freeform text instead of JSON.
 *  - posts what it found (a rendered verdict either way — this is exactly
 *    the visibility gap the review-findings loop exists to close: previously
 *    a finished review was invisible outside the session's own terminal) as
 *    one comment on the task's PR, falling back to its linked issue
 *    (`postReviewFindingsComment`, task-github-sync.ts).
 *  - appends it to `tasks.reviewFindings` under a "## Round N" header —
 *    never replaces, so an earlier round survives a later one.
 *  - if the verdict is "changes-requested" AND this task hasn't already spent
 *    its round budget (`task.autoReturnRounds` vs. the resolved per-project
 *    cap — `resolveMaxAutoReturnRounds`, default
 *    `DEFAULT_MAX_AUTO_RETURN_ROUNDS`; #756 replaced the original hardcoded
 *    single round) AND Task Master is enabled: hands off to `autoReturnTask`
 *    (`reason: "review"`), the mechanism shared by every automatic
 *    "reviewing -> in_progress" trigger — flips the task back to
 *    "in_progress", increments `autoReturnRounds` (a compare-and-swap write,
 *    same as every other transition in this file — a concurrent
 *    approve/reject/give-up simply wins the race and this loop no-ops), and
 *    re-seeds the worker (`reseedTaskIfSessionExited`, task-reseed.ts,
 *    shared with reject's own re-seed but called with `force: true` here —
 *    see that function's own doc comment on why: nobody is watching to type
 *    into a still-alive worker session the way a human reviewing a reject
 *    is) with the findings as its prompt. A "clean" verdict never
 *    auto-returns — that's the whole reason file-existence stopped being
 *    the signal (see `parseReviewFindings`'s doc comment). A task that
 *    wanted another round but had none left gets one extra sentence folded
 *    into its posted comment instead, naming the cap, so a human can tell
 *    a capped task apart from one that was never going to auto-return.
 *
 * Gated on `resolveTaskMasterConfig(app).enabled` for the auto-return step
 * only (same reasoning as the claimed/in_progress loop's own "enabled"
 * gates below) — reading and posting the findings themselves is pure
 * visibility, ungated, so a disabled install still surfaces "review
 * finished" instead of going silent.
 */

// unlinkFindingsFileIfPresent is imported from ./task-review-spawn.js

async function processReviewingTasks(app: FastifyInstance): Promise<void> {
  const allRows = app.db
    .select({ task: tasks, session: sessions, project: projects })
    .from(tasks)
    .innerJoin(sessions, eq(tasks.reviewSessionId, sessions.id))
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(eq(tasks.status, TASK_REVIEW_STATUS))
    .all();
  pruneLateFindingsCaches(
    new Set(
      allRows.filter((r) => r.task.lastReviewVerdict === "inconclusive").map((r) => r.task.id),
    ),
  );
  pruneQuietVerdicts(new Set(allRows.map((r) => r.task.id)));
  if (allRows.length === 0) return;

  const now = Date.now();
  const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
  const resolvedTaskMaster = resolveTaskMasterConfig(app);

  // #760 — every host, not just LOCAL_HOST_ID. readTaskReviewFindings
  // below (SessionBackend) is what makes this safe now: it reads from
  // whichever host actually ran the review agent, instead of this
  // process's own local sessionsDir the way the pre-#760 version of this
  // loop did (which is why remote-hosted tasks used to be skipped
  // entirely here — see git history/#760 for the "why not just read
  // local and risk a false inconclusive" reasoning this used to document).
  // Grouped by the REVIEW SESSION's own host — the host the review agent
  // actually ran on, which is where its findings file is (#1724: the
  // reviewer joins the worker's host). Keying on the PROJECT's host would
  // read the findings from a machine that never ran the review, so the
  // findings would never be ingested.
  const byHost = new Map<string, typeof allRows>();
  for (const row of allRows) {
    const hostId = resolveSessionHostId(app, row.session);
    const group = byHost.get(hostId) ?? [];
    group.push(row);
    byHost.set(hostId, group);
  }
  if (byHost.size === 0) return;

  await Promise.all(
    [...byHost.entries()].map(async ([hostId, hostRows]) => {
      const backend = resolveBackend(app, hostId);
      let liveMap: Record<string, SessionInfo | null>;
      try {
        liveMap = await backend.liveStatus(
          hostRows.map((r) => String(r.session.id)),
          idleThresholdMs,
        );
      } catch (err) {
        app.log.warn(
          { hostId, err },
          "task reconcile: host unreachable, skipping its review sessions",
        );
        return;
      }

      for (const row of hostRows) {
        await runTaskStep(app, row.task.id, "reviewingTasks", async () => {
          // Issue #4351 — one step on the host: the verdict is not latched unless the
          // return to the worker that follows can also be sent.
          await onTaskHost(app, row.task, async () => {
            const { task, session, project } = row;

            // #2929 — a local null is "not adopted yet". Adopt before ingesting.
            // Unverifiable retries until the findings grace has elapsed, then
            // the inconclusive path below runs (same bound main already had).
            if (
              await healUntrackedTaskSession(app, {
                hostId,
                session,
                project,
                liveMap,
                idleThresholdMs,
                backend,
                pastDeadline: now - session.createdAt.getTime() >= REVIEW_FINDINGS_GRACE_MS,
                since: task.reviewingAt,
              })
            ) {
              return;
            }

            // Every row here has a review session — the query inner-joins
            // `sessions` on `tasks.reviewSessionId`. That matters: unlike the bare
            // equality this replaced, `hasIngestedCurrentReview` is false for a
            // task with no review session, so a row that slipped in without one
            // (an outer join, a hand-built row) would fall through to ingestion.
            const info = liveMap[String(session.id)];
            if (hasIngestedCurrentReview(task)) {
              // An inconclusive verdict latched against this very session may be
              // superseded by a findings file written after the fact (a human
              // re-prompted the reviewer once its quota recovered).
              if (info !== undefined) {
                await ingestLateFindings(app, {
                  task,
                  session,
                  info,
                  backend,
                  ingest: async (parsed, finished) => {
                    const result = await ingestReviewOutcome(app, {
                      task,
                      project,
                      parsed,
                      finished,
                      noFindingsReason: "",
                      now,
                      backend,
                      resolvedTaskMaster,
                      latch: { kind: "session", sessionId: session.id },
                      supersedeInconclusive: true,
                      cleanupFindingsFile: () =>
                        unlinkFindingsFileIfPresent(app, backend, task.id, task.autoReturnRounds),
                    });
                    // "deferred" keeps the late file unconsumed, so it is retried.
                    if (result === "deferred") return result;
                  },
                });
              }
              return;
            }

            if (info === undefined) return;
            const derived = deriveSessionStatus({
              dbStatus: session.status,
              info: defaultDeriveStatusInfo(info),
            });

            // #760 — genuinely absent/empty (readTaskReviewFindings resolves
            // `null`) is NOT the same outcome as a read failure (it throws):
            // the former means "the review really did write nothing, treat as
            // inconclusive"; the latter (host unreachable, a peer 5xx, a
            // filesystem permission error, or a 404 from a peer too old to
            // have this route — version skew) means "we don't actually know
            // yet" and must `continue` to the next row rather than fall
            // through and ingest a guess. The pre-#760 local-only version of
            // this block did NOT make that distinction — a read failure fell
            // through to `findings = null` exactly like a missing file,
            // silently risking a false "inconclusive" comment on a real read
            // error. Fixed here as part of introducing the same read for
            // remote hosts, where a transient network blip is far more likely
            // than a local disk read ever failing.
            let findings: string | null;
            try {
              findings = await backend.readTaskReviewFindings(task.id, task.autoReturnRounds);
            } catch (err) {
              app.log.warn(
                { err, taskId: task.id, round: task.autoReturnRounds },
                "task reconcile: failed to read review findings file — retrying next tick",
              );
              return;
            }
            // `parseReviewFindings`'s own doc comment: file-existence stopped
            // being a safe signal the moment `buildReviewPrompt` started asking
            // for an explicit verdict — `parsed` (not `findings`) is now what
            // both gates below key off. `parsed === null` covers a missing OR
            // empty file, i.e. "wrote nothing", never a real "clean" verdict.
            const parsed =
              findings !== null
                ? parseReviewFindings(findings, {
                    ignorePrevious: task.lastReviewVerdict === "approved-with-suggestions",
                  })
                : null;

            // Hermes review, PR #576 — a review agent that never derives
            // "finished" (exits right after its turn instead of staying running,
            // unlike the worker preamble's own instruction — buildReviewPrompt
            // now tells it to as well, but this doesn't rely on compliance) was
            // previously skipped forever: no comment, no auto-return, silent.
            // "exited" is always a usable signal — a session that has genuinely
            // exited can't write anything more no matter how long is waited, so
            // there's nothing left to gain by delaying past it, whether or not
            // it left a findings file behind. (This also closes a pre-existing
            // gap this comment used to document: a session that crashed BEFORE
            // writing anything used to leave `parsed === null` unaccepted here,
            // and the task just stalled in "reviewing" forever with no comment
            // at all — "exited" alone now surfaces it as inconclusive instead.)
            //
            // Split on whether a findings file was actually read (see
            // `REVIEW_FINDINGS_GRACE_MS`'s own doc comment for the incident
            // this split fixes). A REAL file (`parsed !== null`) is trustworthy
            // the instant `finished` latches — nothing more to wait for. A
            // MISSING file (`parsed === null`) is NOT immediately trustworthy
            // as "never coming": `finished` is a hook-confirmed "a turn ended,"
            // not "the review agent gave up entirely," and the review prompt
            // now asks for a full verification-gate run before the file is
            // written. Deliberately NOT re-gated on `finished` for the
            // grace-elapsed branch below — a review session that's been alive
            // this long with no findings file and hasn't even reached
            // "finished" once is itself the failure worth surfacing (a hung or
            // runaway session), not a reason to keep waiting silently forever.
            //
            // Hermes review, PR #754 — grace-elapsed alone isn't enough: a
            // session with `severity === "busy"` (working/compacting/subagent/
            // background — session-status.ts's own grouping) is DEMONSTRABLY
            // still doing something, e.g. genuinely still running the repo's
            // verification gate past 30 minutes on a slow suite. Ingesting that
            // as inconclusive would permanently latch `reviewFindingsIngestedSessionId`
            // out from under a real verdict that's still coming — the exact
            // dead end this PR exists to fix, just relocated to the 30-minute
            // mark, and worse than main: main never ingested a still-active
            // session at all. Only a session that has gone quiet (idle,
            // blocked on a human, erroring, or genuinely `finished`) past the
            // grace window, or `exited` outright, is treated as "nothing more
            // is coming."
            // Rate-limit grace window (review-agent path) — when the review
            // session hit a `rate_limit` stop_failure and hasn't yet written a
            // findings file, give it a few minutes to recover before treating
            // it as inconclusive. Without this, a review agent that ran out
            // of subscription quota mid-review posts an inconclusive verdict
            // and strands the task in `reviewing` indefinitely —
            // `wantsAutoReturn` below requires `derived.status === "finished"`,
            // never true for `api_error`, so the normal path's auto-return is
            // unreachable for this case. The worker path has the matching
            // check above the main reconcile loop's "-> reviewing" transition.
            //
            // Only applies when `parsed === null` (no findings file written
            // yet) — a real findings file should advance normally, and a wrong
            // verdict on a real review is worse than a wait. `hasCommitsPastBase`
            // doesn't apply here: review findings are stored on disk, not on
            // the worktree branch, so the worker's commit-progress signal
            // isn't available. Pass `false` (no progress to protect) — the
            // session's own liveness + the elapsed `REVIEW_FINDINGS_GRACE_MS`
            // are the safety nets if the grace check mis-fires.
            //
            // Capture first (Hermes review, PR #1027) — the rate_limit
            // classification lives on the task row (`lastRateLimitAt`) so it
            // survives `PtyManager.clearStaleErrorIfOlderThan` (default 30 min)
            // clearing the session's in-memory `errorState`. Without capture,
            // a long grace would silently truncate the moment the session's
            // error state TTLs. The function returns the timestamp it just
            // wrote (or null if no write) so the grace check below can use
            // it without re-reading the task row.
            if (info !== null && parsed === null && info.errorDetail === "rate_limit") {
              const capturedAt = await recordRateLimitEvent(app, task.id, info);
              if (capturedAt !== null) {
                task.lastRateLimitAt = capturedAt;
              }
            }
            // Hermes review (PR #1027, round 3) — review-agent path needs
            // the same durable fallback the worker path got in round 2.
            // The live `isRateLimitGraceActive` check below requires
            // `errorState === "api_error"`; once `staleErrorSeconds` (default
            // 30 min) clears the session's error state, a review agent
            // with `rateLimitGraceMinutes > 30` falls through to
            // `isUsableSignal` and gets posted as inconclusive — the
            // truncation round 2 fixed for workers but only on the worker
            // side. The durable `lastRateLimitAt` column survives the
            // session TTL, so this fallback covers the long-grace case for
            // review agents too. Same scope guard as the worker path: the
            // durable `continue` only applies when there's no live
            // `api_error` (a fresh non-rate_limit error must still fall
            // through to the inconclusive path, not be silently graced).
            // #4610 — a reviewer stopped by its usage limit is held until the
            // reset: no verdict, comment or round, however long that takes.
            if (
              parsed === null &&
              (await holdLimitedReviewSession(app, {
                task,
                session,
                info,
                status: derived.status,
                now,
              }))
            ) {
              return;
            }
            if (info !== null && parsed === null && !turnEndedOnApiError(derived.status)) {
              if (isTaskInRateLimitGrace(task, resolvedTaskMaster.rateLimitGraceMinutes)) {
                return;
              }
            }
            if (
              info !== null &&
              parsed === null &&
              isRateLimitGraceActive(
                { errorState: info.errorState, errorDetail: info.errorDetail },
                { lastRateLimitAt: task.lastRateLimitAt },
                {
                  graceMinutes: resolvedTaskMaster.rateLimitGraceMinutes,
                  hasCommitsPastBase: false,
                },
              )
            ) {
              return;
            }

            const turnEnded = derived.status === "finished" || derived.status === "exited";
            // #4652 — a written verdict must not wait for a signal that broken
            // hooks never send. It then counts as a finished review.
            const quietVerdict =
              !turnEnded &&
              isQuietVerdict({
                taskId: task.id,
                sessionId: session.id,
                round: task.autoReturnRounds,
                dbStatus: session.status,
                info,
                findings,
                parsed,
                now,
              });
            const isUsableSignal =
              parsed !== null
                ? turnEnded || quietVerdict
                : derived.status === "exited" ||
                  (derived.severity !== "busy" &&
                    now - session.createdAt.getTime() >= REVIEW_FINDINGS_GRACE_MS);
            if (!isUsableSignal) return;

            // Hermes review, PR #754 — wording keyed on `derived.status`
            // itself, not just "was it exited," so a session ingested via the
            // grace-elapsed branch above (which — per the comment on
            // `isUsableSignal` — can be `finished`, `idle`, an `awaiting_*`
            // block, or an error state, never `busy`) never gets a claim about
            // what happened to it that isn't true. A killed/crashed session
            // (`exited`) never "finished" anything; a merely quiet-but-not-
            // finished session didn't either.
            const noFindingsReason =
              derived.status === "exited"
                ? "Review agent ended without writing a findings file"
                : derived.status === "finished"
                  ? "Review agent finished but wrote no findings file"
                  : "Review agent produced no findings file within the expected time";
            const result = await ingestReviewOutcome(app, {
              task,
              project,
              parsed,
              finished: derived.status === "finished" || quietVerdict,
              noFindingsReason,
              now,
              backend,
              resolvedTaskMaster,
              // The joined session IS `task.reviewSessionId` (see the query's
              // inner join), which is what the ingest marker has to equal.
              latch: { kind: "session", sessionId: session.id },
              cleanupFindingsFile: () =>
                unlinkFindingsFileIfPresent(app, backend, task.id, task.autoReturnRounds),
            });
            // "deferred" and "superseded" used nothing.
            if (quietVerdict && result === undefined) {
              app.log.warn(
                {
                  taskId: task.id,
                  sessionId: session.id,
                  hostId,
                  agent: commandAgentBin(session.command) ?? "unknown",
                },
                "task reconcile: used a review verdict without a finished signal — check this agent's hooks",
              );
            }
          });
        });
      }
    }),
  );
}

/**
 * Everything that happens once a review's outcome is known, whoever produced
 * it: the round comment, the durable verdict write, the PR review, the
 * suggestions round or the auto-return. Split out of `processReviewingTasks`
 * so a review that is not a local session can finish through the same path.
 *
 * `parsed` is null when the reviewer produced nothing usable (the verdict is
 * then `inconclusive`, worded with `noFindingsReason`). `finished` says the
 * review ended deliberately — a finished turn, not a crash or a timeout — and
 * gates both auto-return paths. `latch` names the review this outcome belongs
 * to — a local session or a run on an external reviewer — and must be the
 * task's CURRENT one, since it becomes the ingest marker
 * `hasIngestedCurrentReview` compares against (a mismatch would never latch,
 * and every tick would ingest and comment again). For a run the durable write
 * is also guarded on that run still being the task's, so an outcome that
 * arrives after the task moved to a fresh run is dropped rather than recorded
 * against it. `reviewedHeadSha`, when the reviewer knows which head it was
 * asked to review, is what `lastReviewedHeadSha` records; without it the PR
 * head the poller last saw is used. `cleanupFindingsFile` runs once the
 * outcome is durable, and also when a concurrent decision beat this write to
 * it.
 *
 * Returns "deferred", having written nothing, when an approval on an
 * auto-approve project cannot yet be compared with the PR head (#4544), and
 * "superseded" when a concurrent decision beat the write.
 */
async function ingestReviewOutcome(
  app: FastifyInstance,
  input: {
    task: typeof tasks.$inferSelect;
    project: typeof projects.$inferSelect;
    parsed: ReturnType<typeof parseReviewFindings> | null;
    finished: boolean;
    noFindingsReason: string;
    now: number;
    backend: SessionBackend;
    resolvedTaskMaster: ReturnType<typeof resolveTaskMasterConfig>;
    latch: { kind: "session"; sessionId: number } | { kind: "run"; runId: string };
    reviewedHeadSha?: string;
    /** The write only lands while the verdict is still `inconclusive` and the
     * review session is the one being ingested (a late findings file). */
    supersedeInconclusive?: boolean;
    cleanupFindingsFile: () => Promise<unknown>;
  },
): Promise<"deferred" | "superseded" | void> {
  const {
    task,
    project,
    parsed,
    finished,
    noFindingsReason,
    now,
    backend,
    resolvedTaskMaster,
    latch,
    cleanupFindingsFile,
  } = input;
  // A suggestions round spends no round, so a re-review after one (the
  // worker asked for it) shares its counter with the review before it.
  const roundLabel = reviewRoundLabel(task, input.supersedeInconclusive, task.reviewFindings);

  const commentBody = parsed
    ? `${roundLabel}\n\n${renderReviewFindingsMarkdown(parsed)}${cutShortNote(finished, latch)}`
    : `${roundLabel}\n\n${noFindingsReason} — treat this review as inconclusive.`;

  // Hermes review, PR #576 — a non-seed-capable worker adapter (e.g.
  // gemini/pi — every registered adapter, including OpenCode,
  // has initialPromptArgs by now; see getAdapterInitialPromptArgs's
  // own doc comment for the current list) can't receive the findings
  // as an initial prompt at all (reseedTaskIfSessionExited delivers
  // argv-only, same as every other Task Master spawn). Auto-returning
  // anyway would burn the task's
  // one round, flip it to in_progress, and spawn a fresh session with
  // NO instructions — one that never ends a turn, so the task just
  // rides its budget out and fails. Recording + commenting the
  // findings still happens; only the auto-return (and the round it
  // would spend) is skipped, leaving a human to act on what's now
  // visible on the task and the PR.
  // Hermes review, PR #580 — a review agent that crashes mid-review
  // AFTER writing a partial findings file also derives "exited" with
  // a non-null file, so accepting "exited" for INGESTION (above)
  // would also let a half-written review consume the task's one
  // auto-return round. Only a genuine "finished" (a deliberate,
  // complete turn end) is trustworthy enough to act on automatically
  // — "exited" findings are still ingested and commented, just not
  // auto-returned.
  //
  // `parsed?.verdict === "changes-requested"` (not `findings !== null`)
  // is the regression guard this verdict contract exists for: a
  // reviewer that writes JSON with `verdict: "clean"` must NOT
  // auto-return. Under the old "findings !== null means act on it"
  // rule, always writing a file (this PR's whole point — see
  // buildReviewPrompt) would have made a clean review indistinguishable
  // from one requesting changes, spending the task's one auto-return
  // round respawning the worker with nothing to do.
  // #756 — "wants to" is now distinct from "is allowed to": a verdict
  // of "changes-requested" alone no longer decides the outcome, the
  // resolved per-project cap does too. Split so a capped task can
  // still be told WHY it's stuck (see cappedNote below) rather than
  // silently doing nothing, which was the pre-#756 behavior once a
  // task had already spent its one round.
  // #3807 — a rate-limited round that added nothing must not spend another
  // auto-return. A round that committed is reviewed exactly as today; the
  // stamp alone also matches that round. A skipped stall (null) would
  // otherwise auto-return the empty one.
  // #4626 — after a human push, the round before it says nothing about this verdict.
  const rateLimitedEmpty = !task.humanPushRearmed && (await rateLimitedEmptyHandoff(app, task));
  const wantsAutoReturn =
    finished &&
    parsed !== null &&
    parsed.verdict === "changes-requested" &&
    resolvedTaskMaster.enabled &&
    task.worktreePath !== null &&
    task.agentCommand !== null &&
    commandSupportsSeed(task.agentCommand) &&
    !rateLimitedEmpty;
  const maxRounds = resolveMaxAutoReturnRounds(project, resolvedTaskMaster.maxAutoReturnRounds);
  const capReached = task.autoReturnRounds >= maxRounds;
  // A loop that has stopped converging asks a human rather than
  // running out the cap on the same defect. Only worth a lookup when a
  // return was otherwise about to happen.
  const stall =
    wantsAutoReturn && !capReached ? await detectReviewStall(app, task, project, parsed!) : null;
  const shouldAutoReturn = wantsAutoReturn && !capReached && stall === null;
  // #737 — one local, not two independent `parsed?.verdict ??
  // "inconclusive"` expressions: this is both the durable column
  // value AND the verdict `postReviewFindingsComment` maps onto a
  // gating review event below, and they can't be allowed to drift.
  const verdict = parsed?.verdict ?? "inconclusive";
  // Issue #1039 — the PR head SHA this round's ingested findings are
  // actually about, read from the existing github-pr-poller.ts cache (an
  // approving session review also reads it live, below). Best-effort:
  // a cache miss (poller hasn't hit this repo yet, or no prNumber)
  // just leaves the column at its previous value, same as any other
  // best-effort lookup in this loop. A reviewer that was told which head to
  // review (a run) already knows the answer, which is more exact than whatever
  // the poller has cached by now.
  let reviewedHeadSha: string | undefined = input.reviewedHeadSha;
  // The pull request has commits this session's approval never covered.
  let headMoved = false;
  // `reviewedHeadSha` is then only a guess, so it is not recorded as covered.
  let coveredUnknown = false;
  if (reviewedHeadSha === undefined && task.prNumber !== null) {
    const repoRef = await resolveRepoRef(app, project);
    const cached = repoRef ? getPRsStatus(repoRef.owner, repoRef.repo) : null;
    let prHeadSha = cached?.prs.find((p) => p.number === task.prNumber)?.headSha;
    // #4544 — an approval is about to be trusted for a merge, and the cache can
    // lag a push made while the reviewer was working.
    const approving = latch.kind === "session" && isApprovingVerdict(verdict);
    // Auto-approve would merge on this verdict, so neither read may be guessed.
    const mustCompare = approving && project.autoApprove;
    const deferIngest = (unknown: string): "deferred" => {
      app.log.warn(
        { taskId: task.id },
        `task reconcile: ${unknown} is unknown — the approving review is ingested on a later tick`,
      );
      return "deferred";
    };
    if (approving) {
      const live = repoRef ? await livePrHead(app, task, repoRef) : null;
      if (live === null && mustCompare) return deferIngest("the pull request head");
      prHeadSha = live ?? prHeadSha;
    }
    reviewedHeadSha = prHeadSha;
    // #4468 — a session reviewer read the worktree, not the pull request.
    if (prHeadSha !== undefined && latch.kind === "session") {
      const covered = await sessionReviewedHead(app, task, prHeadSha);
      if (covered === null && mustCompare) return deferIngest("the reviewed commit");
      reviewedHeadSha = covered ?? prHeadSha;
      coveredUnknown = covered === null;
      headMoved = approving && reviewedHeadSha !== prHeadSha;
    }
  }
  // Docs and nit suggestions are collected for a later sweep, not applied: the
  // verdict then proceeds like a plain approval. An unfinished run is held for a
  // human, so nothing is collected from it.
  const nits =
    !headMoved &&
    (latch.kind === "session" || finished) &&
    parsed?.verdict === "approved-with-suggestions" &&
    resolvedTaskMaster.enabled
      ? collectableNits(
          app,
          parsed.findings.map((f) => ({
            file: f.path,
            line: f.line,
            kind: f.kind,
            text: f.body,
          })),
        )
      : null;
  // An approval that left only suggestions: same preconditions as any
  // auto-return (a finished review, a worker that can take a seed) but
  // NOT capped — the round it sends costs nothing.
  const wantsSuggestionsRound =
    !headMoved &&
    nits === null &&
    finished &&
    parsed !== null &&
    parsed.verdict === "approved-with-suggestions" &&
    resolvedTaskMaster.enabled &&
    task.worktreePath !== null &&
    task.agentCommand !== null &&
    commandSupportsSeed(task.agentCommand);

  // Hermes review, PR #576 — record BEFORE posting the PR comment
  // (previously the reverse), and CAS on `status = "reviewing"` even
  // for the non-transitioning write: a concurrent approve/reject/
  // give-up racing this same tick should win outright — this loop
  // then does neither the DB write nor the PR comment for a decision
  // the task no longer reflects, rather than a comment landing with
  // no matching DB write behind it.
  //
  // lastReviewVerdict rides this same write (durable, not re-derived
  // from the rendered reviewFindings prose) — the auto-approve sweep
  // (processAutoApprovals) reads it back later to gate approving a
  // task with no human in the loop. Written here regardless of
  // whether auto-approve exists/is enabled on this project: the write
  // is inert until read, and landing it now means real verdict data
  // has already accumulated by the time auto-approve ships.
  //
  // #756 — no longer bundles the round-increment fields (autoReturnRounds/
  // status/lastAutoReturnReason): those now live in autoReturnTask's own
  // CAS write, shared with every other auto-return trigger, not just this
  // one. This write stays CAS'd on `status = "reviewing"` on its own —
  // splitting the two writes narrows, but doesn't remove, the same
  // "a concurrent decision wins outright" guarantee: if THIS write's CAS
  // succeeds and a concurrent approve/reject/give-up lands before
  // autoReturnTask's own CAS runs, that second CAS simply fails and
  // autoReturnTask returns `{ ok: false }` — no round is spent, no
  // transition is recorded.
  // Issue #1038 — folded into this same durable write, not a
  // follow-up write after the GitHub comment post below: this column
  // is the ground truth "the machine actually stopped" signal the
  // board reads, and this write IS the moment a capped task's
  // findings are durably ingested (reviewFindingsIngestedSessionId
  // below), regardless of what the verdict turned out to be. Setting
  // it here, ahead of the post, means a crash between this write and
  // the post (reached only when wantsAutoReturn, i.e. changes were
  // requested — see cappedNote below) leaves the banner CORRECT
  // (needs a human) with only the notice comment missing.
  //
  // Hermes review (PR #1040) — deliberately `capReached` alone, NOT
  // `wantsAutoReturn && capReached`: a capped task whose FINAL review
  // comes back clean or inconclusive is just as genuinely parked as
  // one that wanted (and was denied) another round — nothing
  // auto-returns a non-"changes-requested" verdict either way — but
  // gating on wantsAutoReturn left that case never announced, so the
  // board kept claiming "review in flight" on a task nothing further
  // would ever touch. This durable write only runs when a review's
  // output is being ingested (isUsableSignal above), so `capReached`
  // alone already means "a capped task's findings were just
  // ingested" — no separate ingest-pointer comparison needed here.
  const announcingCap = (capReached || stall !== null) && !wantsSuggestionsRound && !headMoved;
  const needsHumanReason: "cap" | ReviewStallReason | null = announcingCap
    ? capReached
      ? "cap"
      : stall
    : null;
  // #756 — a task that wanted another round but had none left gets one
  // extra sentence folded into the SAME comment, rather than a second
  // post: today's single-comment-per-round shape stays exactly that,
  // shape, just occasionally longer. This is also the only place a
  // human ever learns the round cap was the reason nothing moved —
  // without it, a capped task looks identical to one that was never
  // going to auto-return in the first place.
  //
  // Task 258971's investigation: this note must be appended to
  // `reviewSummary` too, not just `body` — `postReviewFindingsComment`
  // posts `reviewSummary` as the review's own text whenever there are
  // anchored findings (`params.findings !== undefined && anchored.length
  // > 0`), which is the common case for a real changes-requested
  // verdict. Appending only to `body` meant the note was silently
  // dropped on every review that actually had findings to anchor —
  // exactly the capped-and-parked case this exists to surface.
  const cappedNote =
    wantsAutoReturn && capReached
      ? `\n\n_Automatic round cap (${maxRounds}) reached for this task — it needs a human to take it from here._`
      : stall === "finding-persisted"
        ? "\n\n_The same earlier finding is still open after two rounds — the automatic loop has stopped; this task needs a human to take it from here._"
        : stall === "no-progress"
          ? "\n\n_The worker returned without pushing a change — the automatic loop has stopped; this task needs a human to take it from here._"
          : "";

  // The retry marker rides the SAME write as the verdict, so an approving
  // verdict is never visible to auto-approve without the record that its
  // review post is still owed. Nothing to post to (no PR and no issue) is no
  // marker. A new round overwrites an older round's marker: its post is moot.
  const pendingPost: PendingReviewPost | null =
    task.prNumber !== null || task.issueNumber !== null
      ? {
          key: `${task.id}-${now}`,
          body: commentBody + cappedNote,
          ...(parsed
            ? {
                reviewSummary: `${roundLabel}\n\n${renderReviewFindingsMarkdown(parsed, "review-body")}${cutShortNote(finished, latch)}${cappedNote}`,
                findings: parsed.findings,
              }
            : {}),
          verdict,
          ...(reviewedHeadSha !== undefined ? { reviewedHeadSha } : {}),
          posted: false,
          createdAt: now,
        }
      : null;
  const pendingRaw = pendingPost ? JSON.stringify(pendingPost) : null;
  const historyBody = nits ? `${commentBody}\n\n${collectedNitsNote(nits)}` : commentBody;
  const appendedFindings = task.reviewFindings
    ? `${task.reviewFindings}\n\n${historyBody}`
    : historyBody;
  const updated = app.db
    .update(tasks)
    .set({
      reviewFindings: appendedFindings,
      reviewPostPending: pendingRaw,
      ...(latch.kind === "session"
        ? { reviewFindingsIngestedSessionId: latch.sessionId }
        : { reviewRunIngestedId: latch.runId }),
      lastReviewVerdict: verdict,
      openReviewPoints:
        parsed &&
        (verdict === "changes-requested" || (verdict === "approved-with-suggestions" && !nits))
          ? renderReviewFindingsMarkdown(parsed, "worker-prompt")
          : null,
      // A new review ends any hold for a round that added no commit.
      roundOwesCommit: false,
      // An inconclusive review judged nothing, so its re-run is still the
      // first verdict on the human's push.
      ...(verdict !== "inconclusive" ? { humanPushRearmed: false } : {}),
      // #4610 — a verdict (findings written during a hold) ends the hold.
      reviewProviderLimitedSessionId: null,
      // #3348 — only a Hermes run that did not complete. A session that exits
      // after writing findings is a supported completion (#576); `finished`
      // is false for it, but marking that unfinished would stop auto-approve
      // for every agent that ends its process at the end of the turn.
      // Auto-return already refuses `exited` on its own (#580).
      lastReviewUnfinished: latch.kind === "run" && !finished,
      // A fresh review of the current head supersedes any carried
      // approval — the verdict above is now earned, not inherited.
      approvalCarriedAt: null,
      // #4647 — an approval over findings does not cover a new review's.
      openThreadsAccepted: null,
      // Task 409707 — anchors reannounceInconclusiveReviewsAfterGrace's
      // grace window; see that column's own doc comment in schema.ts.
      lastReviewVerdictAt: new Date(now),
      // #4544 — a new review round for the head this one did not cover, armed
      // like any other. The ingest marker above no longer matches, so nothing
      // reads this verdict as the current review's. Spends no round.
      ...(headMoved
        ? {
            reviewSessionId: null,
            reviewSeedDelivered: null,
            reviewSpawnClaimedAt: null,
            ...CLEARED_REVIEW_RUN,
            // The new round gets its own CI wait and inconclusive re-arm.
            reviewingAt: new Date(now),
            inconclusiveReviewRearmCount: 0,
          }
        : {}),
      ...(announcingCap
        ? { autoReturnCapAnnouncedAt: new Date(), needsHumanReason }
        : staleReviewFlagPatch(task)),
      ...(reviewedHeadSha !== undefined ? { lastReviewedHeadSha: reviewedHeadSha } : {}),
      // An inconclusive review judged nothing, so it covered nothing.
      ...(verdict !== "inconclusive" && !coveredUnknown && reviewedHeadSha !== undefined
        ? { reviewCoveredHeadSha: reviewedHeadSha }
        : {}),
    })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.status, "reviewing"),
        ...(input.supersedeInconclusive && latch.kind === "session"
          ? [
              eq(tasks.lastReviewVerdict, "inconclusive"),
              eq(tasks.reviewSessionId, latch.sessionId),
            ]
          : []),
        // A run must also still be un-ingested: a second outcome for the same
        // run (e.g. the poll pass's catch after a throw from the post below)
        // loses instead of overwriting the verdict already recorded.
        ...(latch.kind === "run"
          ? [
              eq(tasks.reviewRunId, latch.runId),
              or(isNull(tasks.reviewRunIngestedId), ne(tasks.reviewRunIngestedId, latch.runId)),
            ]
          : []),
      ),
    )
    .run();
  // Lost the race — the findings file is still stale for whatever
  // reconcile this task next (a rejected task keeps the same
  // autoReturnRounds, so its next review reuses this exact
  // round-suffixed path), so unlink it here too, before giving up on
  // this row.
  if (updated.changes === 0) {
    await cleanupFindingsFile();
    return "superseded";
  }

  // The DB write above is now durable — the file has nothing left to
  // offer a later reconcile pass, and leaving it in place is exactly
  // what would cause a same-round re-review (reject keeps
  // autoReturnRounds unchanged) to re-ingest THIS round's content as
  // if it were fresh.
  await cleanupFindingsFile();
  if (nits) recordCollectedNits(app, task, nits);
  if (headMoved && latch.kind === "session") {
    app.log.info(
      { taskId: task.id, reviewedHeadSha },
      "task reconcile: the PR head moved during the review — starting a fresh review",
    );
    // The reviewer is an idle TUI that the write above just unlinked.
    void killSession(app, latch.sessionId).catch((err) => {
      app.log.warn(
        { err, taskId: task.id, reviewSessionId: latch.sessionId },
        "task reconcile: failed to kill the superseded review session",
      );
    });
  }
  // A freshly ingested verdict deserves an immediate auto-approve
  // attempt, not the wait built up by earlier rounds' not-yet-eligible
  // visits.
  resetAutoApproveBackoff(task.id);
  // The post, then (approving verdicts) the own-thread resolution: both are
  // tracked by the marker written above, so a transient failure in either is
  // retried by a later tick (retryPendingReviewPosts) instead of being lost.
  if (pendingPost && pendingRaw) {
    await attemptPendingReviewPost(
      app,
      task,
      project,
      pendingPost,
      pendingRaw,
      false,
      resetAutoApproveBackoff,
    );
  }

  if (wantsSuggestionsRound) {
    const issueContext = await resolveTaskIssueContextSafe(app, task, project);
    const sessionsDir = await resolveSessionsDirWithFallback(app, backend, {
      taskId: task.id,
      hostId: resolveTaskWorkerHost(app, task),
    });
    const suggestionsPrompt = buildRepairPrompt({
      task: {
        ...task,
        comments: issueContext?.comments,
        parent: issueContext?.parent,
        siblings: issueContext?.siblings,
      },
      branchName: task.branchName ?? deriveTaskBranchName(task),
      worktreePath: task.worktreePath!,
      budgetMinutes: resolvedTaskMaster.budgetMinutes,
      agentCommand: task.agentCommand,
      delegation: resolveWorkerDelegation(app, task.agentCommand, task, "suggestions"),
      issueLabel: app.config.MULLION_TASK_LABEL,
      hasSetupRecipe: Boolean(project.setupRecipe?.trim()),
      points: {
        suggestions: { suggestions: renderReviewFindingsMarkdown(parsed!, "worker-prompt") },
      },
      rereviewRequestPath: taskRereviewRequestPath(
        sessionsDir,
        task.id,
        rereviewRequestKey(new Date(now)),
      ),
      commitTitlePath: project.conventionalCommitTitles
        ? taskCommitTitlePath(sessionsDir, task.id)
        : undefined,
    });
    await autoReturnTask(app, task, project, {
      reason: "suggestions",
      seedPrompt: suggestionsPrompt,
      // Nothing re-reads an ingested review: a failed restart keeps the prompt.
      expectedReview: { reviewSessionId: task.reviewSessionId, reviewRunId: task.reviewRunId },
      // The row still carries the previous spell's head: this ingest already
      // wrote the head the worker is about to build on.
      roundStartHeadSha: reviewedHeadSha ?? task.lastReviewedHeadSha,
    });
    return;
  }

  if (!shouldAutoReturn) return;

  // #939/#1016 — resolved once per spawn, fail-open — see
  // task-issue-context.ts's own doc comment.
  const issueContext = await resolveTaskIssueContextSafe(app, task, project);
  const prompt = buildRepairPrompt({
    task: {
      ...task,
      comments: issueContext?.comments,
      parent: issueContext?.parent,
      siblings: issueContext?.siblings,
    },
    branchName: task.branchName ?? deriveTaskBranchName(task),
    worktreePath: task.worktreePath!,
    budgetMinutes: resolvedTaskMaster.budgetMinutes,
    agentCommand: task.agentCommand,
    delegation: resolveWorkerDelegation(app, task.agentCommand, task, "review"),
    issueLabel: app.config.MULLION_TASK_LABEL,
    hasSetupRecipe: Boolean(project.setupRecipe?.trim()),
    // Rendered, not the raw findings-file content — `shouldAutoReturn`
    // guarantees `parsed !== null` here, but `parsed` may be JSON; the
    // worker should read prose, not the wire format Mullion parses.
    points: { review: { findings: renderReviewFindingsMarkdown(parsed!, "worker-prompt") } },
    // #778 — resolved against the OWNING host's own sessionsDir; see
    // spawnReviewAgentNow's own comment for the full rationale.
    commitTitlePath: project.conventionalCommitTitles
      ? taskCommitTitlePath(
          await resolveSessionsDirWithFallback(app, backend, {
            taskId: task.id,
            hostId: resolveTaskWorkerHost(app, task),
          }),
          task.id,
        )
      : undefined,
  });
  await autoReturnTask(app, task, project, {
    reason: "review",
    seedPrompt: prompt,
    // A Re-review during the awaits above must win over these findings.
    expectedReview: { reviewSessionId: task.reviewSessionId, reviewRunId: task.reviewRunId },
    // Same as the suggestions return above: the in-memory row's
    // lastReviewedHeadSha is the head this spell started from, not the head
    // the worker is being sent back to.
    roundStartHeadSha: reviewedHeadSha ?? task.lastReviewedHeadSha,
  });
}

/**
 * Issue #1039 — the follow-up half of #1038's fix. A capped, parked task
 * (`autoReturnCapAnnouncedAt` non-null — see that column's own doc comment
 * in schema.ts) has spent every automatic round it's allowed, but a human
 * can still fix the underlying problem out-of-band by pushing directly to
 * the PR branch instead of clicking Reject in the UI. Before this, nothing
 * ever re-evaluated that task: `reviewSessionId` stays fixed, no new review
 * spawns (processPendingReviewSpawns only spawns for a null reviewSessionId
 * — see the docblock on `reconcileTasks` below), and `lastReviewVerdict`
 * stays frozen at whatever the last automatic round produced — so a human
 * had to hand-approve even a fix that visibly resolved everything.
 *
 * This re-arms exactly ONE more genuine review when the PR's head SHA has
 * moved past the one the task's own findings were last ingested against —
 * clearing `autoReturnCapAnnouncedAt`/`reviewSessionId`/`reviewSeedDelivered`/
 * `reviewSpawnClaimedAt` so `processPendingReviewSpawns` picks the task back
 * up, the same shape the `in_progress -> reviewing` transition below already
 * produces (all four fields, not three — a successful spawn never clears its
 * own `reviewSpawnClaimedAt` claim, so it's still set from the round that
 * produced this parked state; leaving it would make processPendingReviewSpawns'
 * own claim CAS refuse to spawn for up to REVIEW_SPAWN_CLAIM_STALE_MS, or
 * permanently once this row stops matching this sweep's own query below).
 * Deliberately does NOT touch `autoReturnRounds` — the human did the work,
 * not the worker, so this doesn't spend a round. It also can't loop
 * autonomously — each cycle requires a fresh, GENUINE head-SHA change —
 * because this write always stamps `lastReviewedHeadSha` itself, even on a
 * null-baseline re-arm (see below): without that, a re-arm whose own
 * triggered review happened to ingest while the poller's cache was cold
 * (routine, not rare — `CACHE_TTL_MS` is shorter than
 * `GITHUB_POLL_INTERVAL_QUIET` can be) would leave the baseline null again,
 * and the very next sweep tick would re-arm a second time with no human
 * push anywhere in the cycle. If the triggered round comes back
 * `changes-requested` again, `processReviewingTasks` re-announces the cap
 * (still capped, same `autoReturnRounds`) and the task parks again exactly
 * as before — now with a real baseline, so it stays parked until an actual
 * push moves the SHA.
 *
 * Reads the PR's current head SHA from github-pr-poller.ts's own cache
 * (`getPRsStatus`) rather than fetching it fresh — this sweep runs every
 * reconcile tick, and a capped task can sit parked for a long time, so a
 * live GitHub call per tick per parked task would be pure waste against
 * data the poller already keeps warm independently.
 */
async function reannounceCappedTasksAfterHumanPush(app: FastifyInstance): Promise<void> {
  const resolvedTaskMaster = resolveTaskMasterConfig(app);
  if (!resolvedTaskMaster.enabled) return;

  const rows = app.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(
      and(
        eq(tasks.status, "reviewing"),
        isNotNull(tasks.autoReturnCapAnnouncedAt),
        isNotNull(tasks.prNumber),
      ),
    )
    .all();
  if (rows.length === 0) return;

  for (const { task, project } of rows) {
    await runTaskStep(app, task.id, "cappedHumanPush", async () => {
      const repoRef = await resolveRepoRef(app, project);
      if (!repoRef) return;
      const cached = getPRsStatus(repoRef.owner, repoRef.repo);
      if (!cached) return;
      const pr = cached.prs.find((p) => p.number === task.prNumber);
      if (!pr) return;

      // No baseline (the poller's cache was cold at the last ingest) is
      // treated as "unknown," not "unchanged": the two possible mistakes
      // aren't symmetric. Backfilling silently here risks recording a SHA
      // that's ALREADY the human's fix (the cache warmed up after the push,
      // not before it) — permanently losing the exact push this feature
      // exists to detect. Re-arming once on a null baseline costs one
      // advisory review that re-parks if there was nothing to find; that's
      // the safer direction to be wrong in.
      if (task.lastReviewedHeadSha !== null && pr.headSha === task.lastReviewedHeadSha) return;
      // Nor for a round that added no commit, while the head is still where it began.
      if (
        isParkedWithoutCommit(task) &&
        task.roundStartHeadSha &&
        isSameCommit(pr.headSha, task.roundStartHeadSha)
      ) {
        return;
      }
      // Exception: an inconclusive-review flag with no baseline has no push to
      // detect; re-arming would restart a review Mullion stopped.
      if (!task.lastReviewedHeadSha && task.needsHumanReason === "review-inconclusive") return;

      // Narrowed by the query's own `isNotNull(tasks.autoReturnCapAnnouncedAt)`
      // filter above — TypeScript can't see that across the two queries.
      const announcedAt = task.autoReturnCapAnnouncedAt;
      if (announcedAt === null) return;

      // CAS'd on the exact `autoReturnCapAnnouncedAt` value read above (not
      // just non-null) so a concurrent Reject/Approve/Give-up — which each
      // already clear or leave this task's row in a different shape — wins
      // outright rather than this write clobbering a decision that landed in
      // the gap between the read and this write. Also clears
      // `reviewSpawnClaimedAt` — a successful spawn (spawnReviewAgentNow)
      // never clears its own claim, only the `in_progress -> reviewing`
      // transition and a failed spawn do, so it's still set from the round
      // that produced this parked state; left as-is, processPendingReviewSpawns'
      // own claim CAS would refuse to spawn a fresh review for up to
      // REVIEW_SPAWN_CLAIM_STALE_MS (10 minutes) — or, once this row no
      // longer matches the `isNotNull(autoReturnCapAnnouncedAt)` filter above
      // after this write, forever.
      // Also stamps `lastReviewedHeadSha` here, not just at the next ingest:
      // without it, a null-baseline re-arm (the sha comparison above skips
      // entirely when there's no prior baseline) could loop autonomously —
      // if the fresh review that this re-arm triggers happens to ingest while
      // the poller's cache is cold (routine, not rare: CACHE_TTL_MS is 60s,
      // shorter than GITHUB_POLL_INTERVAL_QUIET can be), the ingest write's
      // own best-effort lookup misses too, `lastReviewedHeadSha` stays null,
      // the cap re-announces, and the NEXT sweep tick re-arms again — with no
      // human push anywhere in the cycle. Setting it here closes that gap:
      // the baseline is established the instant this fires, so only a
      // GENUINE subsequent head-SHA change can trigger another re-arm.
      const rearmed = app.db
        .update(tasks)
        .set({
          autoReturnCapAnnouncedAt: null,
          ...CLEARED_NEEDS_HUMAN,
          reviewSessionId: null,
          reviewSeedDelivered: null,
          reviewSpawnClaimedAt: null,
          ...CLEARED_REVIEW_RUN,
          lastReviewedHeadSha: pr.headSha,
          humanPushRearmed: true,
        })
        .where(
          and(
            eq(tasks.id, task.id),
            eq(tasks.status, "reviewing"),
            eq(tasks.autoReturnCapAnnouncedAt, announcedAt),
          ),
        )
        .run();
      // #2804 — the parked round's reviewer is an idle TUI that stays alive until
      // something ends it; unlinking it above would orphan it. Only after a won CAS:
      // a lost one means a concurrent decision still owns the link.
      if (rearmed.changes > 0 && task.reviewSessionId !== null) {
        void killSession(app, task.reviewSessionId).catch((err) => {
          app.log.warn(
            { err, taskId: task.id, reviewSessionId: task.reviewSessionId },
            "task reconcile: failed to kill the parked review session on re-arm",
          );
        });
      }
    });
  }
}

export { ingestReviewOutcome, processReviewingTasks, reannounceCappedTasksAfterHumanPush };
