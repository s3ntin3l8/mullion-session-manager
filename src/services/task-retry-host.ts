// Issue #3194 — WHERE a queued retry runs.
//
// A retry resumes the task's preserved branch, and that branch normally lives
// on the host its worker ran on. When that host is offline the retry cannot
// start at all: the preserved branch usually exists ONLY there (a budget
// failure or a rate-limit park happens before the worker's commits are
// pushed), so there is nothing to check out elsewhere.
//
// This module decides the retry's host, in this order:
//
//   1. the ORIGINAL worker host, if it is online, un-parked and still
//      satisfies the task's placement requirement (`Platform:` / `Host:` /
//      `Capability:`);
//   2. otherwise ANOTHER eligible host that satisfies the requirement — but
//      ONLY when the task's branch is on origin, CONFIRMED through the
//      project's GitHub helpers (never assumed: an unconfirmed branch stays
//      where it is);
//   3. otherwise the task WAITS for its original host, with the reason on the
//      card. A wait whose branch is CONFIRMED to be only on that host (a 404
//      from origin) is deliberately NOT failed after 6h (the give-up in
//      task-dispatch.ts): the branch is on that host, so failing the task
//      would free nothing and would throw away the work. A wait whose branch
//      is safely on origin — or whose origin state could not be confirmed —
//      is an ordinary placement wait and keeps the 6-hour give-up.
//
// The CONFIRMATION outlives a degraded lookup (issue #3232): a later sweep
// whose origin lookup fails (a 502, a rate limit, a missing token, a
// repository that cannot be resolved) says NOTHING about the branch, so it
// does not withdraw a confirmation an earlier sweep made — the give-up would
// otherwise fire on the LOOKUP's failure instead of on the wait's own clock,
// and the task would be failed the moment GitHub has a bad minute. Only a
// positive "the branch IS on origin" withdraws it (the branch is then not
// stranded anywhere), and the wait's reason always says which of the two it
// is describing.
//
// The placement decision itself is NOT re-implemented here: the same
// `resolveTargetHost`/`resolvePlacement` calls a fresh claim makes decide
// eligibility (online, un-parked, capacity reported, the project mapped or
// cloneable, the agent CLIs and capabilities the task needs), so a retry can
// never land somewhere a fresh claim would have refused.

import type { FastifyInstance } from "fastify";
import type { projects, tasks } from "../db/schema.js";
import { GitHubApiError } from "./github-fetch.js";
import { githubRequest } from "./github-request.js";
import { resolveGitHubToken } from "./github-integration.js";
import { resolveRepoRef } from "./host-git.js";
import { listHosts } from "./host-registry.js";
import { LOCAL_HOST_ID } from "../shared/constants.js";
import {
  resolvePlacement,
  resolveTargetHost,
  type LaunchNeeds,
  type PlacementDecision,
  type PlacementTarget,
} from "./placement.js";

/** What the retry's host decision came to. */
export type RetryHostDecision =
  /**
   * The original host can take the retry: resume the preserved branch there,
   * exactly as before this issue.
   */
  | { kind: "resume"; hostId: string }
  /**
   * Another eligible host takes the retry: it checks the branch out FROM
   * ORIGIN (the branch is confirmed to be there), so the task's `worktreePath`
   * moves to that host.
   */
  | { kind: "replace"; hostId: string; placement: PlacementDecision }
  /**
   * The retry waits for its original host. `detail` is the reason shown on the
   * card; `hostId` is the host it waits for — it is ALWAYS the original
   * worker's host, and it is what the "Start fresh" action is offered
   * against: the operator's way out of a wait that never ends.
   *
   * `strandedOnHost` says whether the preserved branch is CONFIRMED to be
   * only on that host (it is not on origin): that is the one wait where
   * failing the task frees nothing — the work is on the host, and it is there
   * for good — so it is exempt from the 6-hour give-up. A wait whose branch
   * is safely on origin, or whose origin state could not be confirmed, is an
   * ordinary wait: the give-up applies to it like to every other placement
   * wait — but "Start fresh" is STILL offered, because the retry is waiting
   * for a host either way (the two answers live in two columns:
   * `tasks.retryHostId` and `tasks.retryStrandedOnHost`).
   *
   * Issue #3232 — the CONFIRMATION survives a degraded lookup: once this wait
   * has confirmed the branch is only on that host, a later sweep whose origin
   * lookup could not be made (a 502, a rate limit, a missing token) does not
   * withdraw it, so the exemption lasts as long as the wait does. Only a
   * positive "the branch IS on origin" withdraws it.
   */
  | { kind: "wait"; hostId: string; detail: string; strandedOnHost: boolean };

