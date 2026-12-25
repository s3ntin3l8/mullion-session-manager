// Issue #4152 — settles a targeted handoff to exactly one of: a confirmed
// session and its checkout, or no session row, worktree or branch from the
// attempt. A `session_handoffs` row is written before anything is sent to the
// target and deleted once that holds, so a disconnect or a restart leaves a
// record to retry from. Every step here is safe to repeat.
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { projects, sessionHandoffs, sessions } from "../db/schema.js";
import { forceRemoveCheckout } from "./checkout-removal.js";
import { LOCAL_HOST_ID, getHostRow } from "./host-registry.js";
import { HostRequestError } from "./remote-host-errors.js";
import {
  findImportedWorktree,
  WORKTREE_EXPORT_TIMEOUT_MS,
  WORKTREE_IMPORT_TIMEOUT_MS,
} from "./git-worktree-transfer.js";
import { resolveBackend } from "./session-backend.js";
import { untrackSessionGithubAuth } from "./session-github-auth.js";
import { clearRunningSetup, startSetupRecipe } from "./setup-recipe.js";

/** How long an import whose response was lost may still be running. */
export const IMPORT_SETTLE_MS = WORKTREE_IMPORT_TIMEOUT_MS;
/** How long a spawn whose response was lost is given to show up. */
export const SPAWN_SETTLE_MS = 5 * 60_000;

type HandoffRow = typeof sessionHandoffs.$inferSelect;

// Records a request or a recovery pass in this process is working on. Empty
// after a restart, which is what makes every leftover record recoverable. Keyed
// by the record's unique id: `app` differs between Fastify plugin scopes.
const busy = new Set<string>();

function update(app: FastifyInstance, id: string, set: Partial<HandoffRow>): void {
  app.db.update(sessionHandoffs).set(set).where(eq(sessionHandoffs.id, id)).run();
}

function forget(app: FastifyInstance, id: string): void {
  app.db.delete(sessionHandoffs).where(eq(sessionHandoffs.id, id)).run();
}

/** Records the attempt before anything is sent; the caller holds it until `releaseHandoff`. */
export function beginHandoff(
  app: FastifyInstance,
  input: { sourceSessionId: number; projectId: number; hostId: string; repoCwd: string },
): { id: string; branch: string } {
  const { sourceSessionId, ...target } = input;
  const id = `handoff-${sourceSessionId}-${randomUUID()}`;
  const branch = `mullion/${id}`;
  const settleAt = Date.now() + WORKTREE_EXPORT_TIMEOUT_MS + IMPORT_SETTLE_MS;
  // Where the import will put it, for a cleanup that cannot list the repository.
  const worktreePath = `${target.repoCwd}/.mullion-worktrees/${id}`;
  app.db
    .insert(sessionHandoffs)
    .values({ id, branch, worktreePath, settleAt, ...target })
    .run();
  busy.add(id);
  return { id, branch };
}

export function releaseHandoff(id: string): void {
  busy.delete(id);
}

/**
 * The repository holding `cwd`, listed from it or from the nearest parent still
 * there. `root` is the repository root, or the directory that listed it when
 * the agent's project roots stop below the root. Null when none is reachable.
 */
async function findRepository(app: FastifyInstance, hostId: string, cwd: string) {
  const paths = /^([A-Za-z]:|\\\\)/.test(cwd) ? path.win32 : path.posix;
  // The agent refuses paths outside its project roots. A connection failure
  // still propagates, to retry.
  const list = async (dir: string) => {
    try {
      const listed = await resolveBackend(app, hostId).listWorktrees(dir, {
        fromSubdirectory: true,
      });
      return { listed };
    } catch (err) {
      if (err instanceof HostRequestError) return "refused" as const;
      throw err;
    }
  };
  for (let dir = cwd; ; dir = paths.dirname(dir)) {
    const found = await list(dir);
    // Nothing at or above a refused directory is reachable either.
    if (found === "refused") return null;
    if (found.listed !== null) {
      const main = found.listed.find((w) => w.isMain)?.path ?? dir;
      // The root survives the project directory, so it is preferred.
      const root = main !== dir && (await list(main)) === "refused" ? dir : main;
      return { root, worktrees: found.listed };
    }
    if (paths.dirname(dir) === dir) return null;
  }
}

