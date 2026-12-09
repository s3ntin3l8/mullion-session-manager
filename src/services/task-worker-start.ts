import { pruneRemoteHealBackoff } from "./session-adopt-remote.js";
import type { FastifyInstance } from "fastify";
import { and, eq, isNull, notInArray } from "drizzle-orm";
import type { sessions } from "../db/schema.js";
import { tasks } from "../db/schema.js";
import type { SessionBackend } from "./session-backend.js";
import { discoverTurnStarted } from "./session-turn-start.js";
import { notifyTaskNeedsAttention } from "./push-delivery.js";
import { broadcastTaskEvent } from "./task-events.js";
import { insertSessionEvents } from "./event-history.js";
import { CLEARED_NEEDS_HUMAN } from "./task-merge-human.js";
import { registerTaskTransitionListener } from "./task-state.js";
import {
  capDiagnostics,
  FAILURE_DIAGNOSTICS_COMMENT_MAX_CHARS,
  FAILURE_DIAGNOSTICS_MAX_CHARS,
  sanitizeDiagnosticText,
} from "./task-failure-diagnostics.js";

const startedLocalWorkers = new WeakSet<object>();

type Task = typeof tasks.$inferSelect;
type Session = typeof sessions.$inferSelect;

// The flag stays on a FAILED row (#3811): the failure it led to names it, and
// every way out of "failed" is a transition that clears it here.
registerTaskTransitionListener((app, { taskId, to }) => {
  if (to !== "in_progress" && to !== "failed") {
    app.db
      .update(tasks)
      .set(CLEARED_NEEDS_HUMAN)
      .where(and(eq(tasks.id, taskId), eq(tasks.needsHumanReason, "worker-not-started")))
      .run();
  }
});

/** Also cleans old/raw status writes, including tasks with no surviving session. */
export function clearStoppedWorkerWarnings(app: FastifyInstance): void {
  // #3175 — the per-tick sweep of state keyed by a task's session: the remote
  // heal's backoff goes when its task has ended.
  pruneRemoteHealBackoff(app);
  app.db
    .update(tasks)
    .set(CLEARED_NEEDS_HUMAN)
    .where(
      and(
        notInArray(tasks.status, ["in_progress", "failed"]),
        eq(tasks.needsHumanReason, "worker-not-started"),
      ),
    )
    .run();
}

async function turnStarted(
  app: FastifyInstance,
  session: Session,
  hostId: string,
  backend: SessionBackend,
): Promise<boolean | null> {
  if (!hostId || hostId === "local") {
    const live = app.pty.get(String(session.id));
    if (!live) return null;
    if (startedLocalWorkers.has(live)) return true;
    const search = live.startupTranscriptSearch?.();
    if (!search) return null;
    const started = await discoverTurnStarted({ ...search, since: session.createdAt.getTime() });
    if (started) startedLocalWorkers.add(live);
    // A later constructor belongs to an adopted session. Its original launch
    // environment may be lost, so absence in a guessed home proves nothing.
    // Allow for the DB timestamp's one-second precision and spawn scheduling.
    if (started === false && search.since > session.createdAt.getTime() + 5_000) return null;
    return started;
  }
  // Version-skewed/unsupported remote hosts return a refusal. Never interpret
  // that as an empty conversation. A user entry suffices even with no output.
  const transcript = await backend.getTranscript(String(session.id), {
    afterSeq: 0,
    limit: 500,
    fullTools: false,
  });
  if (!transcript.ok) return null;
  if (transcript.entries.some((entry) => entry.role === "user")) return true;
  return transcript.more ? null : false;
}

/** The worker's last 12 rendered screen lines; `"(empty screen)"` for a blank
 * screen, null when the screen cannot be read. */
async function readStartupScreen(
  backend: SessionBackend,
  sessionId: number,
): Promise<string | null> {
  try {
    return (
      (await backend.getRenderedScrollback(String(sessionId)))
        .trimEnd()
        .split("\n")
        .slice(-12)
        .join("\n")
        .slice(-4000) || "(empty screen)"
    );
  } catch {
    return null;
  }
}

const STARTUP_REASON_MAX_CHARS = 200;
const STARTUP_ERROR_LINE_RE =
  /error|not supported|unsupported|denied|invalid|fail|unauthori[sz]ed|forbidden|expired|log ?in|not found/i;
const JSON_MESSAGE_RE = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/;

/**
 * One line from a startup screen for a failure reason, which is posted as-is
 * to the GitHub issue: redacted, capped, and unable to mention a user, link an
 * issue or URL, open a code span or an HTML comment. Prefers the last line that reads
 * like an error (and its JSON `message`, as Codex prints its API errors).
 */
