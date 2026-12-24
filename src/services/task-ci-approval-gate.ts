import type { FastifyInstance } from "fastify";
import type { projects, tasks } from "../db/schema.js";
import type { GitHubRepoRef } from "./git-remote.js";
import {
  isPassingCheckConclusion,
  isRedCheckConclusion,
  latestCheckRunsByName,
  type GitHubCiStatus,
} from "./github.js";
import { resolveGitHubToken } from "./github-integration.js";
import { readPrCheckRuns, type PrCheckRuns } from "./pr-check-runs.js";
import { holdCancelledCi, releaseCancelledCiPark } from "./task-ci-return-hold.js";

/**
 * Is CI green enough for auto-approve (`attemptAutoApprove`'s last gate)?
 *
 * The aggregate `status` is computed from the head's WORKFLOW RUNS, but what
 * GitHub itself gates a merge on (and what the red-CI return reads) are CHECK
 * RUNS. They usually agree — but they can disagree in BOTH directions:
 *
 *   - GitHub loses a run (a CodeQL or dependency review run that ends
 *     `failure` with its jobs never created, and that it refuses to retry):
 *     the run stays `failure` forever, no check run is red, the PR's checks
 *     tab is green, the red-CI return correctly sees nothing to send back,
 *     and auto-approve returned silently on `status !== "success"`. Three
 *     approved, green tasks sat like that for hours.
 *   - `computeCiStatus` EXCLUDES a `cancelled` run from its aggregate, so a
 *     cancelled required check (CI/CD cancelled, the other workflows green)
 *     leaves the aggregate `success` while GitHub's own merge gate still
 *     refuses the head. Approving that head approves a merge GitHub rejects
 *     (#3591).
 *   - every workflow run was cancelled or skipped: `computeCiStatus` drops
 *     those and returns `null`, the same answer as "no runs". The
 *     `no-workflow-runs` arm used to return without reading check runs, so
 *     `holdCancelledCi` never ran and the task sat in `reviewing` (#3609).
 *
 * So BOTH the success path and the failure path read the head's check runs,
 * and the null-aggregate path reads them only to notice a cancelled check:
 *
 *   - `success` — the latest run of EVERY check name must satisfy the merge
 *     gate (`isPassingCheckConclusion`: success, skipped or neutral). A
 *     cancelled, still-running, missing or unreadable check list holds the
 *     approval, and says which one it was.
 *   - `failure` — the failure is only overridden when ALL of these hold:
 *       - every failed workflow run is one of `LOST_RUN_WORKFLOWS` (the known
 *         analysis workflows GitHub loses). A run that fails workflow
 *         validation (a broken `uses:` ref) also creates no job and no check
 *         run. Other failed workflows block approval. Before this gate, the
 *         reconciler can return eligible failures to the worker when it can
 *         seed the worker and read the head's checks;
 *       - the head has check runs, GitHub answered, and the latest run of each
 *         check name satisfies the merge gate (success, skipped or neutral).
 *
 * Every refusal is logged with its actual reason (throttled to once per task
 * per hour — this runs each sweep tick), so a task waiting here is no longer
 * silent.
 *
 * A `check-run-cancelled` refusal is also acted on (`ciAllowsAutoApprovalOrRecover`,
 * #3604): nothing else in the loop would ever re-run a cancelled check, so the
 * task would sit here forever. `holdCancelledCi` re-runs the run that owns it,
 * then parks the task for a human.
 */
export const LOST_RUN_WORKFLOWS: readonly string[] = ["CodeQL", "Dependency Review"];

const WAITING_LOG_INTERVAL_MS = 60 * 60_000;
const lastLoggedAt = new Map<number, number>();
const MAX_LOG_ENTRIES = 500;

/** Exported for tests only — the throttle is module-scope state. */
export function resetCiApprovalGateLogsForTests(): void {
  lastLoggedAt.clear();
}

