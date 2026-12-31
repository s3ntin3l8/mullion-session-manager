import type { FastifyInstance } from "fastify";
import { eq, inArray } from "drizzle-orm";
import { projects, sessions, taskParts, tasks } from "../db/schema.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { resolveSessionHostId } from "./session-live-info.js";
import { sessionCwdOnHost } from "./session-host.js";
import { decideSessionGithubRole } from "./session-github-role.js";
import { replayDroppedCodexStop } from "./codex-stop-replay.js";
import { replayDroppedClaudeStop } from "./claude-stop-replay.js";
import type { SessionInfo } from "./pty-manager.js";

export interface AttachSessionParams {
  id: string;
  cwd: string;
  command: string;
  cols: number;
  rows: number;
  // Issue #822 — see sessions.env's own doc comment (schema.ts). Needed
  // here, not just at spawn time: the Session built on a reattach keeps what
  // it is handed. getOrCreate() is a no-op on an already-live session, so this
  // never touches an already-running session's env.
  env?: Record<string, string>;
  /** See CreateSessionOptions.background. */
  background?: boolean;
  /** See CreateSessionOptions.githubAuthMode. */
  githubAuthMode?: "task";
}

type SessionRow = typeof sessions.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

function envFromRow(
  raw: string,
  sessionId: number,
  log: FastifyInstance["log"],
): { env?: Record<string, string> } {
  const env = parseSessionEnv(raw, sessionId, log);
  return env ? { env } : {};
}

function parseSessionEnv(
  raw: string,
  sessionId: number,
  log: FastifyInstance["log"],
): Record<string, string> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, string>;
    }
  } catch {
    // fall through to the warning below
  }
  log.warn({ sessionId }, "ignoring corrupt sessions.env");
  return undefined;
}

/** Whether a row's launches get the background CPU and IO limits. */
export function runsInBackground(row: SessionRow): boolean {
  return row.background || row.parentSessionId !== null;
}

/**
 * What `PtyManager.getOrCreate` needs to attach to (or re-bootstrap) a local
 * session, read straight off its DB row. Shared by the terminal attach path
 * and `adoptSurvivingSession` so the two cannot drift.
 */
export function attachParamsFromRow(
  app: FastifyInstance,
  row: SessionRow,
  project: ProjectRow,
  { cols, rows }: { cols: number; rows: number },
): AttachSessionParams {
  const cwd = sessionCwdOnHost(app, row, project);
  if (cwd === null) {
    // No path for the session's host: fall back to the project's own, which a
    // remote agent will reject — say so rather than fail opaquely there.
    app.log.warn(
      { sessionId: row.id, projectId: project.id },
      "session's project has no path on the session's host; attaching with the project's own path",
    );
  }
  return {
    id: String(row.id),
    cwd: cwd ?? project.cwd,
    command: row.command,
    cols,
    rows,
    // A relaunch of a child, or of its replacement, keeps its constraints.
    ...(runsInBackground(row) ? { background: true } : {}),
    // #4628 — a relaunch must not fall back to the host's own GitHub login.
    ...(decideSessionGithubRole(app, row) !== "manual" ? { githubAuthMode: "task" as const } : {}),
    // Issue #822 — row.env is the only source for it (no access to the
    // original create-time opts), same "read straight off the row" posture
    // as cwd/command above.
    ...(row.env !== null ? envFromRow(row.env, row.id, app.log) : {}),
  };
}

export type AdoptOutcome =
  /** Already tracked with a live PTY — nothing to do. */
  | "live"
  /** Its scope was alive and PtyManager now tracks it again. */
  | "adopted"
  /** No such active local session, or its scope is gone. A dead session is never respawned. */
  | "not-running"
  /** The scope's liveness could not be verified (or the reattach did not settle): retry. */
  | "unverifiable";

/** How long adoption waits for the reattach to settle. */
const ADOPT_SETTLE_TIMEOUT_MS = 5000;

/** Size used only when the session never recorded one (a state file from before
 * #2271): dtach applies the attaching client's size to the master, so this is a
 * guess that resizes the program until a real client attaches. */
const FALLBACK_SIZE = { cols: 80, rows: 24 };

