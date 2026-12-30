import type { FastifyInstance } from "fastify";
import type { CreateWorktreeResult } from "./git-worktree.js";
import {
  IMPORT_SETTLE_MS,
  beginHandoff,
  completeHandoff,
  recordHandoffImport,
  recordHandoffRepository,
  setHandoffSettle,
} from "./session-handoff-recovery.js";
import type { WorktreeIncludeOpts } from "./worktree-include.js";
import type { CreateRollback } from "./session-create-rollback.js";
import type { LaunchNeeds } from "./placement.js";
import type {
  CreateSessionParams,
  ProjectRow,
  Step,
  WorktreeIntent,
} from "./session-lifecycle-types.js";
import { CHILD_BRANCH_PREFIX } from "./session-lifecycle-types.js";
import { describePreparing, startMaterialize } from "./checkout-materialize.js";
import { checkoutDockBranch, logWorktreeCreateFailure } from "./dock-branch-checkout.js";
import { relayWorktreeState, resolveBackend, warnHostError } from "./session-backend.js";
import { LOCAL_HOST_ID, getHostRow, isHostApproved } from "./host-registry.js";
import { HOST_AWAITING_APPROVAL_MESSAGE } from "./remote-host-errors.js";
import { isOutcomeUnknown, slowHostDetail, unknownOutcomeText } from "./remote-host-errors.js";
import { buildHandoffSeed } from "./session-handoff.js";
import { projectRootOnHost } from "./session-host.js";
import { resolveHostBaseRef } from "./host-git.js";
import { worktreeIncludeAllowed } from "./worktree-include-policy.js";
import { commandRequiredBin } from "./hook-adapters/index.js";
import {
  parseHostCwds,
  projectCwdOnHost,
  resolvePlacement,
  resolveTargetHost,
} from "./placement.js";
import { workerSlotWaitDetail } from "./task-worker-slots.js";