/**
 * Replaces the record's project path with its repository root where the agent
 * allows it, while the repository is known to be there: the root still finds a
 * branch after the project directory is gone. Throws when there is none. Called
 * before the import is sent, so `not-a-repo` at a record with anything to clean
 * up means the repository is gone.
 */
export async function recordHandoffRepository(app: FastifyInstance, id: string): Promise<void> {
  const [row] = app.db.select().from(sessionHandoffs).where(eq(sessionHandoffs.id, id)).all();
  const found = await findRepository(app, row.hostId, row.repoCwd);
  if (!found) throw new Error("No git repository found at the target project path");
  update(app, id, { repoCwd: found.root });
}

/** The import answered: nothing is in flight until the spawn is sent. */
export function recordHandoffImport(
  app: FastifyInstance,
  id: string,
  created: { worktreePath: string; branch: string },
): void {
  update(app, id, { ...created, settleAt: Date.now() });
}

/** How long from now a request sent to the target may still take effect. */
export function setHandoffSettle(app: FastifyInstance, id: string, ms: number): void {
  update(app, id, { settleAt: Date.now() + ms });
}

/** Drops the record of an attempt that succeeded, or never touched the target. */
export function completeHandoff(app: FastifyInstance, id: string): void {
  forget(app, id);
}

/** Session ids this module owns: the exit reconciler must leave them alone. */
export function unsettledHandoffSessionIds(app: FastifyInstance): Set<number> {
  const rows = app.db.select({ sessionId: sessionHandoffs.sessionId }).from(sessionHandoffs).all();
  return new Set(rows.flatMap((r) => (r.sessionId === null ? [] : [r.sessionId])));
}

function hostGone(app: FastifyInstance, hostId: string): boolean {
  return hostId !== LOCAL_HOST_ID && getHostRow(app, hostId) === undefined;
}

/** Removes the attempt's scope, checkout and branch. False when any of it may remain. */
async function removeTargetResources(app: FastifyInstance, row: HandoffRow): Promise<boolean> {
  // Resolved per step: a remote backend can throw synchronously, and one
  // failing step must not skip the rest.
  const backend = () => resolveBackend(app, row.hostId);
  const log = (err: unknown, step: string) =>
    app.log.warn({ err, handoffId: row.id, hostId: row.hostId }, `handoff cleanup: ${step} failed`);
  let clean = true;
  if (row.sessionId !== null) {
    untrackSessionGithubAuth(String(row.sessionId));
    try {
      await backend().terminate(String(row.sessionId));
    } catch (err) {
      clean = false;
      log(err, "terminate");
    }
  }
  let listed = false;
  let repoRoot = row.repoCwd;
  // The branch the import actually created: a collision suffixes it.
  let branch = row.branch;
  try {
    const found = await findRepository(app, row.hostId, row.repoCwd);
    listed = found !== null;
    const worktrees = found?.worktrees ?? [];
    if (found && found.root !== repoRoot) {
      repoRoot = found.root;
      update(app, row.id, { repoCwd: repoRoot });
    }
    const imported =
      findImportedWorktree(worktrees, row.id) ??
      worktrees.find((w) => !w.isMain && w.path === row.worktreePath);
    // Remembered, so a later pass that finds the checkout gone still deletes
    // the branch the import made and not the one a collision made it skip.
    if (imported?.branch && imported.branch !== branch) {
      branch = imported.branch;
      update(app, row.id, { branch });
    }
    if (imported) {
      const removed = await forceRemoveCheckout(
        app,
        row.projectId,
        row.hostId,
        imported.path,
        repoRoot,
      );
      if (!removed) clean = false;
    }
  } catch (err) {
    clean = false;
    log(err, "worktree removal");
  }
  try {
    const result = await backend().deleteBranch(repoRoot, branch, {
      force: true,
      fromSubdirectory: true,
    });
    // An unreadable worktree list proves nothing unless the whole repository
    // is gone, and the branch with it.
    const gone = listed
      ? result.deleted || result.reason === "no-such-branch"
      : !result.deleted && result.reason === "not-a-repo";
    if (!gone) clean = false;
  } catch (err) {
    clean = false;
    log(err, "branch delete");
  }
  return clean;
}