/** The project's placement inputs, in the shape the placement code wants. */
function placementProjectOf(project: typeof projects.$inferSelect) {
  return {
    hostId: project.hostId,
    placement: project.placement,
    cwd: project.cwd,
    hostCwds: project.hostCwds,
    placementConstraints: project.placementConstraints,
  };
}

/**
 * Where the task's branch is, as far as origin can tell us.
 *
 *   - "present" — the ref exists on origin: the branch's work is safe there,
 *     and a retry may be re-placed onto another host.
 *   - "absent" — GitHub's 404: the branch is CONFIRMED not to be on origin,
 *     so it exists only on its original host.
 *   - "unknown" — the lookup could not be made (no repository, no token, a
 *     rate limit, a network error). Not a confirmation either way.
 *
 * The distinction between "absent" and "unknown" is what keeps the wait
 * reason honest: only "absent" proves the branch is stranded on its host.
 */
export type BranchOriginState = "present" | "absent" | "unknown";

/**
 * Is the task's branch on `origin`?
 *
 * CONFIRMED, never assumed: the branch is looked up in the project's GitHub
 * repository, and anything that is not a positive answer counts as "not on
 * origin" — the safe direction, because re-placing a task onto another host
 * starts it from origin, so a branch that is really only on the original host
 * would silently lose its commits.
 *
 * The three states keep the two failures apart: a 404 is GitHub saying "no
 * such ref" (the branch is confirmed NOT on origin), while a missing token, a
 * rate limit or a network error means the lookup never happened (the branch's
 * whereabouts are UNKNOWN). A wait that says "it is not on origin" when the
 * lookup merely failed sends the operator after the wrong thing — they would
 * go looking for a branch that may well be on origin.
 *
 * Only GitHub remotes can be confirmed: the project's own remote is resolved
 * through `resolveRepoRef`, which recognises a GitHub origin. A repository
 * with another remote (or none) is never re-placed onto — it waits, and the
 * operator can start it fresh by hand.
 */
export async function branchOnOrigin(
  app: FastifyInstance,
  project: { cwd: string; hostId: string },
  branchName: string,
): Promise<BranchOriginState> {
  // No branch to look up: nothing can be confirmed about it.
  if (branchName.length === 0) return "unknown";
  try {
    const repoRef = await resolveRepoRef(app, project);
    if (repoRef === null) return "unknown";
    const token = await resolveGitHubToken(app, repoRef);
    if (token === null || token === undefined) return "unknown";
    // A 404 is GitHub's "no such ref" — the branch is not on origin.
    await githubRequest<unknown>(
      token,
      repoRef.owner,
      repoRef.repo,
      "GET",
      `/git/ref/heads/${encodeURIComponent(branchName)}`,
    );
    return "present";
  } catch (err) {
    if (err instanceof GitHubApiError && err.statusCode === 404) return "absent";
    // Anything else (rate limit, network, missing permission) is NOT a
    // confirmation — the branch stays where it is, and the wait says the
    // lookup failed rather than claiming the branch is elsewhere.
    app.log.warn(
      { err, branchName },
      "task retry: could not confirm the branch on origin — not re-placing",
    );
    return "unknown";
  }
}

