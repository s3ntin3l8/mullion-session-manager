// The one start sweep: walks the `ready` tasks in queue order
// (shared/task-queue-order.ts) and starts each one that can start now, within
// settings.taskMaster.maxConcurrent. Which of them are in the queue at all is
// task-start-check.ts's isInStartQueue.
//
// Two triggers call `dispatchQueuedTasks`:
//   - task-watcher.ts's poll tick (MULLION_TASK_POLL_INTERVAL, default 60s),
//     the backstop;
//   - task-state.ts's transition listener and a claim (task-claim-request.ts),
//     registered below: a task became startable or a worker slot freed.
//
// Registered here, not imported by task-state.ts, which this module's own
// imports depend on: that would be a cycle.
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { projects, tasks } from "../db/schema.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { countSlots } from "./task-slot-usage.js";
import { settleFeatureSlots } from "./task-child-slots.js";
import { readQueuePlaces, sortByPlace } from "./task-claim-order.js";
import { dispatchClaimedTask } from "./task-claim-dispatch.js";
import { dispatchQueuedRetry } from "./task-claim-retry.js";
import { clearClaimPacing, startClaimPacing } from "./task-claim-pacing-sweep.js";
import { onStartRequest } from "./task-claim-request.js";
import { commandSupportsSeed, resolveAgentCommand } from "./task-agent-resolve.js";
import { isInStartQueue } from "./task-start-check.js";
import { createOverlapGate, isParkResume, recordOverlapHold } from "./task-file-overlap.js";
import { proposalBlocksRun } from "./task-proposal.js";
import { failQueuedTask, sendBackEditedProposal } from "./task-queue-fail.js";
import { registerTaskTransitionListener } from "./task-state.js";
import { refreshReviewCapHolds } from "./task-review-cap.js";
import { isTaskBusy, resetTaskWorkForTests, runTaskWork } from "./task-slow-work.js";

// Same backoff shape as task-reconciler.ts's retryStrandedDraftPRs /
// draftPrRetryBackoff — process-local, not a DB column (a restart resetting
// a broken task's backoff to "try immediately" is never worse than today's
// behavior, and this is a strictly best-effort scheduling aid, not
// correctness state). A task that keeps failing dispatch (a persistently
// dirty leftover worktree, a host that's down) must not be retried in a
// tight loop every time some OTHER task's transition fires the
// opportunistic hook — see dispatchQueuedTasks's own doc comment for the
// concrete loop this prevents.
const DISPATCH_RETRY_TTL_MS = 5 * 60 * 1000;
const DISPATCH_RETRY_MAX_TTL_MS = 60 * 60 * 1000;
// Issue #1997 — a task whose dispatch has been failing (or held for a host
// that is not eligible) for this long is failed with the last reason, instead
// of retrying forever. Longer than the backoff cap on purpose: a Mac asleep
// through a long meeting, or an agent restart, should not cost the task its
// place, but a host that never comes back must surface the same day. Measured
// from `tasks.dispatchFailingSince` (a column), so a redeploy does not
// restart the clock.
const DISPATCH_GIVE_UP_AFTER_MS = 6 * 60 * 60 * 1000;
// Hermes review, PR #770 — bounded, not just process-lifetime-scoped: a
// task that fails dispatch once and is then deleted (or never gets picked
// again) would otherwise leave its entry in this Map forever. Map
// preserves insertion order, so evicting the OLDEST entry once the cap is
// hit is a cheap, correct-enough LRU-ish bound — the evicted task simply
// loses its backoff and gets tried again on the next sweep, which is a
// safe direction (retrying sooner, never a correctness issue) for an
// already-rare, already-pathological case.
const DISPATCH_BACKOFF_MAX_ENTRIES = 500;
// GitHub blocker reads one sweep may make.
const MAX_DEPENDENCY_CHECKS_PER_SWEEP = 20;
const dispatchBackoffState = new Map<number, { nextAttemptAt: number; attempts: number }>();

function dispatchBackoffMs(attempts: number): number {
  return Math.min(DISPATCH_RETRY_TTL_MS * 2 ** (attempts - 1), DISPATCH_RETRY_MAX_TTL_MS);
}

function isBackedOff(taskId: number, now: number): boolean {
  const state = dispatchBackoffState.get(taskId);
  return state !== undefined && state.nextAttemptAt > now;
}