// Issue #271 — resolves a WorktreeIntent into an actual worktree path,
// routed to whichever host owns `baseCwd`'s filesystem (resolveBackend).
// `seed` drives both the branch name and the worktree's own directory name
// (git-worktree.ts) — a typed `branchName` when given, else a generated,
// session-scoped label so two worktrees created in the same second never
// collide.
//
// Returns the resolved branch name alongside the path (Hermes review, PR
// #680) — a caller that needs to clean up this worktree on a LATER failure
// (e.g. sessions.ts's promote route, whose own spawn-failure cleanup runs
// outside createSessionRecord's rollback) needs the actual branch name to
// delete it too, not just the directory: `removeWorktree` only ever clears
// the directory half (git-worktree.ts's own doc comment on why — a
// worktree's branch is deliberately preserved for the "→ done"/"→ failed"
// paths that need it to survive). Without the branch name, a retry with the
// same (explicit or default `mullion/session-<id>`) branch name still fails
// "branch already exists" even after the directory is cleaned up.
// Issue #677 — returns the full CreateWorktreeResult (created/path/branch/
// reason/detail) rather than collapsing every failure into `null`, so a
// caller can surface WHY creation failed instead of one generic message.
// Wrapped in try/catch (Hermes-style gap found during #677's research): the
// sibling `worktree.branch` call a few lines below this function's own call
// site already guards against a remote-host throw
// (HostUnreachableError/HostRequestError — see that call's own comment);
// this path had no equivalent guard, so a remote failure here was a bare
// 500 rather than the same clean `worktree-failed` result every other
// failure in this function produces.
export async function resolveWorktreeCwd(
  app: FastifyInstance,
  hostId: string,
  baseCwd: string,
  intent: WorktreeIntent,
  seedHint: string,
  include?: WorktreeIncludeOpts,
): Promise<CreateWorktreeResult> {
  const seed = intent.branchName && intent.branchName.length > 0 ? intent.branchName : seedHint;
  try {
    // Only called when baseRef is known to be present (guarded by caller)
    const result = await resolveBackend(app, hostId).createWorktree(
      baseCwd,
      intent.baseRef!,
      seed,
      intent.branchName,
      include,
    );
    // Issue #3620 — git's reason on the primary too, naming the host.
    if (!result.created) logWorktreeCreateFailure(app, hostId, baseCwd, intent, result);
    return result;
  } catch (err) {
    // Split the same way logPreviewWorktreeHostError (below) and
    // killSession already do: a HostRequestError means the agent is up and
    // REJECTED the request (e.g. requireWithinRoots refusing baseCwd) — a
    // persistent condition that will recur on every retry, not a transient
    // network blip. Conflating the two here previously mislabeled a
    // rejection as "host-unreachable" in the 502 body the user sees (the
    // #484 postmortem's "HostRequestError covers any 4xx, not just 404" is
    // exactly this mistake).
    const classification = warnHostError(
      app.log,
      { hostId },
      err,
      "resolveWorktreeCwd: host rejected the request",
      "resolveWorktreeCwd: host unreachable",
      "resolveWorktreeCwd: host busy",
    );
    if (classification === "rejected") {
      return {
        created: false,
        reason: "host-rejected",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
    if (classification === "busy") {
      return { created: false, reason: "host-busy", detail: `Host ${hostId} is busy` };
    }
    if (isOutcomeUnknown(err)) {
      return {
        created: false,
        reason: "host-outcome-unknown",
        detail: slowHostDetail(err) ?? (err instanceof Error ? err.message : String(err)),
      };
    }
    return {
      created: false,
      reason: "host-unreachable",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Where a session will run, and why.
 *
 * Issue #1724 / roadmap 8.10. The HOST and the project's path ON THAT HOST
 * travel together: a session runs in a directory, so a host without the
 * project cannot host it, and the worktree is cut from the project root
 * there.
 */
export interface SessionPlacement {
  /** The host the session runs on. */
  hostId: string;
  /** The project's working directory ON THAT HOST. */
  cwd: string;
  /** Why — the placement decision's own words (issue #1723). */
  reason: string;
}

/** Starts (or joins) the clone job for a host the project is not on yet and refuses the create. */
function preparingCheckout(app: FastifyInstance, project: ProjectRow, hostId: string) {
  const job = startMaterialize(app, project.id, hostId);
  if (job.reason === "host-updating") {
    return { ok: false as const, reason: "host-updating" as const, detail: job.detail! };
  }
  // A job that was already finished by the time we looked (the path landed
  // between the placement read and here) is a refusal the caller just retries.
  return {
    ok: false as const,
    reason: "preparing-checkout" as const,
    projectId: project.id,
    hostId,
    detail: `${describePreparing(hostId)}${job.state === "failed" ? ` (${job.detail ?? "failed"})` : ""}`,
  };
}

/**
 * The placement decision for a session being created.
 *
 * Three inputs, in order of precedence:
 *
 *   1. `params.hostId` — an EXPLICIT host (Task Master only): the session
 *      must run where another session is (the reviewer and the rebase worker
 *      read the task's worktree, so they must be on the host that holds it).
 *      The placement policy is not consulted at all.
 *   2. `resolvePlacement()` (issue #1723) — the policy's choice, for an
 *      "auto" project. It never fails: with no eligible host it falls back
 *      to the project's own host, which is where the session would have gone
 *      anyway. The one exception is a project whose `platform` flag (issue
 *      #2241) leaves no host: that is refused (`no-target-host`), because the
 *      project's own host may not satisfy the flag.
 *   3. The project's own host — a "pinned" project, or any project the
 *      policy short-circuits.
 *
 * The cwd is the project's root ON THE CHOSEN HOST: `projects.cwd` for the
 * project's own host, and the operator's per-host map
 * (`projects.hostCwds`) for any other. A caller-supplied `params.cwd` is a
 * path the CALLER chose on a host it knows (Task Master's rebase worker,
 * pointing at an existing worktree), so it is used as-is and the map is not
 * consulted for it.
 */
export function isKnownHostUnapproved(app: FastifyInstance, hostId: string): boolean {
  if (hostId === LOCAL_HOST_ID || !app.db) return false;
  const row = getHostRow(app, hostId);
  return row !== undefined && !isHostApproved(row);
}

export function resolveSessionPlacement(
  app: FastifyInstance,
  project: ProjectRow,
  params: CreateSessionParams,
  needs: LaunchNeeds,
):
  | { ok: true; placement: SessionPlacement }
  | {
      ok: false;
      reason:
        | "host-unknown-project"
        | "no-target-host"
        | "host-awaiting-approval"
        | "host-updating"
        | "no-free-slot";
      detail: string;
      missingCli?: { hostId: string; cli: string };
    }
  | { ok: false; reason: "preparing-checkout"; projectId: number; hostId: string; detail: string } {
  const hostCwds = parseHostCwds(project.hostCwds);

  if (params.target !== undefined && params.hostId === undefined) {
    if (params.target.hostId !== undefined && isKnownHostUnapproved(app, params.target.hostId)) {
      return {
        ok: false,
        reason: "host-awaiting-approval",
        detail: HOST_AWAITING_APPROVAL_MESSAGE,
      };
    }
    const targeted = resolveTargetHost(app, {
      project: {
        hostId: project.hostId,
        placement: project.placement,
        cwd: project.cwd,
        hostCwds: project.hostCwds,
        // The flags bound what Mullion and its agents decide: a child session
        // is held to them, a host a person names is not.
        placementConstraints:
          params.parentSessionId === undefined ? null : project.placementConstraints,
      },
      target: params.target,
      unattended: params.unattended === true,
      requiredAgent: commandRequiredBin(params.command) ?? undefined,
      ...needs,
      // Issue #2241 — a Task Master directive, which overrides them, does not come here.
      checkProjectFlags: true,
      requireCheckout: params.worktreeHandoff !== undefined,
    });
    if (!targeted.ok) {
      if (targeted.slotsFull) {
        return { ok: false, reason: "no-free-slot", detail: targeted.detail };
      }
      return {
        ok: false,
        reason: "no-target-host",
        detail: targeted.detail,
        missingCli: targeted.missingCli,
      };
    }
    if (targeted.decision.needsCheckout) {
      return preparingCheckout(app, project, targeted.decision.hostId);
    }
    return {
      ok: true,
      placement: {
        hostId: targeted.decision.hostId,
        // resolveTargetHost only picks a host the project IS on (its
        // eligibility rule), so this is never null here.
        cwd: projectCwdOnHost(project, targeted.decision.hostId, hostCwds) ?? project.cwd,
        reason: targeted.decision.reason,
      },
    };
  }

  if (params.hostId !== undefined) {
    // The caller knows better than the policy: this session has to be
    // somewhere specific. The reason says so, so the log does not read as a
    // decision nobody made.
    //
    // The directory comes from the CALLER when it supplied one — Task
    // Master's reviewer points at the task's worktree, which lives on the
    // host it was placed on — and from the map when it did not. When
    // neither is available there is NO directory for this session on that
    // host, and the project's own path is not an answer: it does not exist
    // there. So the session is refused, with a reason.
    const mapped = projectCwdOnHost(project, params.hostId, hostCwds);
    if (mapped === null && params.cwd === undefined) {
      return {
        ok: false,
        reason: "host-unknown-project",
        detail: `the project has no path on host ${params.hostId}`,
      };
    }
    return {
      ok: true,
      placement: {
        hostId: params.hostId,
        cwd: mapped ?? project.cwd,
        reason:
          params.placementReason ??
          `placed by the caller on ${params.hostId} (it must share a host with another session)`,
      },
    };
  }

  const decision = resolvePlacement(app, {
    project: {
      hostId: project.hostId,
      // Issue #2237 — a per-launch Auto; the stored mode is left alone. A dock
      // launch that names no host is for the checkout and containers on the
      // project's own host, which Auto must not move it off.
      placement: params.placement ?? (params.kind === "dock" ? "pinned" : project.placement),
      cwd: project.cwd,
      hostCwds: project.hostCwds,
      placementConstraints: project.placementConstraints,
    },
    unattended: params.unattended === true,
    requiredAgent: commandRequiredBin(params.command) ?? undefined,
    ...needs,
  });

  // #4629 — only a launch that respects the worker slots gets `slotsFull`.
  if (decision.slotsFull !== undefined) {
    const detail = workerSlotWaitDetail(decision.slotsFull, decision.overloaded);
    return { ok: false, reason: "no-free-slot", detail };
  }

  // Issue #2241 — the project's platform flag leaves no host: refuse (409)
  // rather than fall back to the project's own host, which may not satisfy it.
  if (decision.refusal !== undefined) {
    return { ok: false, reason: "no-target-host", detail: decision.refusal.detail };
  }

  if (decision.needsCheckout) return preparingCheckout(app, project, decision.hostId);

  return {
    ok: true,
    placement: {
      hostId: decision.hostId,
      // The policy only ever picks a host the project IS on (that is an
      // eligibility rule), so this is never null here.
      cwd: projectCwdOnHost(project, decision.hostId, hostCwds) ?? project.cwd,
      reason: decision.reason,
    },
  };
}

/** Imports before any row is inserted, then hands ownership to create's rollback scope. */
export async function prepareHandoffWorktree(
  app: FastifyInstance,
  project: ProjectRow,
  handoff: NonNullable<CreateSessionParams["worktreeHandoff"]>,
  placement: SessionPlacement,
  rb: CreateRollback,
): Promise<Step<{ cwd: string; seed: string }>> {
  const { sourceHostId, sourceCwd, seedInput } = handoff;
  const cwd = sourceCwd ?? projectRootOnHost(project, sourceHostId);
  if (cwd === null) {
    return {
      ok: false,
      result: { ok: false, reason: "handoff-source-not-a-repo", detail: "No source checkout" },
    };
  }
  // Each import owns its own names, even if requests run concurrently or a
  // caller retries. They are recorded before anything is sent (issue #4152),
  // so createSessionRecord's rollback and the recovery pass can both find them.
  const { id: handoffId, branch } = beginHandoff(app, {
    sourceSessionId: seedInput.sourceSessionId,
    projectId: project.id,
    hostId: placement.hostId,
    repoCwd: placement.cwd,
  });
  rb.handoffId = handoffId;
  rb.worktreeHostId = placement.hostId;
  rb.parentCwd = placement.cwd;
  try {
    await recordHandoffRepository(app, handoffId);
  } catch (err) {
    // Only a read: nothing was sent that could have changed the target.
    completeHandoff(app, handoffId);
    return {
      ok: false,
      result: {
        ok: false,
        reason: "worktree-failed",
        detail: err instanceof Error ? err.message : String(err),
      },
    };
  }
  try {
    const result = await relayWorktreeState(
      resolveBackend(app, sourceHostId),
      cwd,
      resolveBackend(app, placement.hostId),
      placement.cwd,
      { seed: handoffId },
    );
    if (!result.ok) {
      // A failed export sent the target nothing; a failed import answered.
      if (result.stage === "export") completeHandoff(app, handoffId);
      else setHandoffSettle(app, handoffId, 0);
      return {
        ok: false,
        result: {
          ok: false,
          reason:
            result.stage === "export" && result.reason === "not-a-repo"
              ? "handoff-source-not-a-repo"
              : "worktree-failed",
          detail: result.error,
        },
      };
    }

    rb.worktreePath = result.path;
    rb.branch = result.branch ?? branch;
    rb.cutWorktree = true;
    recordHandoffImport(app, handoffId, { worktreePath: result.path, branch: rb.branch });
    const { seed } = buildHandoffSeed({
      ...seedInput,
      sourceCheckout: { hostId: sourceHostId, branch: result.sourceBranch },
    });
    return { ok: true, cwd: result.path, seed };
  } catch (err) {
    app.log.warn(
      { err, sourceHostId, targetHostId: placement.hostId, handoffId },
      "handoff transfer failed",
    );
    const unknown = isOutcomeUnknown(err);
    setHandoffSettle(app, handoffId, unknown ? IMPORT_SETTLE_MS : 0);
    return {
      ok: false,
      result: {
        ok: false,
        reason: unknown ? "outcome-unknown" : "worktree-failed",
        detail: unknown
          ? unknownOutcomeText("the worktree import", slowHostDetail(err))
          : err instanceof Error
            ? err.message
            : String(err),
      },
    };
  }
}

async function defaultIsolateBase(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
): Promise<{ ok: true; baseRef: string } | { ok: false; detail: string }> {
  const base = await resolveHostBaseRef(app, hostId, cwd);
  if (base.ok) return { ok: true, baseRef: base.value.baseRef };
  return {
    ok: false,
    detail:
      base.reason === "unsupported"
        ? `host ${hostId} is too old to resolve a base ref — upgrade it`
        : base.detail,
  };
}

// Creates the session's worktree when one was requested and records it on
// `rb` (the rollback scope doubles as this step's disposer: createSessionRecord
// removes the worktree and its branch on any later failure). Returns the cwd
// the session should use — the worktree's path, or the caller's own `cwd`.
export async function prepareWorktree(
  app: FastifyInstance,
  project: ProjectRow,
  params: CreateSessionParams,
  rb: CreateRollback,
  // Issue #1724 — the host the worktree is cut on, and the project root ON
  // THAT HOST. The worktree follows the session: a scope's cwd has to exist
  // where the scope runs.
  placement: SessionPlacement,
): Promise<Step<{ cwd: string | undefined }>> {
  const cwd = params.cwd;
  // The project root on the placement host — the worktree is cut from
  // THERE, not from the project's own host.
  const projectRootOnHost = placement.cwd;
  // `.worktreeinclude` (the dev secrets) for a human's worktree, never Task Master's.
  const include = () => ({ copyWorktreeInclude: worktreeIncludeAllowed(app, params) });
  let worktree = params.worktree;
  if (params.isolate && worktree === undefined) {
    // Issue #1951 — the base ref is resolved HERE, on the placement host,
    // because only now is the host known; resolving it on the project's host
    // (as Task Master's claim does) can name a SHA the clone that cuts the
    // worktree has never fetched.
    const base = params.isolateBase
      ? await params.isolateBase(placement.hostId, projectRootOnHost)
      : await defaultIsolateBase(app, placement.hostId, projectRootOnHost);
    if (!base.ok) {
      return {
        ok: false,
        result: { ok: false, reason: "worktree-failed", detail: base.detail },
      };
    }
    worktree = {
      baseRef: base.baseRef,
      branchName: `${CHILD_BRANCH_PREFIX}${params.parentSessionId ?? "x"}-${Date.now().toString(36)}`,
    };
  }
  if (worktree?.branch) {
    // Issue #3620 — ensured on that host first, and git's reason on failure;
    // issue #345 — on whichever host the session is placed.
    const result = await checkoutDockBranch(
      app,
      placement.hostId,
      cwd ?? projectRootOnHost,
      worktree.branch,
      include(),
    );
    if (!result.ok) {
      return { ok: false, result: { ok: false, reason: result.reason, detail: result.detail } };
    }
    // Checks out an EXISTING branch detached — nothing to delete but the
    // directory.
    // The worktree is created on the PLACEMENT host (issue #1724) — the
    // session runs there, so its directory has to be there — so the rollback
    // unwinds it there. Recorded SEPARATELY from rb.hostId (the scope's
    // host) because a caller-supplied cwd (Task Master's rebase worker)
    // still points at a worktree on the project's own host.
    rb.worktreeHostId = placement.hostId;
    rb.worktreePath = result.path;
    rb.parentCwd = cwd ?? projectRootOnHost;
    rb.cutWorktree = true;
    return { ok: true, cwd: result.path };
  }
  if (worktree?.baseRef) {
    const resolved = await resolveWorktreeCwd(
      app,
      placement.hostId,
      cwd ?? projectRootOnHost,
      worktree,
      `session-${Date.now()}`,
      include(),
    );
    if (!resolved.created || !resolved.path) {
      return {
        ok: false,
        result: {
          ok: false,
          reason:
            resolved.reason === "host-outcome-unknown" ? "outcome-unknown" : "worktree-failed",
          detail: resolved.detail,
        },
      };
    }
    // The worktree is created on the PLACEMENT host (issue #1724) — see the
    // comment on the branch branch above.
    rb.worktreeHostId = placement.hostId;
    rb.worktreePath = resolved.path;
    rb.parentCwd = cwd ?? projectRootOnHost;
    rb.branch = resolved.branch;
    rb.cutWorktree = true;
    return { ok: true, cwd: resolved.path };
  }
  return { ok: true, cwd };
}