function startupFailureExcerpt(screen: string): string {
  const lines = sanitizeDiagnosticText(screen)
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const line = lines.findLast((l) => STARTUP_ERROR_LINE_RE.test(l)) ?? lines.at(-1) ?? "";
  const excerpt = JSON_MESSAGE_RE.exec(line)?.[1] ?? line;
  return capDiagnostics(excerpt, STARTUP_REASON_MAX_CHARS)
    .replace(/@(?=[a-zA-Z0-9_/-])/g, "@\u200B")
    .replace(/#(?=\d)/g, "#\u200B")
    .replace(/\bGH-(?=\d)/gi, (m) => `${m}\u200B`)
    .replaceAll("://", ":\u200B//")
    .replaceAll("`", "'")
    .replaceAll("<", "‹")
    .replaceAll(">", "›");
}

/**
 * #3811 — the truthful failure for a worker that never started a turn and is
 * now failed by the budget or stall path: the startup screen names why, the
 * generic reason does not. Null (keep today's reason) when the task is not
 * flagged or the screen cannot be read. Call while the session is still alive.
 */
export async function workerNotStartedFailure(
  app: FastifyInstance,
  taskId: number,
  sessionId: number,
  backend: SessionBackend,
  baseReason: string,
  diagnostics: string | null,
): Promise<{ failureReason: string; failureDiagnostics: string } | null> {
  // Fresh: this tick's checkWorkerStarted may have set the flag after the
  // caller's snapshot was read.
  const [row] = app.db
    .select({ needsHumanReason: tasks.needsHumanReason })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .all();
  if (row?.needsHumanReason !== "worker-not-started") return null;
  const screen = await readStartupScreen(backend, sessionId);
  if (screen === null || screen === "(empty screen)") return null;
  const excerpt = startupFailureExcerpt(screen);
  if (!excerpt) return null;
  // The startup section gets its own budget and goes after the structured
  // snapshot, so neither is the other's truncation collateral. The screen's
  // tail is kept: the error is printed last.
  const sanitized = sanitizeDiagnosticText(screen);
  const header = "Worker never started a turn (worker-not-started). Startup screen:\n";
  const room = FAILURE_DIAGNOSTICS_COMMENT_MAX_CHARS - header.length;
  const startup = `${header}${sanitized.length > room ? `…${sanitized.slice(-(room - 1))}` : sanitized}`;
  return {
    failureReason: `worker never started a turn (${baseReason}): ${excerpt}`,
    failureDiagnostics: diagnostics
      ? `${capDiagnostics(diagnostics, FAILURE_DIAGNOSTICS_MAX_CHARS - startup.length - 2)}\n\n${startup}`
      : startup,
  };
}

export async function checkWorkerStarted(
  app: FastifyInstance,
  task: Task,
  session: Session,
  hostId: string,
  backend: SessionBackend,
  timeoutMinutes: number,
  now: Date,
): Promise<void> {
  if (task.status !== "in_progress" || session.status !== "active") return;
  if (
    task.needsHumanReason !== "worker-not-started" &&
    (timeoutMinutes === 0 || now.getTime() - session.createdAt.getTime() <= timeoutMinutes * 60_000)
  )
    return;
  try {
    const started = await turnStarted(app, session, hostId, backend);
    if (started === null) return;
    if (started) {
      const cleared = app.db
        .update(tasks)
        .set(CLEARED_NEEDS_HUMAN)
        .where(
          and(
            eq(tasks.id, task.id),
            eq(tasks.sessionId, session.id),
            eq(tasks.needsHumanReason, "worker-not-started"),
          ),
        )
        .run();
      if (cleared.changes)
        broadcastTaskEvent({
          taskId: task.id,
          projectId: task.projectId,
          kind: "nudge",
          ts: now.getTime(),
        });
      return;
    }
    if (timeoutMinutes === 0 || task.needsHumanReason !== null) return;
    // Screen diagnostics must not suppress the warning.
    const screen = (await readStartupScreen(backend, session.id)) ?? "(screen unavailable)";
    const changed = app.db
      .update(tasks)
      .set({ needsHumanReason: "worker-not-started" })
      .where(
        and(
          eq(tasks.id, task.id),
          eq(tasks.status, "in_progress"),
          eq(tasks.sessionId, session.id),
          isNull(tasks.needsHumanReason),
        ),
      )
      .run();
    if (!changed.changes) return;
    const note = `${sanitizeDiagnosticText(screen)}\nWorker has not started a turn after ${timeoutMinutes} minutes. Check its terminal for a startup prompt.`;
    if (!hostId || hostId === "local") {
      app.pty.get(String(session.id))?.emitTaskStartupNote?.(note);
    } else {
      // Remote sessions have no Session in the primary's PtyManager. Persist
      // the diagnostic here; seq 0 stays outside the host's positive sequence.
      insertSessionEvents(app.db, [
        {
          sessionId: session.id,
          seq: 0,
          kind: "status_change",
          ts: now.getTime(),
          payload: { reason: "worker-not-started", note },
        },
      ]);
    }
    app.log.info({ taskId: task.id, sessionId: session.id, note }, "task worker has not started");
    broadcastTaskEvent({
      taskId: task.id,
      projectId: task.projectId,
      kind: "nudge",
      ts: now.getTime(),
    });
    await notifyTaskNeedsAttention(app, task.id, `Task #${task.id}: worker has not started a turn`);
  } catch (err) {
    app.log.warn({ err, taskId: task.id }, "task reconcile: worker startup check unavailable");
  }
}
