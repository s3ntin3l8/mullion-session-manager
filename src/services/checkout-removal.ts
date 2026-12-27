import type { FastifyInstance } from "fastify";
import type {
  ClearOrphanedTaskWorktreeResult,
  ClearStalePreviewWorktreeResult,
  PruneWorktreesResult,
  RemoveIfCleanResult,
  RemoveListedWorktreeResult,
} from "./git-worktree.js";
import type { LeftoverRemoveResult } from "../shared/leftover-worktrees.js";
import { clearHostStalePreviewWorktree, type HostGitResult } from "./host-git.js";
import { resolveBackend } from "./session-backend.js";
import { closeCheckoutBrowsers } from "./session-browsers.js";

// The one way a project worktree is removed (issue #2687). A checkout can have
// browsers running in it (one context per execution target) and stored state
// under the browser data dir; removing the directory without telling the
// browser pool leaves both behind. Every removal goes through here so a new
// removal site gets the browser cleanup by construction, instead of having to
// remember a second call — do not call `backend.removeWorktree*` for a project
// checkout directly.

export interface CheckoutRemovalRef {
  /** The project the checkout belongs to. When unknown there is no browser
   * state to find, and only the worktree is removed. */
  projectId?: number | null;
  /** The host the checkout lives on. */
  hostId: string;
  worktreePath: string;
  /** The repository the worktree was cut from. */
  parentCwd?: string;
}

async function releaseBrowsers(app: FastifyInstance, ref: CheckoutRemovalRef): Promise<void> {
  if (ref.projectId === undefined || ref.projectId === null) return;
  await closeCheckoutBrowsers(app, ref.projectId, ref.hostId, ref.worktreePath);
}

/** Removes a worktree only when it is clean (never `--force`), then closes its
 * browsers and deletes their stored state. A refusal removes nothing, so the
 * browsers stay. */
export async function removeCheckoutIfClean(
  app: FastifyInstance,
  ref: CheckoutRemovalRef,
): Promise<RemoveIfCleanResult> {
  const result = await resolveBackend(app, ref.hostId).removeWorktreeIfClean(
    ref.worktreePath,
    ref.parentCwd,
  );
  if (result.removed) await releaseBrowsers(app, ref);
  return result;
}

/** Force-removes a worktree (discarding whatever is in it), then closes its
 * browsers and deletes their stored state. Resolves false, with the browsers
 * left running, when the removal failed. */
export async function removeCheckoutForced(
  app: FastifyInstance,
  ref: CheckoutRemovalRef,
): Promise<boolean> {
  const removed = await resolveBackend(app, ref.hostId).removeWorktree(
    ref.worktreePath,
    ref.parentCwd,
  );
  if (removed) await releaseBrowsers(app, ref);
  return removed;
}

/** A folder in the project's `.mullion-worktrees/` nothing owns (#4682),
 * removed on the host that holds it; `ref.worktreePath` is the path that host
 * listed it under. Its browsers go when it was removed. */
export async function removeLeftoverCheckout(
  app: FastifyInstance,
  ref: CheckoutRemovalRef & { cwd: string },
  name: string,
  force: boolean,
): Promise<LeftoverRemoveResult> {
  const result = await resolveBackend(app, ref.hostId).removeLeftoverWorktree(ref.cwd, name, force);
  if (result.removed) await releaseBrowsers(app, ref);
  return result;
}

/** A branch preview's leftover dock-preview worktree, cleared on the host
 * that owns the checkout (issue #3428) so it can be recut; `parentCwd` is the
 * project checkout it belongs to, and `worktreePath` may be the directory's
 * name alone (resolved under its `.mullion-worktrees` on that host). Its
 * browsers go when it was removed, keyed by the path the host resolved. */
export async function clearStalePreviewCheckout(
  app: FastifyInstance,
  ref: CheckoutRemovalRef & { parentCwd: string },
): Promise<HostGitResult<ClearStalePreviewWorktreeResult>> {
  const result = await clearHostStalePreviewWorktree(
    app,
    ref.hostId,
    ref.parentCwd,
    ref.worktreePath,
  );
  if (result.ok && result.value.outcome === "removed") {
    await releaseBrowsers(app, { ...ref, worktreePath: result.value.worktreePath });
  }
  return result;
}