/**
 * Gives the attempt up: removes what it owns and its session row, and keeps
 * the record until a pass after `settleAt` finds everything gone. Never throws.
 */
export async function abortHandoff(app: FastifyInstance, id: string): Promise<void> {
  try {
    const [row] = app.db.select().from(sessionHandoffs).where(eq(sessionHandoffs.id, id)).all();
    if (!row) return;
    update(app, id, { state: "aborting" });
    // Judged before the cleanup, which must itself start after the deadline.
    const settled = Date.now() >= row.settleAt;
    // A removed host cannot be reached again, so there is nothing to retry.
    const unreachableForGood = hostGone(app, row.hostId);
    if (unreachableForGood) {
      app.log.warn({ handoffId: id, hostId: row.hostId }, "handoff cleanup: the host was removed");
    }
    const clean = unreachableForGood || (await removeTargetResources(app, row));
    // The row goes even when the target could not be cleaned: the record keeps
    // the id, and ids are never reused.
    if (row.sessionId !== null) {
      app.db.delete(sessions).where(eq(sessions.id, row.sessionId)).run();
    }
    if (clean && (settled || unreachableForGood)) forget(app, id);
  } catch (err) {
    app.log.warn({ err, handoffId: id }, "handoff cleanup failed, will retry");
  }
}

/**
 * A launch whose response was lost: it started, with its seed, if it is alive,
 * or if its host still tracks it after it ended.
 */
async function settleLaunch(app: FastifyInstance, row: HandoffRow, sessionId: number) {
  const key = String(sessionId);
  try {
    const backend = resolveBackend(app, row.hostId);
    const liveness = (await backend.liveness([key]))[key];
    if (liveness === "alive") return confirm(app, row, sessionId);
    if (liveness !== "dead" || Date.now() < row.settleAt) return;
    // A host drops a session whose spawn failed, so one it still tracks once
    // no spawn can be in flight did start, and its checkout may hold work.
    const tracked = (await backend.liveStatus([key], 0, undefined, { fresh: true }))[key];
    if (tracked) return confirm(app, row, sessionId);
  } catch (err) {
    app.log.debug({ err, handoffId: row.id }, "handoff recovery: the host is unavailable");
    return;
  }
  await abortHandoff(app, row.id);
}

function confirm(app: FastifyInstance, row: HandoffRow, sessionId: number): void {
  forget(app, row.id);
  const [session] = app.db.select().from(sessions).where(eq(sessions.id, sessionId)).all();
  const [project] = app.db.select().from(projects).where(eq(projects.id, row.projectId)).all();
  app.log.info({ handoffId: row.id, sessionId }, "handoff recovery: the session launched");
  // The create returned before this ran (session-lifecycle.ts).
  if (session?.status === "active" && session.cwd && project?.setupRecipe?.trim()) {
    startSetupRecipe(app, project, { id: sessionId, hostId: row.hostId, cwd: session.cwd });
  } else {
    // The create marked the row `running` before the spawn (#4359).
    clearRunningSetup(app, sessionId, row.projectId);
  }
}

/** One pass over every record no request is working on. Never throws. */
export async function reconcileHandoffs(app: FastifyInstance): Promise<void> {
  const rows = app.db.select().from(sessionHandoffs).all();
  await Promise.all(
    rows.map(async (row) => {
      if (busy.has(row.id)) return;
      busy.add(row.id);
      try {
        const { sessionId } = row;
        const launched =
          row.state === "pending" &&
          sessionId !== null &&
          !hostGone(app, row.hostId) &&
          app.db.select().from(sessions).where(eq(sessions.id, sessionId)).all().length > 0;
        if (launched) await settleLaunch(app, row, sessionId);
        else await abortHandoff(app, row.id);
      } catch (err) {
        app.log.warn({ err, handoffId: row.id }, "handoff recovery failed, will retry");
      } finally {
        busy.delete(row.id);
      }
    }),
  );
}