const inFlight = new WeakMap<FastifyInstance, Map<string, Promise<AdoptOutcome>>>();

/**
 * Issue #2271 — a session survives a Mullion restart (its dtach master lives
 * in a transient systemd scope), but `PtyManager` only tracks it again when
 * something attaches. Control-socket ops that need a live PTY call this first
 * so a healthy session is not reported "not running" until a dashboard
 * client happens to attach.
 *
 * `PtyManager.getOrCreate` re-bootstraps a fresh program when the dtach
 * socket probes dead, so the scope is checked FIRST and only an `"alive"`
 * answer adopts: a dead session is never respawned, and `"unknown"` is
 * never folded into "dead" (same rule as every other caller of
 * `isMasterAliveState`).
 *
 * Local sessions only — a remote host's agent keeps its own PtyManager.
 * Concurrent calls for one id share a single adoption.
 */
export function adoptSurvivingSession(app: FastifyInstance, id: string): Promise<AdoptOutcome> {
  const pending = inFlight.get(app) ?? new Map<string, Promise<AdoptOutcome>>();
  inFlight.set(app, pending);
  const existing = pending.get(id);
  if (existing) return existing;
  const run = adopt(app, id).finally(() => pending.delete(id));
  pending.set(id, run);
  return run;
}

async function adopt(app: FastifyInstance, id: string): Promise<AdoptOutcome> {
  if (app.pty.get(id)?.isAlive) return "live";

  const sessionId = Number(id);
  if (!Number.isInteger(sessionId)) return "not-running";
  const [row] = app.db.select().from(sessions).where(eq(sessions.id, sessionId)).all();
  if (!row || row.status !== "active") return "not-running";
  if (resolveSessionHostId(app, row) !== LOCAL_HOST_ID) return "not-running";
  const [project] = app.db.select().from(projects).where(eq(projects.id, row.projectId)).all();
  if (!project) return "not-running";

  const liveness = await app.pty.isMasterAliveState(id);
  if (liveness === "dead") return "not-running";
  if (liveness !== "alive") return "unverifiable";

  // A terminal attach may have won the race while liveness was being read.
  if (app.pty.get(id)?.isAlive) return "live";

  // Reattach at the size the session already has: dtach gives the attaching
  // client's window size to the master, so a guessed one would reflow it.
  const session = app.pty.getOrCreate(
    attachParamsFromRow(app, row, project, app.pty.storedPtySize(id) ?? FALLBACK_SIZE),
  );

  // spawnOutcome() is the attach attempt's own result: a failure that throws
  // rejects with its real cause instead of reading as a retryable
  // "unverifiable" forever. The session's cwd may be gone by now; the attach
  // client does not start in it.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ADOPT_SETTLE_TIMEOUT_MS);
  });
  try {
    const settled = await Promise.race([
      session.spawnOutcome().then(() => "settled" as const),
      timedOut,
    ]);
    if (settled === "timeout") return "unverifiable";
  } finally {
    clearTimeout(timer);
  }
  if (!app.pty.get(id)?.isAlive) return "unverifiable";
  // #2939 — a Stop rejected before this attach is still in the rollout.
  await replayDroppedCodexStop(app, id).catch((err) => {
    app.log.warn({ err, sessionId: id }, "codex stop replay after adoption failed");
  });
  // #4373 — the same for Claude Code, from the session's transcript.
  await replayDroppedClaudeStop(app, id).catch((err) => {
    app.log.warn({ err, sessionId: id }, "claude stop replay after adoption failed");
  });
  return "adopted";
}

/** Task statuses whose sessions are headless: nothing opens their terminal.
 * Boot adoption and the reconciler loops share this set, so a status added
 * later cannot be reconciled and then missed at the next restart. */
export const TASK_WORKER_STATUSES = ["claimed", "in_progress"] as const;
export const TASK_REVIEW_STATUS = "reviewing" as const;
export const TASK_SESSION_STATUSES = [...TASK_WORKER_STATUSES, TASK_REVIEW_STATUS] as const;

/** How many surviving sessions boot adoption attaches at once. Each one is a
 * systemctl listing plus a dtach attach racing a 5s settle. */
const ADOPT_BOOT_CONCURRENCY = 4;

