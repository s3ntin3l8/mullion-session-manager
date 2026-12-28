// The primary's side of #4682: which leftover folders nothing owns any more, on
// every host a project has a path on, and removing one of them. Paths that come
// from a host are compared as strings or handed back to it, never resolved here.
import type { FastifyInstance } from "fastify";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { projects, sessionHandoffs, sessions } from "../db/schema.js";
import { LOCAL_HOST_ID } from "../shared/constants.js";
import type {
  LeftoverCheckout,
  LeftoverFolder,
  LeftoverHostStatus,
  LeftoverRemoveResponse,
} from "../shared/leftover-worktrees.js";
import { removeLeftoverCheckout } from "./checkout-removal.js";
import { dockCheckoutsInSetup } from "./dock-setup.js";
import { listPreviewWorktreePaths } from "./git-worktree.js";
import { claimHostStep, isHostHeld, withHostSteps } from "./host-holds.js";
import { HostRequestError } from "./remote-host-client.js";
import { isHostTransientError } from "./remote-host-errors.js";
import { listHeldSetupWorktrees } from "./scaffold-generate-jobs.js";
import { MutationOutcomeUnknownError, resolveBackend } from "./session-backend.js";
import { isTaskWorktreeTaken, whileSweepRemoves } from "./task-worktree-busy.js";
import {
  checkoutsByHost,
  stillNeeded,
  taskIdOfFolder,
  type ProjectCheckout,
} from "./task-worktree-sweep.js";
import { sessionsUsingWorktree, type DeadHistoryHint } from "./worktree-usage.js";

/** The `.mullion-worktrees/` folder a path from any host is in, lower-cased:
 * matching too much only keeps a folder. */
function folderNameIn(dir: string): string | null {
  const parts = dir.toLowerCase().split(/[\\/]+/);
  const at = parts.lastIndexOf(".mullion-worktrees");
  return at === -1 ? null : (parts[at + 1] ?? null);
}

/** Whether a record names this folder: a session worktree not yet reclaimed, a
 * live preview, or an open handoff. */
function isRecorded(app: FastifyInstance, checkout: ProjectCheckout, name: string): boolean {
  const worktrees = app.db
    .select({ cwd: sessions.cwd })
    .from(sessions)
    .innerJoin(projects, eq(sessions.projectId, projects.id))
    .where(
      and(
        sql`coalesce(${sessions.hostId}, ${projects.hostId}) = ${checkout.hostId}`,
        isNotNull(sessions.worktreeBranch),
        isNull(sessions.worktreeReclaimedAt),
      ),
    )
    .all();
  const handoffs = app.db
    .select({ projectId: sessionHandoffs.projectId, worktreePath: sessionHandoffs.worktreePath })
    .from(sessionHandoffs)
    .where(eq(sessionHandoffs.hostId, checkout.hostId))
    .all();
  // A handoff that does not say where it lands may be any folder of its project.
  if (handoffs.some((h) => h.worktreePath === null && h.projectId === checkout.projectId)) {
    return true;
  }
  const paths = [
    ...worktrees.map((row) => row.cwd),
    ...handoffs.map((row) => row.worktreePath),
    ...listPreviewWorktreePaths(),
    ...listHeldSetupWorktrees(),
    ...dockCheckoutsInSetup,
  ];
  const wanted = name.toLowerCase();
  return paths.some((dir) => dir !== null && folderNameIn(dir) === wanted);
}

/** The part of `isOwned` that asks no host: a task or a record holds it. */
function isClaimed(app: FastifyInstance, checkout: ProjectCheckout, folder: LeftoverFolder) {
  const taskId = taskIdOfFolder(folder.path);
  return (
    (taskId !== null && isTaskWorktreeTaken(taskId)) ||
    stillNeeded(app, folder.path, taskId) ||
    isRecorded(app, checkout, folder.name)
  );
}

/** Whether something still owns the folder. True when it cannot be told. */
async function isOwned(
  app: FastifyInstance,
  checkout: ProjectCheckout,
  folder: LeftoverFolder,
  deadHistory: DeadHistoryHint,
): Promise<boolean> {
  const recorded = (): boolean => isClaimed(app, checkout, folder);
  try {
    if (recorded()) return true;
    const usage = await sessionsUsingWorktree(
      app,
      folder.path,
      checkout.hostId,
      undefined,
      false,
      checkout.hostId === LOCAL_HOST_ID ? { remoteTimeoutMs: 0, deadHistory } : undefined,
    );
    if (usage.active.length + usage.alive.length + usage.unknown.length > 0) return true;
    // Asked again: the check above yields.
    return recorded();
  } catch (err) {
    app.log.debug({ err, path: folder.path }, "leftover worktrees: ownership check failed");
    return true;
  }
}

