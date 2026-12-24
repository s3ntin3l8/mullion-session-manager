/**
 * A terminate the reconcile sweeps wait for only briefly (#4328). A remote
 * host's terminate may take longer than 75 s to be reported, and the sweeps
 * that reach `attemptAutoRebase` visit their tasks one after another. The
 * request keeps its own limit and keeps running; the session row is marked
 * "killed" when it succeeds, so a later tick finds it stopped and carries on.
 * When it fails instead, the next call for that session throws the failure.
 */
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { sessions } from "../db/schema.js";
import { closeSessionBrowserBindings } from "./session-browsers.js";
import type { SessionBackend } from "./session-backend.js";

/** How long a sweep waits before it moves on to the next task. */
export const TERMINATE_SWEEP_WAIT_MS = 5_000;

const inFlight = new WeakMap<FastifyInstance, Set<number>>();
// Failures that arrived after their caller stopped waiting, not yet reported.
const lateFailures = new WeakMap<FastifyInstance, Map<number, unknown>>();

/**
 * "stopped": the kill is confirmed and recorded. "pending": not confirmed yet,
 * so the caller must not touch the session's worktree. Throws when the
 * terminate fails within the wait, or an earlier one failed after it.
 */
export async function terminateForSweep(
  app: FastifyInstance,
  backend: SessionBackend,
  sessionId: number,
): Promise<"stopped" | "pending"> {
  const pending = inFlight.get(app) ?? new Set<number>();
  inFlight.set(app, pending);
  const failures = lateFailures.get(app) ?? new Map<number, unknown>();
  lateFailures.set(app, failures);
  if (failures.has(sessionId)) {
    const err = failures.get(sessionId);
    failures.delete(sessionId);
    throw err;
  }
  // An earlier tick's request is still out: do not send another or wait again.
  if (pending.has(sessionId)) return "pending";
  pending.add(sessionId);
  // A remote backend can also throw synchronously (the host row is gone).
  const request = new Promise<void>((resolve) => resolve(backend.terminate(String(sessionId))));
  const stopped = request
    .then(() => {
      app.db.update(sessions).set({ status: "killed" }).where(eq(sessions.id, sessionId)).run();
      closeSessionBrowserBindings(app, sessionId);
      return "stopped" as const;
    })
    .finally(() => pending.delete(sessionId));
  let timer: NodeJS.Timeout | undefined;
  let gaveUp = false;
  // A failure after the sweep moved on is kept for the next call to report.
  stopped.catch((err) => {
    if (!gaveUp) return;
    failures.set(sessionId, err);
    app.log.warn({ err, sessionId }, "task reconcile: a slow terminate failed");
  });
  const waited = new Promise<"pending">((resolve) => {
    timer = setTimeout(() => {
      gaveUp = true;
      resolve("pending");
    }, TERMINATE_SWEEP_WAIT_MS);
  });
  try {
    return await Promise.race([stopped, waited]);
  } finally {
    clearTimeout(timer);
  }
}