function logOncePerHour(
  app: FastifyInstance,
  taskId: number,
  level: "info" | "warn",
  fields: Record<string, unknown>,
  msg: string,
): void {
  const now = Date.now();
  const last = lastLoggedAt.get(taskId);
  if (last !== undefined && now - last < WAITING_LOG_INTERVAL_MS) return;
  if (last === undefined && lastLoggedAt.size >= MAX_LOG_ENTRIES) {
    const oldest = lastLoggedAt.keys().next().value;
    if (oldest !== undefined) lastLoggedAt.delete(oldest);
  }
  lastLoggedAt.set(taskId, now);
  app.log[level]({ taskId, ...fields }, msg);
}

/** What the gate reads about the head's CI. */
type CiApprovalContext = {
  status: GitHubCiStatus;
  headSha: string;
  repoRef: GitHubRepoRef;
  runs: { name: string; conclusion: string | null }[];
  /** False when the Actions-runs lookup failed: `status` is then null, which
   * is not the same as "no workflow runs". */
  runsAnswered?: boolean;
  /** The check runs the red-CI return already read this tick, if it did. */
  checkRuns?: PrCheckRuns;
};

/** The gate's answer: approve, or hold — and why. `cancelledChecks` names the
 * latest check runs that were cancelled when that is the reason. */
type CiApprovalVerdict =
  | { ok: true }
  | {
      ok: false;
      reason: string;
      cancelledChecks?: { name: string; url?: string }[];
      /** Something on the head is still running: only time is needed (#4279). */
      pending?: true;
    };

export async function ciAllowsAutoApproval(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  current: CiApprovalContext,
): Promise<boolean> {
  return (await ciApprovalVerdict(app, task, current)).ok;
}

/**
 * `ciAllowsAutoApproval`, plus the recovery path for a cancelled check (#3604):
 * when the only thing holding the approval is a cancelled latest check run, re-run
 * the Actions run that owns it, and park the task for a human once that does not
 * clear it (`holdCancelledCi`); a park whose check has since passed is lifted
 * before the approval (`releaseCancelledCiPark`). The other refusals already have an owner (a red
 * check returns the worker; a running one needs time) or need nothing re-run.
 *
 * Answers "pending" for a refusal that only time clears (workflow runs or a
 * check run still running), which the sweep does not back off on (#4279).
 */
export async function ciAllowsAutoApprovalOrRecover(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  current: CiApprovalContext & { mergeableState?: string },
): Promise<"approve" | "pending" | "hold"> {
  const verdict = await ciApprovalVerdict(app, task, current);
  if (verdict.ok) {
    // A parked cancelled check a human has since re-run green: the park goes.
    releaseCancelledCiPark(app, task);
  } else if (verdict.cancelledChecks) {
    await holdCancelledCi(app, task, project, current, verdict.cancelledChecks);
  }
  if (verdict.ok) return "approve";
  return verdict.pending ? "pending" : "hold";
}

async function ciApprovalVerdict(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  current: CiApprovalContext,
): Promise<CiApprovalVerdict> {
  // The aggregate says every workflow run succeeded — but it EXCLUDES a
  // cancelled run, so a cancelled required check leaves it green while
  // GitHub's own merge gate still refuses the head (#3591). Read the check
  // runs before approving: the merge gate is what decides whether this head
  // can merge, and check runs are what it reads.
  if (current.status === "success") {
    const verdict = await evaluateLatestChecks(app, task, current);
    if (!verdict.ok) logWaiting(app, task, current, verdict.reason);
    return verdict;
  }

  let reason: string;
  let pending = current.status === "in_progress";
  if (current.status !== "failure") {
    reason =
      current.status === "in_progress"
        ? "workflow-runs-in-progress"
        : current.runsAnswered === false
          ? "workflow-runs-lookup-failed"
          : "no-workflow-runs";
    // #3609 — `status: null` with a lookup that answered is also what an
    // all-cancelled (or all-skipped) head looks like. Read the check runs,
    // and only a cancelled latest check leaves this arm: that is the refusal
    // `holdCancelledCi` acts on. A green, red, running, empty or unreadable
    // list stays `no-workflow-runs`. A null aggregate is never approved.
    if (reason === "no-workflow-runs" && current.status === null) {
      const verdict = await evaluateLatestChecks(app, task, current);
      if (!verdict.ok && verdict.cancelledChecks) {
        logWaiting(app, task, current, verdict.reason);
        return verdict;
      }
      pending = !verdict.ok && verdict.pending === true;
    }
  } else {
    const failedRuns = current.runs
      .filter((r) => r.conclusion !== null && isRedCheckConclusion(r.conclusion))
      .map((r) => r.name);
    const otherFailures = failedRuns.filter((n) => !LOST_RUN_WORKFLOWS.includes(n));
    if (failedRuns.length === 0) {
      // `computeCiStatus` counts a `neutral` run as a failure, but the red
      // predicate does not: with no run named there is nothing to say is lost.
      reason = "failure-without-a-red-workflow-run";
    } else if (otherFailures.length > 0) {
      reason = "failed-workflow-not-known-lost";
    } else {
      const verdict = await evaluateLatestChecks(app, task, current);
      if (!verdict.ok) {
        logWaiting(app, task, current, verdict.reason);
        return verdict;
      }
      logOncePerHour(
        app,
        task.id,
        "warn",
        { headSha: current.headSha, failedRuns },
        "task reconcile: auto-approve is ignoring workflow run(s) that failed without any failing check run (a run GitHub lost) — the latest run of every check name on the head is green",
      );
      return { ok: true };
    }
  }

  logWaiting(app, task, current, reason);
  return pending ? { ok: false, reason, pending } : { ok: false, reason };
}