function recordDispatchFailure(taskId: number, now: number): void {
  const prior = dispatchBackoffState.get(taskId);
  const attempts = (prior?.attempts ?? 0) + 1;
  if (
    !dispatchBackoffState.has(taskId) &&
    dispatchBackoffState.size >= DISPATCH_BACKOFF_MAX_ENTRIES
  ) {
    const oldestKey = dispatchBackoffState.keys().next().value;
    if (oldestKey !== undefined) dispatchBackoffState.delete(oldestKey);
  }
  dispatchBackoffState.set(taskId, { nextAttemptAt: now + dispatchBackoffMs(attempts), attempts });
}

export function clearDispatchBackoff(taskId: number): void {
  dispatchBackoffState.delete(taskId);
}

/** Test-only reset — module-level state would otherwise leak between test
 * cases/files that re-import this module. */
export function resetDispatchBackoffForTests(): void {
  dispatchBackoffState.clear();
}

/** Issue #4239 — starts the next tasks once the review limit no longer holds
 * them. Cheap when nothing is held. */
export async function dispatchReviewCapHeld(app: FastifyInstance): Promise<void> {
  if (refreshReviewCapHolds(app)) await dispatchQueuedTasks(app);
}

// Coalescing reentrancy guard: `dispatchQueuedTasks` can be triggered many
// times in quick succession (several transitions committing close
// together, or the opportunistic hook racing the watcher tick). A bare
// "skip if already running" guard would silently DROP a trigger that
// arrives mid-sweep — if that trigger represented a newly-freed slot the
// in-flight sweep's own snapshot predates, nothing would retry it until
// the next watcher tick (up to 60s later). Instead, a trigger that arrives
// while a sweep is running sets `pending`, and the running sweep loops
// once more before returning — bounded to exactly one extra pass, never
// unbounded, and never silently dropped.
let sweepInFlight = false;
let sweepPending = false;

// Issue #4332 — the sweep waits for a dispatch only until it has reserved its
// slot; the worktree create and spawn that follow run on alongside the sweep.
type PendingDispatches = {
  /** One worktree create per host: creates on one host share a clone. */
  hostIds: Set<string>;
  /** A sweep passed over a task because its host was busy. */
  hostSkipped: boolean;
  /** The last poll's, for its dependency checks and the pass that follows it. */
  githubContext: GithubContext;
  refreshed: Set<number>;
  /** Called once the running sweep has been through the queue. */
  swept: (() => void)[];
};
type GithubContext = Map<number, { owner: string; repo: string; token: string }>;
const pendingByApp = new WeakMap<FastifyInstance, PendingDispatches>();

function pendingDispatches(app: FastifyInstance): PendingDispatches {
  let pending = pendingByApp.get(app);
  if (!pending) {
    pending = {
      hostIds: new Set(),
      hostSkipped: false,
      githubContext: new Map(),
      refreshed: new Set(),
      swept: [],
    };
    pendingByApp.set(app, pending);
  }
  return pending;
}

/** Test-only reset — like resetDispatchBackoffForTests above, this is
 * module-level state, so it would otherwise leak between test cases/files.
 * Specifically: a still-running background sweep from a PRIOR test's app
 * (kicked off by the opportunistic hook, fire-and-forget) can still be
 * holding `sweepInFlight` true when the next test's own explicit
 * dispatchQueuedTasks call runs — that call would then silently no-op
 * (`sweepPending = true; return`) against a sweep that, from the new
 * test's perspective, was never requested and touches a different app
 * entirely. Call from `afterEach`/`beforeEach`, not mid-test — resetting
 * while a sweep genuinely started BY THIS test is still running would let
 * a second call run truly concurrently against the same app. */
export function resetDispatchStateForTests(): void {
  sweepInFlight = false;
  sweepPending = false;
  resetTaskWorkForTests();
}

export interface SweepOptions {
  githubContext?: GithubContext;
  /** Filled with the tasks whose blockers this pass read. */
  refreshed?: Set<number>;
  onSwept?: () => void;
}

/**
 * Starts as many queued tasks as there is room for, in queue order. A task
 * inside its own backoff window is skipped and blocks no later one; without
 * that, a start that fails deterministically would release back to `ready`,
 * trigger this sweep and fail again, forever.
 *
 * One slow host does not hold up the others (#4332): a sweep moves on as soon
 * as a start has its slot. The returned promise still settles only once the
 * starts that took a slot have finished, but the guard is released before that
 * wait, so a later trigger sweeps at once. `onSwept` fires at that point.
 */
