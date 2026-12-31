// Removes the worktrees finished tasks left behind, on every host a project has
// a path on. The steady-state cleanup (task-cleanup.ts) tries once, when a task
// ends: it is refused for a dirty tree and fails on a host that is offline or
// slow. This is what tries again (issue #283, remote hosts #484, mapped hosts
// #2220). Runs on the primary, which alone has the task rows; every filesystem
// step goes through the owning host's SessionBackend.
//
// Paths that come from a host are only ever compared as strings or handed back
// to that host: the primary's own path.resolve would turn `D:\x` into a
// relative path.
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { and, eq, gt, inArray, isNotNull, or } from "drizzle-orm";
import { projects, tasks } from "../db/schema.js";
import { LOCAL_HOST_ID } from "../shared/constants.js";
import { pruneCheckouts } from "./checkout-removal.js";
import { claimHostStep, isHostHeld, withHostSteps } from "./host-holds.js";
import { getHostRow } from "./host-registry.js";
import { parseHostCwds, projectCwdOnHost } from "./placement.js";
import { HostRequestError } from "./remote-host-client.js";
import { isHostTransientError } from "./remote-host-errors.js";
import { resolveBackend } from "./session-backend.js";
import { REBASE_ATTEMPT_STALE_MS } from "./task-auto-rebase.js";
import { ACTIVE_TASK_STATUSES } from "./task-state.js";
import { isTaskWorktreeTaken, whileSweepRemoves } from "./task-worktree-busy.js";
import { sessionsUsingWorktree, type DeadHistoryHint } from "./worktree-usage.js";

/** A project's checkout on one host. */
export interface ProjectCheckout {
  projectId: number;
  projectName: string;
  hostId: string;
  cwd: string;
}

/** A folder left in place, and why. */
interface Kept {
  path: string;
  reason: string;
}

/** The task id in a task worktree's folder name. `win32.basename` splits on
 * both separators, so it reads a path from any host. */
export function taskIdOfFolder(dir: string): number | null {
  const match = /^mullion-task-(\d+)(?:-|$)/.exec(path.win32.basename(dir));
  return match ? Number(match[1]) : null;
}

/** Whether a task still needs this folder: by the id in its name, because a
 * task placed on another host has the project's own path on its row until its
 * dispatch finishes, and by the recorded path. */
export function stillNeeded(app: FastifyInstance, dir: string, taskId: number | null): boolean {
  const owner =
    taskId === null
      ? eq(tasks.worktreePath, dir)
      : or(eq(tasks.id, taskId), eq(tasks.worktreePath, dir));
  return (
    app.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          owner,
          or(
            inArray(tasks.status, [...ACTIVE_TASK_STATUSES]),
            // #4523 — the folder may hold the only reference to a commit a
            // person has been asked to recover from it.
            eq(tasks.needsHumanReason, "off-branch"),
            // #4217 — work that continues (a retry, a rate-limit park) keeps
            // its worktree while it waits.
            and(inArray(tasks.status, ["ready", "backlog"]), eq(tasks.resumeQueued, true)),
            // #758 — a `done` task inside its auto-rebase window has a worktree
            // again. A worker still busy after the window, with the attempts
            // spent, is only protected by the session check.
            and(
              eq(tasks.status, "done"),
              isNotNull(tasks.rebaseStartedAt),
              gt(tasks.rebaseStartedAt, new Date(Date.now() - REBASE_ATTEMPT_STALE_MS)),
            ),
          ),
        ),
      )
      .limit(1)
      .all().length > 0
  );
}

/** A removal that was cut off may only be finished for a task whose work is
 * merged; the host then checks that nothing but deletions is left. */
function isMergedTask(app: FastifyInstance, projectId: number, taskId: number | null): boolean {
  if (taskId === null) return false;
  return (
    app.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.id, taskId),
          eq(tasks.projectId, projectId),
          eq(tasks.status, "done"),
          isNotNull(tasks.mergedAt),
        ),
      )
      .all().length > 0
  );
}

/** Every checkout of every project, by host: its own host, and each
 * registered host the project is mapped to. */
export function checkoutsByHost(app: FastifyInstance): Map<string, ProjectCheckout[]> {
  const byHost = new Map<string, ProjectCheckout[]>();
  const rows = app.db
    .select({
      id: projects.id,
      name: projects.name,
      cwd: projects.cwd,
      hostId: projects.hostId,
      hostCwds: projects.hostCwds,
    })
    .from(projects)
    .all();
  for (const row of rows) {
    const project = { cwd: row.cwd, hostId: row.hostId || LOCAL_HOST_ID };
    const hostCwds = parseHostCwds(row.hostCwds);
    for (const hostId of new Set([project.hostId, ...Object.keys(hostCwds)])) {
      const registered = hostId === LOCAL_HOST_ID || getHostRow(app, hostId) !== undefined;
      if (hostId !== project.hostId && !registered) continue;
      const cwd = projectCwdOnHost(project, hostId, hostCwds);
      if (cwd === null) continue;
      const group = byHost.get(hostId) ?? [];
      group.push({ projectId: row.id, projectName: row.name, hostId, cwd });
      byHost.set(hostId, group);
    }
  }
  return byHost;
}