/**
 * The head's latest check runs, and whether they satisfy GitHub's merge gate.
 *
 * The check runs the red-CI return already read this tick are reused when it
 * read them (`current.checkRuns`) — one lookup per tick, not two.
 *
 * "The latest run of each check name" is what GitHub's merge gate looks at:
 * a re-run that passes unblocks the merge even though the superseded attempt
 * (a cancelled one) is still listed on the head.
 */
async function evaluateLatestChecks(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  current: CiApprovalContext,
): Promise<CiApprovalVerdict> {
  const token = current.checkRuns ? null : await resolveGitHubToken(app, current.repoRef, "read");
  const checks =
    current.checkRuns ??
    (token
      ? await readPrCheckRuns(app, task, token, current.repoRef, current.headSha, "approval-gate")
      : null);
  const latestChecks = checks?.ok ? latestCheckRunsByName(checks.runs) : [];
  if (checks === null) {
    return { ok: false, reason: "no-token-to-read-check-runs" };
  }
  if (!checks.ok) {
    return { ok: false, reason: "check-runs-unreadable" };
  }
  if (latestChecks.length === 0) {
    return { ok: false, reason: "no-check-runs" };
  }
  if (latestChecks.some((c) => !isPassingCheckConclusion(c.conclusion))) {
    // At least one latest check does not satisfy GitHub's merge gate. Name the
    // reason as precisely as the conclusion allows:
    //   - a running check needs time;
    //   - a CANCELLED check is NOT red (`isRedCheckConclusion` excludes it:
    //     the red-CI return must not send the worker back for it), but it is
    //     not passing either — GitHub's merge gate refuses the head until the
    //     job is re-run. It gets its own reason because it needs a CI/CD
    //     re-run, not a fix, and an operator reading the log must be able to
    //     tell the two;
    //   - everything else that does not pass is red: `isRedCheckConclusion`
    //     covers every remaining conclusion (and any GitHub adds later), so
    //     this is also the safety net for a conclusion the merge gate
    //     rejects but the red path does not.
    if (latestChecks.some((c) => c.conclusion === null)) {
      return { ok: false, reason: "check-run-still-running", pending: true };
    }
    const cancelledChecks = latestChecks.filter((c) => c.conclusion === "cancelled");
    if (cancelledChecks.length > 0) {
      return { ok: false, reason: "check-run-cancelled", cancelledChecks };
    }
    return { ok: false, reason: "check-run-red" };
  }
  return { ok: true };
}

/** Says why the gate is holding, with the actual reason. */
function logWaiting(
  app: FastifyInstance,
  task: typeof tasks.$inferSelect,
  current: CiApprovalContext,
  reason: string,
): void {
  logOncePerHour(
    app,
    task.id,
    "info",
    { headSha: current.headSha, ciStatus: current.status, reason },
    `task reconcile: auto-approve is waiting on CI (${reason})`,
  );
}