export async function dispatchQueuedTasks(
  app: FastifyInstance,
  options: SweepOptions = {},
): Promise<void> {
  const pending = pendingDispatches(app);
  if (options.githubContext) pending.githubContext = options.githubContext;
  if (options.refreshed) pending.refreshed = options.refreshed;
  if (options.onSwept) pending.swept.push(options.onSwept);
  if (sweepInFlight) {
    sweepPending = true;
    return;
  }
  sweepInFlight = true;
  const started: Promise<void>[] = [];
  try {
    do {
      sweepPending = false;
      await runOneSweep(app, started);
    } while (sweepPending);
  } finally {
    sweepInFlight = false;
    for (const done of pending.swept.splice(0)) done();
  }
  await Promise.all(started);
}

async function runOneSweep(app: FastifyInstance, started: Promise<void>[]): Promise<void> {
  await settleFeatureSlots(app);
  const pending = pendingDispatches(app);
  const maxConcurrent = resolveTaskMasterConfig(app).maxConcurrent;
  const now = Date.now();
  const ready = app.db
    .select()
    .from(tasks)
    .where(and(eq(tasks.status, "ready"), isNull(tasks.archivedAt)))
    .all();
  const fileOverlap = createOverlapGate(app);
  // #4158 — every ready card's hold reason stays current, queued or not, and
  // while the sweep is at capacity.
  const holdOverlaps = async (rows: typeof ready) => {
    for (const row of rows) {
      if (!isTaskBusy(row.id)) recordOverlapHold(app, row, await fileOverlap.check(row));
    }
  };
  await holdOverlaps(ready);

  const projectById = new Map(
    app.db
      .select()
      .from(projects)
      .all()
      .map((p) => [p.id, p]),
  );
  const queue = ready.filter((row) => {
    const project = projectById.get(row.projectId);
    return project !== undefined && isInStartQueue(app, row, project);
  });
  if (queue.length === 0) {
    clearClaimPacing(app);
    return;
  }
  const ordered = sortByPlace(queue, readQueuePlaces(app));
  // #4159 — host load, provider quota and rate-limit parks can lower (never
  // raise) how many NEW tasks start automatically.
  const pacing = startClaimPacing(app, Math.max(maxConcurrent - countSlots(app.db).total, 1));
  let dependencyChecks = 0;

  for (const [index, row] of ordered.entries()) {
    const { id: taskId, resumeQueued } = row;
    if (isTaskBusy(taskId) || isBackedOff(taskId, now)) continue;

    // A task whose proposal was edited after approval goes back to the backlog
    // for a fresh Approve instead of starting on text no human saw.
    if (proposalBlocksRun(row)) {
      sendBackEditedProposal(app, row);
      continue;
    }

    // Re-checked every iteration — a prior one may have filled the last slot.
    if (countSlots(app.db).total >= maxConcurrent) {
      await holdOverlaps(ordered.slice(index));
      break;
    }

    // Only a new task nobody asked for is paced, and refused an agent that
    // cannot take the prompt: it would sit there with no instructions.
    const automatic = row.queuedAt === null && !resumeQueued && !isParkResume(row);
    if (automatic) {
      const command = resolveAgentCommand(app, {
        taskAgent: row.agent,
        issueBody: row.body,
        projectDefaultAgent: projectById.get(row.projectId)!.defaultAgent,
      });
      if (!commandSupportsSeed(command)) {
        app.log.warn(
          { taskId },
          `[task-dispatch] the resolved agent (${command}) can't receive an initial prompt, not starting it by itself`,
        );
        continue;
      }
    }
    const paced = automatic ? pacing.check(taskId) : null;
    if (paced?.held) continue;

    // Issue #4329 — runTaskWork marks the task busy until its start settles,
    // so every sweep skips it, and bounds the wait for one that is slow before
    // it reserves. Issue #4332 — a reserved one is not waited for at all.
    let reservedHost: string | null = null;
    let signalReserved!: () => void;
    const reserved = new Promise<void>((resolve) => (signalReserved = resolve));
    // A queued retry resumes its preserved branch (task-retry.ts) instead of
    // cutting a fresh worktree. Its failures are terminal — the row is already
    // `failed` with the reason — so there is nothing to back off.
    const dispatch = resumeQueued ? dispatchQueuedRetry : dispatchClaimedTask;
    let settled: Promise<void> = Promise.resolve();
    let stop = false;
    const waited = runTaskWork(app, taskId, () => {
      settled = dispatch(app, taskId, {
        fileOverlap,
        blockers: {
          known: pending.githubContext.get(row.projectId),
          mayRead: () => {
            if (++dependencyChecks > MAX_DEPENDENCY_CHECKS_PER_SWEEP) return false;
            pending.refreshed.add(taskId);
            return true;
          },
        },
        isHostBusy: (hostId) => pending.hostIds.has(hostId),
        onReserved: (hostId) => {
          reservedHost = hostId;
          pending.hostIds.add(hostId);
          signalReserved();
        },
      })
        .then((outcome) => {
          stop = handleOutcome(app, taskId, resumeQueued, outcome) === "stop";
        })
        .finally(() => {
          if (reservedHost !== null) pending.hostIds.delete(reservedHost);
        });
      return settled;
    });
    await Promise.race([waited, reserved]);
    if (stop) break;
    const done = settled.then(
      async () => {
        if (reservedHost === null || !pending.hostSkipped) return;
        pending.hostSkipped = false;
        await dispatchQueuedTasks(app);
      },
      (err: unknown) => {
        app.log.error({ err, taskId }, "[task-dispatch] dispatch failed");
      },
    );
    // Only a start that has its slot is part of this call's result; one still
    // slow before that is left running (#4329).
    if (reservedHost !== null) {
      paced?.claimed();
      started.push(done);
    }
    // Left behind by the race; a failure is logged through `settled` above.
    void waited.catch(() => {});
  }
  pacing.finish();
  if (dependencyChecks > MAX_DEPENDENCY_CHECKS_PER_SWEEP) {
    app.log.warn(
      { checked: MAX_DEPENDENCY_CHECKS_PER_SWEEP },
      "[task-dispatch] more ready tasks needed a dependency check than this sweep's cap allows — remainder deferred to a later sweep",
    );
  }
}