/** Removes one folder unless something still wants it. Returns why it was kept,
 * or null when it is gone. */
async function removeFolder(
  app: FastifyInstance,
  checkout: ProjectCheckout,
  dir: string,
  deadHistory: DeadHistoryHint,
): Promise<string | null> {
  const taskId = taskIdOfFolder(dir);
  const wanted = (): boolean =>
    (taskId !== null && isTaskWorktreeTaken(taskId)) || stillNeeded(app, dir, taskId);
  if (wanted()) return "task";

  const remove = async (): Promise<string | null> => {
    try {
      const usage = await sessionsUsingWorktree(
        app,
        dir,
        checkout.hostId,
        undefined,
        false,
        // The batched history probe is for local paths. A remote check keeps
        // the request timeouts: a slow host must not be given up on early.
        checkout.hostId === LOCAL_HOST_ID ? { remoteTimeoutMs: 0, deadHistory } : undefined,
      );
      if (usage.active.length + usage.alive.length + usage.unknown.length > 0) return "session";
    } catch (err) {
      app.log.debug({ err, path: dir }, "task worktree sweep: session check failed");
      return "session-check-failed";
    }
    // The check above yields; a task may have taken the folder meanwhile.
    if (wanted()) return "task";
    return withHostSteps(async () => {
      if (!claimHostStep(checkout.hostId, "removing a finished task's worktree")) {
        return "host-updating";
      }
      const result = await pruneCheckouts(
        app,
        checkout,
        [dir],
        isMergedTask(app, checkout.projectId, taskId) ? [dir] : undefined,
      );
      return result.skipped[0]?.reason ?? null;
    });
  };
  return taskId === null ? remove() : whileSweepRemoves(taskId, remove);
}

async function sweepCheckout(
  app: FastifyInstance,
  checkout: ProjectCheckout,
  deadHistory: DeadHistoryHint,
): Promise<{ removed: string[]; kept: Kept[] }> {
  const dirs = await resolveBackend(app, checkout.hostId).listTaskWorktreeDirs(checkout.cwd);
  const removed: string[] = [];
  const kept: Kept[] = [];
  for (const dir of dirs) {
    const reason = await removeFolder(app, checkout, dir, deadHistory);
    if (reason === null) removed.push(dir);
    else kept.push({ path: dir, reason });
  }
  return { removed, kept };
}

/** Builds the sweep. One pass at a time; it remembers what each checkout kept,
 * so an unchanged leftover is not logged at info on every pass. */
export function createTaskWorktreeSweep(app: FastifyInstance): () => Promise<void> {
  const lastKept = new Map<string, string>();
  let running = false;

  async function sweepHost(hostId: string, checkouts: ProjectCheckout[]): Promise<void> {
    const deadHistory: DeadHistoryHint = { ids: new Set(), initialized: false };
    for (const checkout of checkouts) {
      if (isHostHeld(hostId)) return;
      const context = { projectId: checkout.projectId, hostId };
      try {
        const { removed, kept } = await sweepCheckout(app, checkout, deadHistory);
        const key = `${checkout.projectId}:${hostId}`;
        const signature = JSON.stringify(kept.map((k) => [k.path, k.reason]).sort());
        const changed = signature !== (lastKept.get(key) ?? "[]");
        lastKept.set(key, signature);
        const level = removed.length > 0 || changed ? "info" : "debug";
        app.log[level]({ ...context, removed, kept }, "task worktree sweep");
      } catch (err) {
        // An unreachable or busy host, or a 404 (an agent too old for these
        // routes), is true for every project on it. Anything else, another
        // 4xx included, is this project's own problem.
        if (
          isHostTransientError(err) ||
          (err instanceof HostRequestError && err.statusCode === 404)
        ) {
          app.log.warn(
            { err, ...context },
            "task worktree sweep failed — skipping the rest of this host's projects",
          );
          return;
        }
        app.log.warn({ err, ...context }, "task worktree sweep failed for this project");
      }
    }
  }

  return async () => {
    if (running) return;
    running = true;
    try {
      await Promise.all(
        [...checkoutsByHost(app)].map(([hostId, checkouts]) => sweepHost(hostId, checkouts)),
      );
    } finally {
      running = false;
    }
  };
}