function failureStatus(err: unknown): Exclude<LeftoverHostStatus, "ok"> {
  if (err instanceof HostRequestError) return err.statusCode === 404 ? "outdated" : "error";
  return isHostTransientError(err) ? "unreachable" : "error";
}

async function listHost(
  app: FastifyInstance,
  checkouts: ProjectCheckout[],
): Promise<LeftoverCheckout[]> {
  const deadHistory: DeadHistoryHint = { ids: new Set(), initialized: false };
  const results: LeftoverCheckout[] = [];
  // Unreachable and outdated are true for every project on the host.
  let hostDown: Pick<LeftoverCheckout, "status" | "message"> | undefined;
  for (const checkout of checkouts) {
    const { cwd, ...identity } = checkout;
    if (hostDown) {
      results.push({ ...identity, ...hostDown, folders: [] });
      continue;
    }
    try {
      const listed = await resolveBackend(app, checkout.hostId).listLeftoverWorktrees(cwd);
      const folders: LeftoverFolder[] = [];
      for (const folder of listed) {
        if (!(await isOwned(app, checkout, folder, deadHistory))) folders.push(folder);
      }
      results.push({ ...identity, status: "ok", folders });
    } catch (err) {
      const status = failureStatus(err);
      const failure = { status, message: err instanceof Error ? err.message : String(err) };
      if (status !== "error") hostDown = failure;
      app.log.warn(
        { err, projectId: checkout.projectId, hostId: checkout.hostId },
        "leftover list",
      );
      results.push({ ...identity, ...failure, folders: [] });
    }
  }
  return results;
}

/** Every project's unowned leftover folders, per host and project. A checkout
 * with nothing to show is left out; one that did not answer is not. */
export async function listUnownedLeftovers(app: FastifyInstance): Promise<LeftoverCheckout[]> {
  const perHost = await Promise.all(
    [...checkoutsByHost(app).values()].map((checkouts) => listHost(app, checkouts)),
  );
  return perHost.flat().filter((c) => c.status !== "ok" || c.folders.length > 0);
}

/** Removes one folder unless something owns it, asked again here. Null when the
 * project has no path on that host. */
export async function removeUnownedLeftover(
  app: FastifyInstance,
  target: { projectId: number; hostId: string; name: string; force: boolean },
): Promise<LeftoverRemoveResponse | null> {
  const { projectId, hostId, name, force } = target;
  const checkout = checkoutsByHost(app)
    .get(hostId)
    ?.find((c) => c.projectId === projectId);
  if (!checkout) return null;
  const refused = (
    reason: Extract<LeftoverRemoveResponse, { removed: false }>["reason"],
  ): LeftoverRemoveResponse => ({ removed: false, reason });
  if (isHostHeld(hostId)) return refused("host-updating");
  try {
    const backend = resolveBackend(app, hostId);
    const [folder] = await backend.listLeftoverWorktrees(checkout.cwd, name);
    if (!folder) return refused("not-found");
    if (await isOwned(app, checkout, folder, { ids: new Set(), initialized: false })) {
      return refused("owned");
    }
    const remove = () =>
      withHostSteps(async (): Promise<LeftoverRemoveResponse> => {
        // Asked again with the sweep mark set: a task may have taken it.
        if (isClaimed(app, checkout, folder)) return refused("owned");
        if (!claimHostStep(hostId, "removing a leftover worktree folder")) {
          return refused("host-updating");
        }
        const ref = { projectId, hostId, cwd: checkout.cwd, worktreePath: folder.path };
        const result = await removeLeftoverCheckout(app, ref, name, force);
        app.log.info({ projectId, hostId, name, force, ...result }, "leftover worktree removal");
        return result;
      });
    const taskId = taskIdOfFolder(folder.path);
    return await (taskId === null ? remove() : whileSweepRemoves(taskId, remove));
  } catch (err) {
    app.log.warn({ err, projectId, hostId, name }, "leftover worktree removal failed");
    return refused(
      err instanceof MutationOutcomeUnknownError ? "unknown-outcome" : failureStatus(err),
    );
  }
}