/** Books one dispatch's outcome. "stop" means no later task can start either. */
function handleOutcome(
  app: FastifyInstance,
  taskId: number,
  resumeQueued: boolean | null,
  outcome: Awaited<ReturnType<typeof dispatchClaimedTask | typeof dispatchQueuedRetry>>,
): "stop" | undefined {
  // Read now, not at sweep start: a dispatch can take minutes.
  const now = Date.now();
  if (outcome.ok) {
    clearDispatchBackoff(taskId);
    return;
  }
  if (outcome.reason === "cap") {
    // Lost a race with another dispatch attempt for the last slot —
    // not this task's fault, and no room left either way.
    return "stop";
  }
  if (outcome.reason === "host-busy") {
    // Issue #4332 — swept again when the create on that host finishes.
    pendingDispatches(app).hostSkipped = true;
    return;
  }
  if (
    outcome.reason === "host-cap" ||
    outcome.reason === "project-cap" ||
    outcome.reason === "host-updating"
  ) {
    // Issue #4215 — a full project is skipped the same way as a full host.
    // Issue #4016 — the task's host is at its per-host worker limit. Unlike
    // the global cap this does NOT end the sweep: a plain return, so one full
    // host never blocks a later task that fits another host. It is a
    // capacity wait — no backoff and no give-up clock (the hold cleared
    // `dispatchFailingSince`), and it applies to a queued retry too.
    return;
  }
  if (outcome.reason === "review-cap") {
    // Issue #4239 — enough tasks are in review or in their first worker
    // round. A plain return, never "stop": a queued retry further down
    // finishes existing work and must still start. A capacity wait: no backoff,
    // no give-up clock.
    return;
  }
  if (outcome.reason === "codex-trust-held") {
    // Issue #3341 — waiting for local Codex `/hooks` trust. A plain return,
    // never "stop": it holds no slot and must not delay a later task.
    // No backoff and no give-up clock: it records no transition, and
    // applies to both fresh claims and queued retries.
    return;
  }
  if (outcome.reason === "quota-held") {
    // Issue #4020 — waiting for the agent's Runway quota to reset.
    // A plain return, never "stop": it holds no slot and must not delay a
    // later task on another agent. No backoff and no 6h give-up clock: a
    // weekly quota can stay exhausted for days and lifts itself on reset.
    return;
  }
  if (outcome.reason === "retry-waiting") {
    // Issue #3194 — a retry waiting for a HOST: the preserved branch lives
    // on its original host, so failing the task after 6h would free
    // nothing there — it would only throw the work away.
    //
    // The exemption is scoped to THAT wait, and giveUpIfOverdue is where it
    // is enforced: it skips a task whose branch is CONFIRMED stranded on
    // the host it waits for (`retryStrandedOnHost`), and applies the 6h
    // bound to every other retry wait — a checkout being prepared on the
    // replacement host, say, where nothing is stranded on the original
    // host — exactly like every other placement wait.
    //
    // A give-up ends the row's queued spell, so the backoff goes with it:
    // a leftover entry would delay the operator's next manual Retry of this
    // task by up to an hour.
    if (giveUpIfOverdue(app, taskId, now)) {
      clearDispatchBackoff(taskId);
    }
    return;
  }
  if (outcome.reason === "checkout-failed") {
    // Issue #3194 — a RE-PLACED retry whose checkout could not be prepared
    // (the clone on the replacement host failed). This is the ONE
    // queued-retry failure that does not fail the row: it stays `ready`
    // and the next sweep tries the clone again — so the 6-hour give-up is
    // the only thing that ends it, and it has to be evaluated HERE (the
    // generic queued-retry branch below never reaches it).
    //
    // The clock it reads survives the attempts: task-claim.ts's own failure
    // write KEEPS the original `dispatchFailingSince` (exactly like the
    // fresh-claim path), so the bound accumulates over the repeated clone
    // attempts instead of restarting on every sweep.
    //
    // Nothing is stranded on the original host here — the branch is on
    // origin, which is the only reason the retry may leave it — so this
    // wait keeps the give-up, like every other placement wait.
    if (giveUpIfOverdue(app, taskId, now)) {
      clearDispatchBackoff(taskId);
      return;
    }
    // The clone attempts are spaced out like every other failed dispatch:
    // a host that cannot clone would otherwise be asked to clone again on
    // every sweep for the whole six hours.
    recordDispatchFailure(taskId, now);
    app.log.info(
      { taskId, reason: outcome.reason, detail: outcome.detail },
      "[task-dispatch] queued retry could not prepare its checkout — the retry stays queued",
    );
    return;
  }
  if (outcome.reason === "feature-held") {
    // #4619 — waits for the feature build to end. It holds no slot.
    return;
  }
  if (outcome.reason === "file-overlap-held") {
    // Issue #4354 — a started task holds a file this one names. A plain return,
    // never "stop": it holds no slot and must not delay a later task. No
    // backoff and no give-up clock: the holder can take days.
    return;
  }
  if (resumeQueued && outcome.reason !== "not-queued" && outcome.reason !== "not-found") {
    // Every remaining queued-retry failure fails the row where it happens
    // (dispatchQueuedRetry's own release() / failQueuedTask), so there is
    // nothing pending — and a backoff left over from an earlier attempt
    // must not delay the operator's NEXT manual Retry of this task.
    clearDispatchBackoff(taskId);
    app.log.info(
      { taskId, reason: outcome.reason, detail: outcome.detail },
      "[task-dispatch] queued retry did not start, task failed (no retry pending)",
    );
    return;
  }
  if (outcome.reason === "placement-refused") {
    // The claim was refused outright and the task is already `failed`, with
    // the reason on it (task-claim.ts's refuseClaim): nothing is pending, so
    // there is nothing to back off.
    app.log.info(
      { taskId, detail: outcome.detail },
      "[task-dispatch] claim refused, task failed (no retry pending)",
    );
    return;
  }
  if (outcome.reason === "not-queued") {
    // Something else already moved this row (another dispatch attempt
    // won it, or it was deleted/edited concurrently) — not a failure of
    // this task's own dispatch, no backoff, just move on.
    return;
  }
  if (outcome.reason === "blocked-held") {
    // Issue #2364 — waiting on an open GitHub blocker. A plain return,
    // never "stop": it holds no slot and must not delay a later unblocked
    // task. No backoff and no give-up clock: it records no transition,
    // and a blocker can stay open for days.
    return;
  }
  if (outcome.reason === "placement-held") {
    // Issue #2006 — waiting for a required host. A plain return, never "stop":
    // a held task at the top of the board must not block the rest of the
    // queue. No backoff either: the check is a cheap in-memory placement
    // read (no I/O) and records no transition, so it cannot feed the
    // opportunistic-sweep loop the backoff exists to prevent — and a
    // backed-off hold would start up to an hour after the host came back.
    giveUpIfOverdue(app, taskId, now);
    return;
  }
  app.log.warn(
    { taskId, reason: outcome.reason, detail: outcome.detail },
    "[task-dispatch] dispatch failed, backing off this task",
  );
  if (giveUpIfOverdue(app, taskId, now)) {
    clearDispatchBackoff(taskId);
    return;
  }
  recordDispatchFailure(taskId, now);
}

