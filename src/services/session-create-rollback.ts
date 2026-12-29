// The rollback scope of createSessionRecord (session-lifecycle.ts): what a
// create has made so far, and the idempotent unwind of it on any non-ok result
// or throw. Split out of session-lifecycle.ts unchanged.
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { sessionHandoffs, sessions } from "../db/schema.js";
import { forceRemoveCheckout } from "./checkout-removal.js";
import { resolveBackend } from "./session-backend.js";
import { abortHandoff } from "./session-handoff-recovery.js";
import { unlinkPart } from "./task-parts.js";
import { closeSessionBrowserBindings } from "./session-browsers.js";
import { untrackSessionGithubAuth } from "./session-github-auth.js";
import type { StepFailure } from "./session-lifecycle-types.js";
import { clearStopOwed, whileStopping } from "./session-stop-owed.js";
import { clearRunningSetup } from "./setup-recipe.js";

// What createSessionRecordInner has created so far and so must unwind.
export interface CreateRollback {
  /** Ends the create's hold on a preview control's port. */
  releasePort?: () => void;
  /** The host the session's SCOPE was created on — the placement host. */
  hostId?: string;
  /**
   * The host the session's WORKTREE was created on — issue #1722: the
   * worktree is cut from the project's repo, so it is created on the
   * PROJECT's host, while the scope runs on the placement host. The two
   * are the same host today; #1724 makes them differ, and a rollback that
   * sent the worktree cleanup to the scope's host would leave a leaked
   * worktree and an undeleted branch with no log line. So they are
   * tracked separately.
   */
  worktreeHostId?: string;
  projectId?: number; // for releasing the worktree's browsers
  /** Worktree created by this call (never a pre-existing one). */
  worktreePath?: string;
  /** Repo the worktree was cut from (parentCwd for removeWorktree/deleteBranch). */
  parentCwd?: string;
  /** Branch created together with the worktree (baseRef path only). */
  branch?: string;
  /** Issue #2245 — prepareWorktree cut a fresh tree for this call (not a resume
   * of an existing one), so the project's setup recipe runs in it. */
  cutWorktree?: boolean;
  /** Inserted `sessions` row id, once the insert committed. */
  sessionId?: number;
  /** Issue #4152 — a targeted handoff's durable record, which owns its unwind. */
  handoffId?: string;
  spawned: boolean;
  done: boolean;
}

// Idempotent, best-effort, never throws: terminate any scope/Session this
// call created for `sessionId` (never an id it didn't create), remove the
// worktree and its branch, then delete the row. Each step is its own
// try/catch — a RemoteBackend method can throw synchronously from its
// `client` getter (hosts row deleted mid-request), and one failing step
// must not skip the rest.
export async function rollbackCreate(app: FastifyInstance, rb: CreateRollback): Promise<void> {
  if (rb.done) return;
  rb.done = true;
  // Verified and retried from its record instead (session-handoff-recovery.ts).
  if (rb.handoffId !== undefined) return abortHandoff(app, rb.handoffId);
  // Either host is enough to have something to undo: the scope's host (the
  // terminate) or the worktree's host (the worktree/branch cleanup). They
  // are two INDEPENDENT fields (issue #1722) — so the gate has to name
  // both, or a rollback that only ever made a worktree would be skipped
  // and leave the worktree and its branch behind.
  if (rb.hostId === undefined && rb.worktreeHostId === undefined) return;
  if (rb.sessionId !== undefined && rb.hostId !== undefined) {
    try {
      await resolveBackend(app, rb.hostId).terminate(String(rb.sessionId));
    } catch (err) {
      app.log.warn({ err, sessionId: rb.sessionId }, "create rollback: terminate failed");
    }
  }
  if (rb.worktreePath !== undefined) {
    // The worktree lives on ITS host — the project's, where it was cut
    // from — which is not necessarily the host the scope was created on
    // (issue #1722).
    const wtHost = rb.worktreeHostId ?? rb.hostId!;
    const worktreeBackend = () => resolveBackend(app, wtHost);
    try {
      await forceRemoveCheckout(app, rb.projectId, wtHost, rb.worktreePath, rb.parentCwd);
    } catch {
      // Best-effort: a leaked worktree directory is the cheaper failure —
      // same posture as cleanupPreviewWorktree's pendingRemoval retry.
    }
    if (rb.branch !== undefined && rb.parentCwd !== undefined) {
      try {
        await worktreeBackend().deleteBranch(rb.parentCwd, rb.branch, { force: true });
      } catch {
        // Best-effort, as above.
      }
    }
  }
  if (rb.sessionId !== undefined) {
    unlinkPart(app, rb.sessionId);
    app.db.delete(sessions).where(eq(sessions.id, rb.sessionId)).run();
  }
}

/** A launch is abandoned once its row is killed or gone. Not "exited": the
 * reconciler can say that of a row whose scope does not exist yet, and a live
 * program repairs it. */
export function isLaunchKilled(app: FastifyInstance, sessionId: number): boolean {
  const row = app.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
  return row === undefined || row.status === "killed";
}

/** The session was killed while it launched (issue #4436): stops whatever was
 * started and unwinds the launch, but keeps the `killed` row. */
export async function abandonKilledLaunch(
  app: FastifyInstance,
  rb: CreateRollback,
  hostId: string,
  sessionId: number,
  projectId: number,
): Promise<StepFailure> {
  // Owed until the host confirms: session-stop-owed.ts retries a failed stop.
  const owe = () =>
    app.db
      .update(sessions)
      .set({ stopPendingSince: new Date() })
      .where(eq(sessions.id, sessionId))
      .run();
  owe();
  try {
    await whileStopping(app, sessionId, async () =>
      resolveBackend(app, hostId).terminate(String(sessionId)),
    );
    clearStopOwed(app, sessionId);
  } catch (err) {
    // Again: the kill's own stop, sent before the spawn, may have cleared it.
    owe();
    app.log.warn({ err, hostId, sessionId }, "killed launch: terminate failed, retrying later");
  }
  untrackSessionGithubAuth(String(sessionId));
  app.pty.discardPendingSeed(String(sessionId));
  closeSessionBrowserBindings(app, sessionId);
  clearRunningSetup(app, sessionId, projectId);
  // A handoff's unwind deletes the row its record names.
  if (rb.handoffId !== undefined) {
    app.db
      .update(sessionHandoffs)
      .set({ sessionId: null })
      .where(eq(sessionHandoffs.id, rb.handoffId))
      .run();
  }
  // Its branch goes below, so a feature build's part waits again.
  unlinkPart(app, sessionId);
  // Without a session id: no second terminate, and the row stays.
  await rollbackCreate(app, { ...rb, sessionId: undefined });
  rb.done = true;
  return {
    ok: false,
    result: {
      ok: false,
      reason: "killed-during-launch",
      detail: "The session was killed while it was launching",
      sessionId,
    },
  };
}