/**
 * The host a queued retry runs on (issue #3194).
 *
 * `originalHostId` is the host the task's worker ran on — the host that holds
 * the preserved branch. `requirement` is the task's placement requirement
 * (null when the task asked for nothing).
 */
export async function decideRetryHost(
  app: FastifyInstance,
  opts: {
    task: typeof tasks.$inferSelect;
    project: typeof projects.$inferSelect;
    /** The task's `Platform:` / `Host:` / `Capability:` requirement, or null. */
    requirement: PlacementTarget | null;
    /** The agent CLI(s) the worker (and its reviewer) need on the host. */
    requiredAgent: readonly string[];
    /** The original worker's host — where the preserved branch lives. */
    originalHostId: string;
    /** What the launch needs of its host (the operations/options it negotiates). */
    launchNeeds?: LaunchNeeds;
  },
): Promise<RetryHostDecision> {
  const { task, project, requirement, originalHostId } = opts;
  const launchNeeds = opts.launchNeeds ?? {};

  // (1) The original host — if it can take the retry, it does: the preserved
  // branch is there, and nothing has to be checked out again.
  //
  // Two things decide that: the task's placement requirement (a HARD one —
  // see the issue's review focus) and whether the host is KNOWN to be
  // unavailable (offline, or parked).
  //
  // The full placement eligibility table (capacity reading, the project
  // mapped there, the agent CLI) is NOT applied here, and deliberately so:
  // that table picks a host for a NEW session, while this host already holds
  // the worktree the retry resumes. What matters is that the machine is
  // there and that the task's requirement still allows it.
  //
  // WHY the original host cannot take it is kept: it is what the wait reason
  // on the card has to say, and "offline" is not the same as "parked" — the
  // operator's next move differs.
  let originalHostState: OriginalHostState;
  if (satisfiesRequirement(app, originalHostId, requirement)) {
    const availability = originalHostAvailability(app, originalHostId);
    if (availability.available) {
      return { kind: "resume", hostId: originalHostId };
    }
    originalHostState = availability.state;
    app.log.info(
      { taskId: task.id, hostId: originalHostId, reason: availability.state.phrase },
      "task retry: the original host cannot take the retry right now",
    );
  } else {
    // Issue #3194 — the host is up but no longer ELIGIBLE for this task.
    // "is no longer eligible for ..." reads correctly after the host id, and
    // the wait is for the REQUIREMENT to be satisfiable again — not for the
    // host to come back, which it never has to do.
    originalHostState = {
      phrase: `no longer eligible for ${REQUIREMENT_NAME}`,
      waitsFor: "eligibility",
    };
    app.log.info(
      { taskId: task.id, hostId: originalHostId },
      "task retry: the original host no longer satisfies the task's placement requirement",
    );
  }

  // (2) Another eligible host that satisfies the requirement.
  let candidate = await findReplacementHost(app, {
    project,
    requirement,
    requiredAgent: opts.requiredAgent,
    originalHostId,
    launchNeeds,
  });
  // Issue #4016 — a replacement with a free worker slot beats one that is full
  // (callers pass `respectTaskSlots` for exactly that). When EVERY otherwise
  // eligible replacement is full, fall back to the unscreened choice: the
  // reservation then holds the retry there as a capacity wait, which never
  // counts toward the 6h give-up, instead of ending it as an ordinary wait.
  if (candidate === null && launchNeeds.respectTaskSlots === true) {
    candidate = await findReplacementHost(app, {
      project,
      requirement,
      requiredAgent: opts.requiredAgent,
      originalHostId,
      launchNeeds: { ...launchNeeds, respectTaskSlots: false },
    });
  }

  const origin = await branchOnOrigin(app, project, task.branchName ?? "");
  // Issue #3232 — the give-up exemption is a STANDING fact about the wait,
  // not a per-sweep reading of the origin lookup. A lookup that DEGRADED (a
  // 502, a rate limit, a missing token, a repository that cannot be
  // resolved) says nothing about the branch, so it must not withdraw the
  // confirmation an earlier sweep made: the give-up would then fire on the
  // LOOKUP's failure instead of on the wait's own clock, and the task would
  // be failed the moment GitHub has a bad minute — throwing away a branch
  // that is provably on the host the retry waits for.
  //
  // The standing confirmation belongs to THIS wait: the row carries it for
  // the host the retry waits for (`tasks.retryHostId`), so a wait for a
  // different host starts over — and a fresh wait (a new Retry) starts
  // without it (task-retry.ts's own reset).
  const stranded = strandedOnHostFor(origin, {
    confirmed: task.retryStrandedOnHost && task.retryHostId === originalHostId,
  });
  if (candidate === null) {
    // No other host can take the retry right now.
    if (origin === "present") {
      // The branch is on origin, so nothing is stranded on the original host:
      // this is an ordinary placement wait, and the 6-hour give-up applies to
      // it like to every other placement wait.
      return {
        kind: "wait",
        hostId: originalHostId,
        strandedOnHost: stranded,
        detail: waitDetail({
          origin,
          stranded,
          originalHostId,
          state: originalHostState,
          candidateHostId: null,
        }),
      };
    }
    return {
      kind: "wait",
      hostId: originalHostId,
      // Only a CONFIRMED 404 proves the branch is on the original host alone;
      // an unconfirmed lookup must not claim the work is stranded there — but
      // it must not withdraw a confirmation this wait already holds either.
      strandedOnHost: stranded,
      detail: waitDetail({
        origin,
        stranded,
        originalHostId,
        state: originalHostState,
        candidateHostId: null,
      }),
    };
  }
  if (origin !== "present") {
    // Re-placing would start the task from scratch and abandon the original
    // host's commits, so the retry waits instead.
    return {
      kind: "wait",
      hostId: originalHostId,
      strandedOnHost: stranded,
      detail: waitDetail({
        origin,
        stranded,
        originalHostId,
        state: originalHostState,
        candidateHostId: candidate.hostId,
      }),
    };
  }
  return { kind: "replace", hostId: candidate.hostId, placement: candidate };
}