/** A listed worktree removed through `removeListedWorktree` (the reclaim and
 * dev-worktree sweeps): `cwd` is the repository it is listed in. A checkout
 * whose directory was already gone counts as removed, so its browsers and
 * stored state go too. */
export async function removeListedCheckout(
  app: FastifyInstance,
  ref: CheckoutRemovalRef & { cwd: string },
  opts: { force?: boolean } = {},
): Promise<RemoveListedWorktreeResult> {
  const result = await resolveBackend(app, ref.hostId).removeListedWorktree(
    ref.cwd,
    ref.worktreePath,
    opts,
  );
  if (result.removed || result.reason === "directory-gone") await releaseBrowsers(app, ref);
  return result;
}

/** Sweeps orphaned task worktrees of one project, then releases the browsers
 * of each one that was removed. */
export async function pruneCheckouts(
  app: FastifyInstance,
  ref: { projectId?: number | null; hostId: string; cwd: string },
  orphanPaths: string[],
  finishRemovalPaths?: string[],
): Promise<PruneWorktreesResult> {
  const backend = resolveBackend(app, ref.hostId);
  const result = await (finishRemovalPaths
    ? backend.pruneWorktrees(ref.cwd, orphanPaths, finishRemovalPaths)
    : backend.pruneWorktrees(ref.cwd, orphanPaths));
  for (const worktreePath of result.removed) {
    await releaseBrowsers(app, { ...ref, worktreePath });
  }
  return result;
}

/** Clears a leftover worktree (and branch) from an earlier attempt at the same
 * path, then releases the browsers keyed to that path: the new worktree reuses
 * it, and a context still keyed to the old one would point at the wrong
 * checkout.
 *
 * Issue #3229 — `opts.abandonedBranchNames` names the branches the task row
 * records as abandoned (a "Start fresh" left them on their host, with the
 * worker's commits). The clear never deletes one of them. */
export async function clearOrphanedCheckout(
  app: FastifyInstance,
  ref: CheckoutRemovalRef & { cwd: string },
  branchName: string,
  opts: { abandonedBranchNames?: readonly string[] } = {},
): Promise<ClearOrphanedTaskWorktreeResult> {
  const result = await resolveBackend(app, ref.hostId).clearOrphanedTaskWorktree(
    ref.cwd,
    ref.worktreePath,
    branchName,
    { abandonedBranchNames: opts.abandonedBranchNames },
  );
  if (result.cleared) await releaseBrowsers(app, ref);
  return result;
}

/** `removeCheckoutForced` with positional arguments, for call sites that
 * already hold every part of the ref. */
export function forceRemoveCheckout(
  app: FastifyInstance,
  projectId: number | null | undefined,
  hostId: string,
  worktreePath: string,
  parentCwd?: string,
): Promise<boolean> {
  return removeCheckoutForced(app, { projectId, hostId, worktreePath, parentCwd });
}

/** The `remove` closure of a tracked preview worktree (git-worktree.ts's
 * `PreviewWorktreeInfo.remove`): force-removes through the helper on every
 * host, never rejects, and logs a failing host once per outage via `logError`
 * (`alreadyWarned` is whether the previous attempt already logged). */
export function previewRemover(
  app: FastifyInstance,
  ref: { projectId: number; hostId: string; worktreePath: string; parentCwd: string },
  logError: (
    app: FastifyInstance,
    op: "remove",
    hostId: string,
    worktreePath: string,
    err: unknown,
    alreadyWarned: boolean,
  ) => false,
): () => Promise<boolean> {
  let warned = false;
  return async () => {
    try {
      const result = await removeCheckoutForced(app, ref);
      warned = false;
      return result;
    } catch (err) {
      const already = warned;
      warned = true;
      return logError(app, "remove", ref.hostId, ref.worktreePath, err, already);
    }
  };
}