/** Issue #1997 — fails a queued task that has been failing/held longer than
 * DISPATCH_GIVE_UP_AFTER_MS, with the last recorded reason. Returns whether
 * it did. */
function giveUpIfOverdue(app: FastifyInstance, taskId: number, now: number): boolean {
  const [row] = app.db
    .select({
      status: tasks.status,
      since: tasks.dispatchFailingSince,
      failureReason: tasks.failureReason,
      held: tasks.dispatchHeld,
      retryStrandedOnHost: tasks.retryStrandedOnHost,
      resumeQueued: tasks.resumeQueued,
    })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .all();
  if (!row || row.status !== "ready" || row.since === null) return false;
  // Issue #3194 — a retry waiting for its original host is NEVER given up on:
  // the preserved branch is on that host and not on origin, so failing the
  // task would free nothing. Every other placement wait keeps the 6h bound.
  //
  // The exemption reads `retryStrandedOnHost` — the branch is CONFIRMED to
  // be only on the host the retry waits for (GitHub's 404 for the branch's
  // ref). It is NOT `retryHostId` (which host the retry waits for): that one
  // is set for every original-host wait, including waits whose origin state
  // could not be confirmed, and those keep the 6-hour bound — their branch
  // may well be on origin, so failing them frees something. The two answers
  // live in two columns for exactly that reason.
  //
  // Issue #3232 — the confirmation SURVIVES a degraded origin lookup: a
  // sweep whose lookup could not be made (a 502, a rate limit, a missing
  // token) leaves the column alone, so the exemption lasts as long as the
  // wait does. Without that, the give-up would fire on the LOOKUP's failure
  // rather than on the wait's own clock — against the original
  // `dispatchFailingSince` — and the task would be failed the moment GitHub
  // had a bad minute, throwing away a branch that is provably on the host
  // the retry waits for.
  if (row.retryStrandedOnHost) return false;
  if (now - row.since.getTime() < DISPATCH_GIVE_UP_AFTER_MS) return false;
  const hours = DISPATCH_GIVE_UP_AFTER_MS / (60 * 60 * 1000);
  // A held task never failed an attempt, so its own reason ("it will start
  // once one is") would read as a contradiction after the give-up.
  //
  // Issue #3194 — a HELD RETRY is a different case again: its `branchName` is
  // the PRESERVED branch (the worker's commits), not a name a fresh claim cut
  // and never used. Clearing it would make a later Retry reset the task to
  // "ready" and cut a brand-new branch instead of resuming the preserved one
  // — so a retry keeps its branch and worktree path, and its reason names the
  // wait it was in (a checkout being prepared on the replacement host, say).
  const detail = row.resumeQueued
    ? `gave up after ${hours}h waiting for the retry to start — last: ${row.failureReason ?? "unknown"}`
    : row.held
      ? `gave up after ${hours}h waiting for a host to become eligible to run this task`
      : `gave up after ${hours}h of failed dispatch attempts — last: ${row.failureReason ?? "unknown"}`;
  app.log.warn({ taskId, detail }, "[task-dispatch] giving up on a task that cannot be dispatched");
  return failQueuedTask(app, taskId, {
    detail,
    via: "dispatch-give-up",
    hostId: null,
    // A task that only ever waited for its host cut nothing: the branch and
    // path stamped at claim time name nothing it owns, and clearing them lets
    // Retry reset the task to ready rather than try to resume a branch that
    // was never created. After a failed ATTEMPT they are left alone — a
    // partial or unclean worktree may exist on the host, and Retry (or the
    // user) can still find it through them. A retry keeps them either way:
    // its branch is the preserved one (issue #3194).
    extra: row.held && !row.resumeQueued ? { worktreePath: null, branchName: null } : {},
  });
}