/**
 * Is the preserved branch stranded on the host the retry waits for?
 *
 * The three origin states answer three different questions:
 *
 *   - "absent" CONFIRMS it — GitHub says there is no such ref, so the branch
 *     is on that host alone. Failing the task would free nothing (the commits
 *     stay there), so the wait is exempt from the 6-hour give-up.
 *   - "present" REFUTES it — the branch IS on origin, so it is not stranded
 *     anywhere. The wait is an ordinary placement wait, and failing it frees
 *     something.
 *   - "unknown" says NOTHING — the lookup never happened. It must not claim
 *     the work is stranded there (issue #3194), and it must not withdraw a
 *     confirmation this wait already holds (issue #3232): the standing
 *     confirmation is what the exemption is made of.
 *
 * `standing.confirmed` is the wait's own standing confirmation — the one an
 * earlier sweep of THIS wait made.
 */
function strandedOnHostFor(origin: BranchOriginState, standing: { confirmed: boolean }): boolean {
  if (origin === "absent") return true;
  if (origin === "present") return false;
  return standing.confirmed;
}

/**
 * The state of the original host, as the card has to say it.
 *
 * `phrase` reads after "<host> is ..." — so it is a state ("offline",
 * "parked"), not a clause. `waitsFor` says what the retry is waiting FOR:
 * the HOST itself (an offline one comes back on its own, a parked one on the
 * operator's say-so) or the task's REQUIREMENT to be satisfiable again (a
 * host that is up but no longer eligible for this task).
 */
type OriginalHostState = {
  phrase: string;
  waitsFor: "host" | "eligibility";
};

/**
 * How the task's placement requirement is named in the card's own words —
 * `Platform:` / `Host:` / `Capability:` together, because a requirement can
 * be any of them and the reason must not send the operator after the wrong
 * one.
 */
