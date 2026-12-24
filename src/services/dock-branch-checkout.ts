// Issue #3620 — checking an EXISTING branch out into a dock-preview worktree
// on the host a session is placed on (a Dock start on a branch, `mullion dock
// switch`), with git's own reason when it cannot be done. Split out of
// session-lifecycle.ts's prepareWorktree, which records the result on its
// rollback scope.
import type { FastifyInstance } from "fastify";
import {
  isCheckoutFailure,
  type CheckoutWorktreeFailure,
  type CreateWorktreeResult,
} from "./git-worktree.js";
import { getHostRow } from "./host-registry.js";
import { ensureHostBranch } from "./host-git.js";
import { isOutcomeUnknown, slowHostDetail } from "./remote-host-errors.js";
import { resolveBackend } from "./session-backend.js";
import type { WorktreeIncludeOpts } from "./worktree-include.js";

export type DockBranchCheckout =
  | { ok: true; path: string }
  | { ok: false; reason: "worktree-failed" | "outcome-unknown"; detail: string };

function hostNameOf(app: FastifyInstance, hostId: string): string {
  return getHostRow(app, hostId)?.name ?? hostId;
}

/**
 * The message a failed dock checkout shows: whose branch is missing where,
 * then git's own reason (`CheckoutWorktreeFailure.detail`, the tail of its
 * stderr). `failure` is null for an agent too old to send it.
 */
export function checkoutFailureDetail(
  branch: string,
  hostName: string,
  missingEverywhere: boolean,
  failure: CheckoutWorktreeFailure | null,
): string {
  // `missingEverywhere` is the ensure step's `false`: not in the host's clone
  // AND the fetch from origin failed — absent there, or the fetch itself
  // (network, auth) failed; the message claims no more than that. `branch`
  // may be a tag or SHA (`mullion dock switch`), so it is not called one.
  const head = missingEverywhere
    ? `${branch} is not in ${hostName}'s clone and could not be fetched from origin`
    : `could not check out ${branch} on ${hostName}`;
  if (failure) return `${head} — ${failure.detail}`;
  return missingEverywhere ? head : `${head} (the host did not report git's reason)`;
}

/**
 * Checks `branch` out of the repo at `repoCwd` on `hostId`, detached (see
 * `checkoutBranchWorktree`).
 *
 * A branch the host's clone lacks is fetched from origin first, as a branch
 * preview does (#3428): a start on another host otherwise fails on a pushed
 * branch that host never fetched. Best effort: an agent too old for the
 * route, or one that cannot be asked, still gets the checkout, which reports
 * for itself. `value: false` (neither the clone nor origin has it) still
 * tries the checkout — `worktree add --detach` takes any commit-ish — and
 * only words the failure.
 *
 * Issue #345 — the checkout goes through resolveBackend, so a remote one can
 * throw (HostUnreachableError/HostRequestError): that is a result here,
 * never a 500.
 */
export async function checkoutDockBranch(
  app: FastifyInstance,
  hostId: string,
  repoCwd: string,
  branch: string,
  include: WorktreeIncludeOpts,
): Promise<DockBranchCheckout> {
  const hostName = hostNameOf(app, hostId);
  const ensured = await ensureHostBranch(app, hostId, repoCwd, branch);
  const missingEverywhere = ensured.ok && !ensured.value;
  let result;
  try {
    result = await resolveBackend(app, hostId).checkoutBranchWorktree(repoCwd, branch, include);
  } catch (err) {
    app.log.warn(
      { hostId, err },
      "checkoutBranchWorktree: host unreachable or rejected the request",
    );
    const message = err instanceof Error ? err.message : String(err);
    if (isOutcomeUnknown(err)) {
      return { ok: false, reason: "outcome-unknown", detail: slowHostDetail(err) ?? message };
    }
    return { ok: false, reason: "worktree-failed", detail: `${hostName}: ${message}` };
  }
  if (result !== null && !isCheckoutFailure(result)) return { ok: true, path: result.path };
  const failure = isCheckoutFailure(result) ? result : null;
  app.log.warn(
    {
      hostId,
      host: hostName,
      cwd: repoCwd,
      branch,
      command: failure?.command,
      stderr: failure?.detail,
    },
    "checkoutBranchWorktree: git could not check the branch out",
  );
  return {
    ok: false,
    reason: "worktree-failed",
    detail: checkoutFailureDetail(branch, hostName, missingEverywhere, failure),
  };
}

/** The primary's log line for a worktree `createWorktree` could not cut, with
 * git's reason and the host it ran on (the agent logs its own copy). */
export function logWorktreeCreateFailure(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  intent: { baseRef?: string; branchName?: string },
  result: CreateWorktreeResult,
): void {
  app.log.warn(
    {
      hostId,
      host: hostNameOf(app, hostId),
      cwd,
      branch: intent.branchName,
      baseRef: intent.baseRef,
      command: result.command,
      reason: result.reason,
      stderr: result.detail,
    },
    "resolveWorktreeCwd: git could not create the worktree",
  );
}