// Hermes review, PR #770 — `app.addHook("onClose", ...)` registers a NEW,
// PERMANENT hook every call; Fastify never removes a hook once fired, so
// registering one per scheduled sweep (an earlier version of this file)
// grew the hook list unboundedly over a long-lived process's whole
// lifetime. Instead: exactly ONE `onClose` hook per app, which drains a
// per-app Set of pending handles. Each handle removes itself from the set
// once its own immediate actually fires, so the set only ever holds
// handles that are genuinely still pending.
//
// That single hook must be registered eagerly, in `registerDispatchCleanup`
// below — NOT lazily, on first use, from `scheduleDispatchSweep` itself (an
// earlier version of this file did exactly that, and it was broken: Fastify
// refuses `app.addHook(...)` once the instance has "started"
// (`FST_ERR_INSTANCE_ALREADY_LISTENING`), which happens on the very first
// `app.inject()`/request — i.e. before any real task transition could ever
// fire this listener. `recordTaskTransition` calls every listener inside a
// try/catch (task-state.ts), so that throw was silently swallowed on every
// single call — the opportunistic sweep never actually ran, in production
// or in any test past its first request. Caught by this module's own test
// suite (test/services/task-dispatch.test.ts), not by review.
const pendingImmediatesByApp = new WeakMap<FastifyInstance, Set<NodeJS.Immediate>>();