const REQUIREMENT_NAME = "the task's Platform:/Host:/Capability: requirement";

/**
 * The reason a retry is waiting, in the words the card shows.
 *
 * It says what is actually known:
 *   - "it is only on <host> (it is not on origin)" only when the branch's
 *     whereabouts on origin are CONFIRMED — either by this sweep (GitHub's
 *     404 for the ref) or by an EARLIER sweep of this same wait (issue
 *     #3232), in which case the reason also says the latest check could not
 *     confirm it, so the operator is never told a fresh check happened when
 *     none did;
 *   - "could not confirm" when the lookup itself failed and no confirmation
 *     was ever made, so the operator does not go hunting for a branch that
 *     may well be on origin;
 *   - the original host's REAL state (offline, parked, no longer eligible)
 *     rather than a blanket "is offline";
 *   - and WHAT the retry waits for: the host coming back, or the task's
 *     requirement becoming satisfiable again — an eligible-but-wrong host
 *     never has to "come back", so saying it would send the operator after
 *     the wrong thing.
 */
function waitDetail(opts: {
  origin: BranchOriginState;
  /** The wait's effective answer: is the branch stranded on the wait host? */
  stranded: boolean;
  originalHostId: string;
  state: OriginalHostState;
  candidateHostId: string | null;
}): string {
  const { origin, stranded, originalHostId, state, candidateHostId } = opts;
  const hostState = `${originalHostId} is ${state.phrase}`;
  const tail =
    state.waitsFor === "host"
      ? `the retry waits for ${originalHostId} to come back`
      : "the retry waits for the requirement to be satisfiable again";
  const branchClause =
    origin === "absent"
      ? `the task's branch is only on ${originalHostId} (it is not on origin)`
      : origin === "present"
        ? "the task's branch is on origin"
        : stranded
          ? // Issue #3232 — the confirmation stands (an earlier sweep of this
            // wait made it), but this sweep's lookup did not happen: the
            // reason says BOTH, so it never claims a fresh confirmation.
            `the task's branch is only on ${originalHostId} (it was confirmed missing from origin; the latest check could not confirm it)`
          : "could not confirm that the task's branch is on origin";
  if (candidateHostId === null) {
    if (origin === "present") {
      // The branch is safely on origin, so nothing is stranded on the
      // original host and the wait is an ordinary placement wait.
      return `${branchClause}, but no other host can take this retry right now (offline, parked, or no capacity reading yet) — ${hostState}; ${tail}`;
    }
    return `${branchClause}, and ${hostState} — ${tail}`;
  }
  return `${branchClause}, so it cannot be moved to ${candidateHostId} — ${tail}; ${hostState}`;
}

/**
 * Does the host satisfy the task's placement requirement?
 *
 * A `Host:` requirement names one host; a `Platform:` one names a platform;
 * a `Capability:` one names capabilities the host must have. An UNKNOWN value
 * fails open (a host that has not reported its platform or its capabilities
 * yet is not excluded) — the same posture the placement policy takes.
 */
function satisfiesRequirement(
  app: FastifyInstance,
  hostId: string,
  requirement: PlacementTarget | null,
): boolean {
  if (requirement === null) return true;
  if (requirement.hostId !== undefined && requirement.hostId !== hostId) return false;
  if (requirement.platform !== undefined) {
    const platform = hostPlatform(app, hostId);
    if (platform !== null && platform.toLowerCase() !== requirement.platform.toLowerCase()) {
      return false;
    }
  }
  const capabilities = requirement.capabilities ?? [];
  if (capabilities.length > 0) {
    const known = app.hostAgentTracker?.get(hostId)?.capabilities ?? null;
    if (known !== null && !capabilities.every((cap) => known.includes(cap))) return false;
  }
  return true;
}

/** The platform a host reports, or null when it has not reported one. */
function hostPlatform(app: FastifyInstance, hostId: string): string | null {
  if (hostId === LOCAL_HOST_ID) return process.platform;
  const host = listHosts(app).find((h) => h.id === hostId);
  return host?.platform ?? app.hostCapacityTracker?.get(hostId)?.capacity.platform ?? null;
}

