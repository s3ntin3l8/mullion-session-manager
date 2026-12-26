// The task-row side of git-task-worktree.ts (#4379): before an agent is started
// in an EXISTING task worktree, check it on the worker's host and repair it.
// A session of the task still running in a broken folder is ended first.
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { sessions, tasks, type projects } from "../db/schema.js";
import { sameHostPath } from "./git-task-worktree.js";
import { checkHostTaskWorktree, repairHostTaskWorktree } from "./host-git.js";
import { deriveTaskBranchName } from "./git-worktree.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { isHostTransientError } from "./remote-host-errors.js";
import { parseHostCwds, projectCwdOnHost } from "./placement.js";
import { resolveBackend } from "./session-backend.js";
import { closeCheckoutBrowsers, closeSessionBrowserBindings } from "./session-browsers.js";
import { resolveSessionHostId, resolveTaskWorkerHost } from "./session-live-info.js";
import { getStoredSettings } from "./settings.js";
import { refreshSessionUsage } from "./task-usage.js";

type TaskRow = typeof tasks.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

export type EnsuredWorktree =
  /** Start the agent. `repaired` when the folder had to be put back,
   * `unchecked` when the host is too old to say. */
  | { outcome: "ready"; repaired: boolean; movedTo?: string; unchecked?: boolean }
  /** The host could not say, or the folder is still in use: do not start, try
   * again later. */
  | { outcome: "unknown"; detail: string; inUse?: boolean }
  /** Do not start. `note` is for a human: the folder and what went wrong.
   * `inUse`: it was held past `IN_USE_PARK_AFTER_MS`. */
  | { outcome: "failed"; note: string; inUse?: boolean };

/** Hosts already reported as too old for the routes, so it is logged once each. */
const unsupportedHosts = new Set<string>();

/** A folder that stays in use this long is a human's (#4643). */
export const IN_USE_PARK_AFTER_MS = 30 * 60_000;

/** When each task's folder was first found in use. Kept past the limit, so
 * every later caller parks too, until the folder answers otherwise. */
const inUseSince = new Map<number, number>();

/** One check-and-repair per task at a time: a second start must not end the
 * session the first one has just put into the repaired folder. */
const inFlight = new Map<number, Promise<unknown>>();

export function ensureTaskWorktree(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  logContext: string,
  opts: { worktreePath?: string | null; fromOrigin?: boolean; hostId?: string } = {},
): Promise<EnsuredWorktree> {
  const run = async () => {
    const result = await ensure(app, task, project, logContext, opts);
    // A host that could not answer says nothing about the folder.
    if (result.outcome === "ready" || (result.outcome === "failed" && !result.inUse)) {
      inUseSince.delete(task.id);
    }
    return result;
  };
  const previous = inFlight.get(task.id) ?? Promise.resolve();
  const result = previous.then(run, run);
  inFlight.set(task.id, result);
  const done = () => {
    if (inFlight.get(task.id) === result) inFlight.delete(task.id);
  };
  void result.then(done, done);
  return result;
}

const NOTE_START = "The task's worktree ";
const NOTE_UNUSABLE = " cannot be used: ";

/** Is `note` the one written for a worktree that cannot be used? */
export function isUnusableWorktreeNote(note: string | null): boolean {
  return !!note?.startsWith(NOTE_START) && note.includes(NOTE_UNUSABLE);
}

/** What a human is told when the worktree cannot be used. */
function brokenNote(worktreePath: string, detail: string, movedTo?: string): string {
  const moved = movedTo ? ` Its files were moved to ${movedTo}.` : "";
  return `${NOTE_START}${worktreePath}${NOTE_UNUSABLE}${detail}.${moved} Fix that, then use Send back or Retry.`;
}