/** Call once per app, before it starts (i.e. from buildApp, alongside every
 * other `onClose` registration there) — see the block comment above for why
 * this can't be done lazily from inside the transition listener. */
export function registerDispatchCleanup(app: FastifyInstance): void {
  const pending = new Set<NodeJS.Immediate>();
  pendingImmediatesByApp.set(app, pending);
  // Cancels every still-pending scheduled sweep for THIS app — without
  // this, a scheduled sweep outlives the app that scheduled it (relevant
  // any time more than one FastifyInstance exists against the same
  // database, e.g. this repo's own test suite building many short-lived
  // apps against one shared DB file per test file): a stale immediate
  // could fire after its app closed and act on a DIFFERENT, later app's
  // rows using a defunct connection. In production there is exactly one
  // long-lived app for the process's whole lifetime, so this fires at most
  // once, at real shutdown — inert until then, not test-only scaffolding.
  app.addHook("onClose", () => {
    for (const handle of pending) clearImmediate(handle);
    pending.clear();
  });
}

function scheduleDispatchSweep(app: FastifyInstance): void {
  // Falls back to an untracked (leak-on-close-race) schedule if this app
  // was never passed to registerDispatchCleanup — should be unreachable in
  // practice (every real app goes through buildApp), but a missing entry
  // here must never crash a task transition the way the old lazy-addHook
  // bug did.
  const pending = pendingImmediatesByApp.get(app);
  const handle = setImmediate(() => {
    pending?.delete(handle);
    void dispatchQueuedTasks(app).catch((err: unknown) => {
      app.log.error({ err }, "[task-dispatch] opportunistic dispatch sweep failed");
    });
  });
  pending?.add(handle);
}

registerTaskTransitionListener((app, { from, to }) => {
  // Leaving `reviewing` can lift the review limit (task-review-cap.ts).
  if (to !== "ready" && from !== "in_progress" && from !== "reviewing") return;
  // Deferred via setImmediate, not called inline — recordTaskTransition
  // runs synchronously inside a claim's or a start's own
  // transactions (better-sqlite3), and dispatchQueuedTasks's own DB reads
  // are ALSO synchronous up to its first real I/O call. Calling it inline
  // here would let dispatch's reservation transaction run nested inside
  // the SAME call stack as the transition that triggered it — meaning a
  // manual claim's HTTP response could nondeterministically already
  // reflect a dispatch that raced ahead of it, depending on how fast the
  // local git/worktree calls happen to complete. Deferring to the next
  // tick makes the split deterministic: the triggering call (a claim,
  // a route handler's response, a reconciler pass) always finishes and
  // returns its own consistent snapshot BEFORE any dispatch attempt for
  // the slot it just affected can start.
  scheduleDispatchSweep(app);
});

onStartRequest(scheduleDispatchSweep);