/**
 * Is the original host KNOWN to be unavailable?
 *
 * A host the registry does not know (a stale reference) is NOT treated as
 * unavailable: the resume attempt itself is the honest test of it, and a
 * host that has never been seen is not the same as a host that has been
 * reported down.
 *
 * The reason names the state, not just "it is offline": a PARKED host comes
 * back on the operator's say-so, an offline one on its own — the wait reason
 * on the card has to send the operator to the right place.
 */
function originalHostAvailability(
  app: FastifyInstance,
  hostId: string,
): { available: boolean; state: OriginalHostState } {
  const host = listHosts(app).find((h) => h.id === hostId);
  if (host === undefined)
    return { available: true, state: { phrase: "available", waitsFor: "host" } };
  if (host.approvalPending) {
    return { available: false, state: { phrase: "awaiting approval", waitsFor: "host" } };
  }
  if (host.drained) {
    return { available: false, state: { phrase: "parked", waitsFor: "host" } };
  }
  const health = app.hostHeartbeatTracker?.getHealth(hostId);
  if (health?.status === "offline") {
    return { available: false, state: { phrase: "offline", waitsFor: "host" } };
  }
  return { available: true, state: { phrase: "available", waitsFor: "host" } };
}

/**
 * Another host that could take the retry — the same eligibility a fresh claim
 * requires, and the same requirement the task carries.
 *
 * A `Host:` requirement names exactly one host, so that host (when it is
 * eligible) is the only candidate. Without one, the project's own placement
 * policy picks the host — the very call `dispatchClaimedTask` makes.
 */
async function findReplacementHost(
  app: FastifyInstance,
  opts: {
    project: typeof projects.$inferSelect;
    requirement: PlacementTarget | null;
    requiredAgent: readonly string[];
    originalHostId: string;
    launchNeeds: LaunchNeeds;
  },
): Promise<PlacementDecision | null> {
  const placementProject = placementProjectOf(opts.project);
  const { requirement, originalHostId } = opts;

  let decision: PlacementDecision;
  if (requirement !== null) {
    // A task directive overrides the project's own platform flag (issue
    // #2241) — exactly as it does for a fresh claim.
    const targeted = resolveTargetHost(app, {
      project: placementProject,
      target: requirement,
      unattended: true,
      requestedBy: "the task's retry",
      requiredAgent: opts.requiredAgent,
      ...opts.launchNeeds,
    });
    if (!targeted.ok) {
      app.log.info(
        { detail: targeted.detail },
        "task retry: no other host satisfies the task's placement requirement",
      );
      return null;
    }
    decision = targeted.decision;
  } else {
    const auto = resolvePlacement(app, {
      project: placementProject,
      unattended: true,
      requiredAgent: opts.requiredAgent,
      ...opts.launchNeeds,
    });
    if (auto.refusal !== undefined || auto.fellBack) {
      app.log.info(
        { reason: auto.refusal?.detail ?? auto.reason },
        "task retry: no other host is eligible for this task",
      );
      return null;
    }
    decision = auto;
  }

  // The original host cannot take the retry (that is why we are here), so it
  // is never the replacement — and a PINNED project resolves to its own host
  // without checking whether that host is eligible at all, so the choice is
  // verified against the same eligibility table before it is used.
  if (decision.hostId === originalHostId) return null;
  const verified = resolveTargetHost(app, {
    project: placementProject,
    target: { hostId: decision.hostId },
    unattended: true,
    requestedBy: "the task's retry",
    requiredAgent: opts.requiredAgent,
    ...opts.launchNeeds,
  });
  if (!verified.ok) {
    app.log.info(
      { hostId: decision.hostId, detail: verified.detail },
      "task retry: the chosen replacement host is not eligible right now",
    );
    return null;
  }
  return verified.decision;
}