async function ensure(
  app: FastifyInstance,
  task: TaskRow,
  project: ProjectRow,
  logContext: string,
  opts: { worktreePath?: string | null; fromOrigin?: boolean; hostId?: string },
): Promise<EnsuredWorktree> {
  const worktreePath = opts.worktreePath ?? task.worktreePath;
  const ready: EnsuredWorktree = { outcome: "ready", repaired: false };
  if (!worktreePath) return ready;
  const hostId = opts.hostId ?? resolveTaskWorkerHost(app, task);
  const cwd = projectCwdOnHost(project, hostId, parseHostCwds(project.hostCwds));
  const checked = await checkHostTaskWorktree(app, hostId, worktreePath, cwd ?? undefined);
  if (!checked.ok) {
    if (checked.reason !== "unsupported") return { outcome: "unknown", detail: checked.detail };
    if (!unsupportedHosts.has(hostId)) {
      unsupportedHosts.add(hostId);
      app.log.warn({ hostId }, `task worktree check skipped: ${checked.detail}`);
    }
    return { ...ready, unchecked: true };
  }
  const state = checked.value;
  if (state.state === "usable") return ready;
  if (state.state === "no-repository") return { ...ready, unchecked: true };
  if (state.state === "unknown") return { outcome: "unknown", detail: state.detail };
  if (cwd === null) {
    return {
      outcome: "failed",
      note: brokenNote(worktreePath, "the worker's host has no path for this project"),
    };
  }
  // A missing folder is ordinary (approve removes it); anything else is not.
  app.log[state.content === "missing" ? "info" : "warn"](
    { taskId: task.id, hostId, worktreePath, content: state.content },
    `${logContext}: the task's worktree is broken, repairing it`,
  );
  const stuck = await endSessionsIn(app, task, hostId, worktreePath, logContext);
  if (stuck !== null) {
    const detail = `session ${stuck.sessionId} still runs in it and could not be ended`;
    // A host that is busy, updating or gone for now is not a human's problem.
    return stuck.transient
      ? { outcome: "unknown", detail }
      : { outcome: "failed", note: brokenNote(worktreePath, detail) };
  }
  const repaired = await repairHostTaskWorktree(app, hostId, {
    cwd,
    worktreePath,
    branchName: task.branchName ?? deriveTaskBranchName(task),
    fromOrigin: opts.fromOrigin,
    unsigned: !getStoredSettings(app.db).taskMaster.signCommits,
  });
  if (!repaired.ok) return { outcome: "unknown", detail: repaired.detail };
  const result = repaired.value;
  if (result.outcome === "unknown") {
    if (!result.inUse) return { outcome: "unknown", detail: result.detail };
    const since = inUseSince.get(task.id) ?? Date.now();
    inUseSince.set(task.id, since);
    if (Date.now() - since < IN_USE_PARK_AFTER_MS) {
      return { outcome: "unknown", detail: result.detail, inUse: true };
    }
    return { outcome: "failed", note: brokenNote(worktreePath, result.detail), inUse: true };
  }
  if (result.movedTo) {
    app.log.warn(
      { taskId: task.id, worktreePath, movedTo: result.movedTo },
      `${logContext}: renamed the broken worktree folder aside`,
    );
    await closeCheckoutBrowsers(app, project.id, hostId, worktreePath);
  }
  if (result.outcome === "failed") {
    app.log.warn(
      { taskId: task.id, worktreePath, detail: result.detail },
      `${logContext}: could not repair the task's worktree`,
    );
    return { outcome: "failed", note: brokenNote(worktreePath, result.detail, result.movedTo) };
  }
  return { outcome: "ready", repaired: true, movedTo: result.movedTo };
}

/** The primary cannot resolve a remote host's symlinks, so there the task's own
 * folder under `.mullion-worktrees/` identifies it, whatever leads to it. */
function sameWorktree(hostId: string, a: string, b: string): boolean {
  if (hostId === LOCAL_HOST_ID) return sameHostPath(a, b);
  const tail = (p: string) => {
    const end = p
      .split(/[\\/]+/)
      .filter(Boolean)
      .slice(-2)
      .join("/");
    return /^[A-Za-z]:/.test(p) ? end.toLowerCase() : end;
  };
  return tail(a) === tail(b);
}

/** Ends every running session of the task whose cwd is `worktreePath`. Returns
 * the one that could not be ended, else null. */
async function endSessionsIn(
  app: FastifyInstance,
  task: TaskRow,
  hostId: string,
  worktreePath: string,
  logContext: string,
): Promise<{ sessionId: number; transient: boolean } | null> {
  const running = app.db
    .select()
    .from(sessions)
    .where(eq(sessions.status, "active"))
    .all()
    .filter(
      (s) =>
        (s.taskId === task.id || s.id === task.sessionId || s.id === task.reviewSessionId) &&
        s.cwd !== null &&
        resolveSessionHostId(app, s) === hostId &&
        sameWorktree(hostId, s.cwd, worktreePath),
    );
  for (const session of running) {
    // "killed" before the await, as the re-seed does (#973): the session
    // reconciler must not read the stop as the agent dying.
    const claimed = app.db
      .update(sessions)
      .set({ status: "killed" })
      .where(and(eq(sessions.id, session.id), eq(sessions.status, "active")))
      .run();
    if (claimed.changes === 0) continue;
    await refreshSessionUsage(app, session.id);
    try {
      await resolveBackend(app, resolveSessionHostId(app, session)).terminate(String(session.id));
      closeSessionBrowserBindings(app, session.id);
    } catch (err) {
      app.db
        .update(sessions)
        .set({ status: "active" })
        .where(and(eq(sessions.id, session.id), eq(sessions.status, "killed")))
        .run();
      app.log.warn(
        { err, taskId: task.id, sessionId: session.id },
        `${logContext}: could not end the session in the broken worktree`,
      );
      return { sessionId: session.id, transient: isHostTransientError(err) };
    }
    app.db
      .update(tasks)
      .set({
        reviewSessionId: null,
        reviewSeedDelivered: null,
        reviewSpawnClaimedAt: null,
        reviewProviderLimitedSessionId: null,
      })
      .where(and(eq(tasks.id, task.id), eq(tasks.reviewSessionId, session.id)))
      .run();
  }
  return null;
}