/**
 * Issue #2929 — after a restart `PtyManager`'s map is empty. A browser
 * re-attaches a session someone opens; a Task Master worker (and its review
 * session) has no browser, so its Stop hook is rejected and the reconciler
 * never sees "finished". Adopt those active local sessions at boot.
 * `adoptSurvivingSession` already refuses a non-local, non-active, or dead
 * scope, and never respawns one.
 *
 * #4920 — the same for the part children of a running feature build: their
 * turn end is what wakes the orchestrator.
 */
export async function adoptActiveTaskSessions(app: FastifyInstance): Promise<void> {
  const rows = app.db
    .select({ sessionId: tasks.sessionId, reviewSessionId: tasks.reviewSessionId })
    .from(tasks)
    .where(inArray(tasks.status, [...TASK_SESSION_STATUSES]))
    .all();
  const children = app.db
    .select({ sessionId: taskParts.sessionId })
    .from(taskParts)
    .innerJoin(tasks, eq(taskParts.taskId, tasks.id))
    .where(inArray(tasks.status, [...TASK_SESSION_STATUSES]))
    .all()
    .map((part) => ({ ...part, reviewSessionId: null }));
  const ids = new Set<number>();
  for (const row of [...rows, ...children]) {
    if (row.sessionId !== null) ids.add(row.sessionId);
    if (row.reviewSessionId !== null) ids.add(row.reviewSessionId);
  }
  const list = [...ids];
  for (let i = 0; i < list.length; i += ADOPT_BOOT_CONCURRENCY) {
    await Promise.all(
      list.slice(i, i + ADOPT_BOOT_CONCURRENCY).map((id) => adoptTaskSession(app, id)),
    );
  }
}

async function adoptTaskSession(app: FastifyInstance, id: number): Promise<void> {
  try {
    const outcome = await adoptSurvivingSession(app, String(id));
    if (outcome === "adopted") {
      app.log.info({ sessionId: id }, "adopted surviving task session");
    } else if (outcome === "unverifiable") {
      app.log.warn({ sessionId: id }, "task session adoption unverifiable; will retry");
    }
  } catch (err) {
    app.log.warn({ err, sessionId: id }, "task session adoption failed");
  }
}

/**
 * Issue #2929 — `LocalBackend.liveStatus` reports `null` for a session this
 * process does not track. On the local host that means "not adopted yet",
 * not "idle". Adopt and replace the null entry before the caller decides
 * (budget, handoff, review ingest).
 *
 * Returns true when this tick should skip the task: liveness could not be
 * verified, or the reattach threw. A dead scope stays `null` (returns false)
 * so the existing idle/budget path runs. An unverifiable scope also falls
 * through once `pastDeadline` is set — a bus-less host stays "unknown" on
 * every tick, and that must not hold a concurrency slot past the budget.
 * A remote host is left alone — its agent owns that PtyManager, and an
 * omitted key (`undefined`) is not null.
 */
export async function healUntrackedLocalSession(
  app: FastifyInstance,
  hostId: string,
  sessionId: string,
  liveMap: Record<string, SessionInfo | null>,
  idleThresholdMs: number,
  backend: {
    liveStatus(ids: string[], idleThresholdMs: number): Promise<Record<string, SessionInfo | null>>;
  },
  opts: { pastDeadline?: boolean } = {},
): Promise<boolean> {
  if (hostId !== LOCAL_HOST_ID || liveMap[sessionId] !== null) return false;
  let outcome: AdoptOutcome;
  try {
    outcome = await adoptSurvivingSession(app, sessionId);
  } catch (err) {
    app.log.warn({ err, sessionId }, "task reconcile: session adoption failed");
    return true;
  }
  if (outcome === "unverifiable") return opts.pastDeadline !== true;
  if (outcome !== "adopted" && outcome !== "live") return false;
  try {
    const again = await backend.liveStatus([sessionId], idleThresholdMs);
    if (!(sessionId in again) || again[sessionId] === undefined) return true;
    liveMap[sessionId] = again[sessionId];
  } catch (err) {
    app.log.warn({ err, sessionId }, "task reconcile: live status after adoption failed");
    return true;
  }
  return false;
}
