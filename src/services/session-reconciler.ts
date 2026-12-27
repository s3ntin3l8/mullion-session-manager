import { isHostHeld } from "./host-holds.js";
import { captureDockExitReport, isDevServerSession } from "./dock-exit-report.js";
import { refreshSessionUsage } from "./task-usage.js";
import type { FastifyInstance } from "fastify";
import { and, eq, inArray, sql } from "drizzle-orm";
import { projects, sessions, tasks } from "../db/schema.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { unsettledHandoffSessionIds } from "./session-handoff-recovery.js";
import type { RestoreInfo } from "./session-state-persistence.js";
import { noteHostReachable } from "./host-warn-throttle.js";
import { resolveBackend, warnHostError } from "./session-backend.js";
import { removeCheckoutIfClean } from "./checkout-removal.js";
import { invalidateOwnedScopesCache, type SessionLiveness } from "./session-process.js";
import { closeSessionBrowserBindings } from "./session-browsers.js";
import { cleanupPreviewWorktree } from "./git-worktree.js";
import { reclaimSessionWorktree } from "./session-worktree-reclaim.js";
import { syncTaskTransition } from "./task-github-sync.js";
import { resolveCleanupTarget } from "./task-cleanup.js";
import { recordTaskTransition } from "./task-state.js";

const MSG_REJECTED =
  "session reconcile: host rejected the liveness request (reachable but erroring), skipping its sessions";
const MSG_UNREACHABLE = "session reconcile: host unreachable, skipping its sessions";
const MSG_BUSY =
  "session reconcile: host busy (concurrency cap reached), retrying its sessions next tick";

/**
 * A row younger than this is never flipped to "exited" (see reconcileRow): the
 * row is inserted before the spawn creates the session's scope, so a probe in
 * that window — or a listing cached from before the scope appeared — reads
 * "dead" for a session that is simply not running yet (#2602).
 */
const NEW_SESSION_GRACE_MS = 20_000;

/**
 * Detects sessions whose program exited on its own — user typed `exit`, a
 * crash — rather than via an explicit DELETE /api/sessions/:id. Fixes the
 * M2-era gap: such a session left a stale dtach socket with `status` still
 * "active" forever, so the next getOrCreate() would silently bootstrap a
 * fresh program under the same id instead of surfacing that it had ended.
 *
 * Source of truth is each host's own liveness check (`SessionBackend.liveness`
 * — the session's systemd scope on whichever host owns it, local via
 * app.pty, remote via RemoteHostClient), not anything tracked in this
 * process's memory — so this correctly catches a session that exited before
 * this process ever re-attached to it (e.g. right after a restart). Only
 * "active" rows are checked: "killed" and previously-reconciled "exited"
 * rows are already-settled and skipped.
 *
 * Grouped and queried one bulk call per host (issue #26) rather than one
 * call per session — and critically, a host that's merely unreachable right
 * now is *skipped entirely*, never treated as "every session on it is
 * dead": a transient network blip to a healthy remote agent must never
 * mass-flip its sessions to "exited" (the dtach masters are almost
 * certainly still fine; only an affirmative "not alive" from a *reachable*
 * host is trusted).
 *
 * Two guards keep a *just-created* session from being declared dead before its
 * scope exists (#2602): a row younger than NEW_SESSION_GRACE_MS is never
 * flipped, and a "dead" reading is re-verified once against a fresh scope
 * listing (the 400 ms listing cache dropped) before the destructive flip.
 */
export async function reconcileExitedSessions(app: FastifyInstance): Promise<void> {
  // Issue #1722 / roadmap 8.8 — the host is the SESSION's own, not its
  // project's: a session may live on a host of its own (placement), and
  // this sweep asks EACH HOST for the liveness of ITS OWN sessions.
  //
  // Getting this wrong is destructive, not cosmetic: a session placed on
  // host B while its project lives on host A would be checked against A,
  // A would (correctly) report "no such session", and the reconciler
  // would read the session as "dead" and terminate it — while it runs
  // perfectly well on B. The same failure class as issue #1771.
  //
  // `coalesce` over a LEFT JOIN keeps the two fallbacks intact: a session
  // with no host of its own inherits its project's, and a session whose
  // project row is missing resolves to "local" — exactly as
  // resolveProjectHostId does.
  const active = app.db
    .select({
      session: sessions,
      hostId: sql<string | null>`coalesce(${sessions.hostId}, ${projects.hostId})`,
    })
    .from(sessions)
    .leftJoin(projects, eq(sessions.projectId, projects.id))
    .where(eq(sessions.status, "active"))
    .all()
    // The coalesce is NULL only if the LEFT JOIN misses — which the
    // NOT NULL project FK makes impossible in practice — but "in practice"
    // is not a type: normalised here, so the grouping below always has a
    // real host. Same rule as resolveSessionHostId's own fallback.
    .map((row) => ({ ...row, hostId: row.hostId ?? LOCAL_HOST_ID }));
  // Issue #4152 — an unconfirmed handoff launch is settled by its own record.
  const unsettled = unsettledHandoffSessionIds(app);
  const checked = active.filter((row) => !unsettled.has(row.session.id));
  if (checked.length === 0) return;

  const byHost = new Map<string, typeof checked>();
  for (const row of checked) {
    const group = byHost.get(row.hostId) ?? [];
    group.push(row);
    byHost.set(row.hostId, group);
  }

  await Promise.all(
    [...byHost.entries()].map(async ([hostId, rows]) => {
      const backend = resolveBackend(app, hostId);
      let livenessById: Record<string, SessionLiveness>;
      try {
        livenessById = await backend.liveness(rows.map((r) => String(r.session.id)));
      } catch (err) {
        // Still skip either way (no per-session data survives a thrown
        // bulk call, from either error) — but a HostRequestError means the
        // host IS reachable and just rejected the request (a real,
        // persistent agent-side bug, not a transient blip), so unlike
        // HostUnreachableError it will keep recurring every cycle without
        // ever resolving on its own. Logged distinctly so that's visible
        // to an operator rather than reading identically to "network blip."
        warnHostError(app.log, { hostId }, err, MSG_REJECTED, MSG_UNREACHABLE, MSG_BUSY, hostId);
        return;
      }
      noteHostReachable(app.log, hostId, MSG_UNREACHABLE, MSG_BUSY, MSG_REJECTED);
      // Issue #4351 — flipping a row runs cleanup on the host; the update run
      // does its own check, and this pass picks the rows up after the release.
      if (isHostHeld(hostId)) return;

      const restoreInfo = restoreInfoLookup(app, hostId, rows, livenessById);
      for (const row of rows) {
        try {
          await reconcileRow(app, hostId, row, livenessById, restoreInfo);
        } catch (err) {
          // M6 — one row's throw (e.g. RemoteBackend's `client` getter when
          // the host row is gone, or syncTaskTransition resolving repo/token
          // before its own try) must not abort the rest of the tick.
          app.log.warn(
            { err, hostId, sessionId: row.session.id },
            "session reconcile: row failed, continuing with the rest of the tick",
          );
        }
      }
    }),
  );
}

type ActiveRow = { session: typeof sessions.$inferSelect; hostId: string };

/**
 * A reboot is only claimed for an interactive terminal session: a dock control
 * has its own start control, and a Task Master session's lifecycle belongs to
 * the task reconciler (it fails the task, and a restored copy would not be it).
 */
function isRestorable(session: typeof sessions.$inferSelect): boolean {
  return session.kind === "terminal" && session.taskId === null;
}

type RestoreInfoLookup = () => Promise<Record<string, RestoreInfo>>;

/**
 * One `restoreInfo` request per host and pass, made when the first session is
 * confirmed dead and shared by the rest, so a host that answers slowly or not
 * at all costs the pass one wait. A failed request answers nothing: every
 * session then exits plainly.
 */
function restoreInfoLookup(
  app: FastifyInstance,
  hostId: string,
  rows: ActiveRow[],
  livenessById: Record<string, SessionLiveness>,
): RestoreInfoLookup {
  let asked: Promise<Record<string, RestoreInfo>> | undefined;
  const ask = async () => {
    const ids = rows
      .filter((r) => isRestorable(r.session))
      .map((r) => String(r.session.id))
      .filter((id) => livenessById[id] === "dead");
    try {
      return await resolveBackend(app, hostId).restoreInfo(ids);
    } catch (err) {
      app.log.info(
        { err, hostId },
        "session reconcile: host could not say whether it rebooted, treating exits as plain",
      );
      return {};
    }
  };
  return () => (asked ??= ask());
}

/**
 * Was this dead session killed by the HOST REBOOTING, rather than exiting on its
 * own? Answered by the session's own host from its persisted state: it records
 * the host boot it was last written under (host-boot-id.ts), and a different one
 * now means the machine went down in between. Must run BEFORE `terminate()`
 * below, which deletes that file. `null` (a plain exit) whenever any part is
 * unknown.
 */
async function readRebootInterruption(
  session: typeof sessions.$inferSelect,
  restoreInfo: RestoreInfoLookup,
): Promise<{ agentSessionId: string | null } | null> {
  if (!isRestorable(session)) return null;
  const info = (await restoreInfo())[String(session.id)];
  return info?.rebooted ? { agentSessionId: info.agentSessionId } : null;
}

/** #2602 — a fresh reading (listing cache dropped); false unless it says "dead". */
async function confirmDead(
  app: FastifyInstance,
  hostId: string,
  sessionId: number,
): Promise<boolean> {
  invalidateOwnedScopesCache();
  let recheck: SessionLiveness | undefined;
  try {
    recheck = (await resolveBackend(app, hostId).liveness([String(sessionId)]))[String(sessionId)];
  } catch {
    recheck = undefined;
  }
  if (recheck === "dead") return true;
  app.log.info(
    { sessionId, hostId, recheck },
    "session reconcile: liveness re-read did not confirm the session is dead, leaving it active",
  );
  return false;
}

async function reconcileRow(
  app: FastifyInstance,
  hostId: string,
  row: ActiveRow,
  livenessById: Record<string, SessionLiveness>,
  restoreInfo: RestoreInfoLookup,
): Promise<void> {
  const liveness = livenessById[String(row.session.id)];
  // Issue #1265 — the destructive branch below requires an
  // AFFIRMATIVE `=== "dead"`, never a fall-through default. "unknown"
  // (agent version skew, a partial/malformed body, an unverifiable
  // id) must never be treated as "not alive" — `liveness === "dead"`
  // (an *explicit* answer) is the only thing allowed to flip a row to
  // exited. Treating anything else as dead would hit the exact
  // mass-exit landmine this function exists to avoid, just one layer
  // deeper than "host unreachable" above.
  if (liveness === "unknown") {
    app.log.warn(
      { hostId, sessionId: row.session.id },
      "session reconcile: host omitted liveness for this session, skipping",
    );
    return;
  }
  if (liveness !== "dead") return;

  // #2602 — grace for a just-created session: its scope may not exist yet.
  const ageMs = Date.now() - row.session.createdAt.getTime();
  if (ageMs < NEW_SESSION_GRACE_MS) {
    app.log.debug(
      { sessionId: row.session.id, hostId, ageMs },
      "session reconcile: session is younger than the grace, not flipping it to exited",
    );
    return;
  }

  // #2602 — re-verify before the destructive step: the first reading may come
  // from a listing cached before the scope appeared. Only a second "dead"
  // flips the row; "alive"/"unknown" (or a failed re-read) leaves it active.
  if (!(await confirmDead(app, hostId, row.session.id))) return;

  // Stop tracking our now-orphaned attach-client, if any (only
  // meaningful for a local session — a remote agent's own PtyManager
  // has nothing tracked here to clear), then mark the row so
  // terminal.ts's preValidation stops offering to reattach to it.
  // A9 — kill/attach TOCTOU: flip the row to "exited" BEFORE awaiting
  // cleanupPreviewWorktree below, not after.
  //
  // This deliberately OVERRIDES PR #341's original ordering (see git
  // blame), which flipped status only after a successful cleanup
  // specifically so a failed cleanup left the row "active" for a
  // future reconcile pass to retry. That protection is no longer
  // needed, and keeping it open a real orphan window: while the row
  // still reads "active", a `/ws/terminal` upgrade for this exact
  // session — one this loop has already confirmed via the liveness check
  // is NOT alive — passes preValidation and the attach re-check (both
  // just read `active`), and bootstrapMaster() spins up a brand-new
  // systemd-run scope for it. This loop then finishes and flips the
  // row to "exited" underneath that brand-new master, orphaning it
  // exactly like A9's other call site (session-lifecycle.ts's
  // killSession).
  //
  // Flipping unconditionally (rather than gating this write itself on
  // "active") is safe because the thing PR #341's ordering
  // protected — worktree-removal retry — no longer depends on it:
  // cleanupPreviewWorktree() (git-worktree.ts) already marks a failed
  // removal `pendingRemoval` and the module's own 5s sync tick
  // retries it forever, independent of this row's `status`. That's
  // the exact mechanism killSession (session-lifecycle.ts) already
  // relies on for the identical case, so this reconciler is now
  // consistent with it rather than carrying its own bespoke
  // stay-active-and-retry path.
  //
  // CAS'd on `status = "active"` (issue #988's residual gap, on top
  // of #1001's fix) — this SELECT's own snapshot of "active" rows can
  // go stale during the `SessionBackend.liveness` call above:
  // task-reseed.ts's force re-seed (`reseedTaskIfSessionExited`)
  // flips a still-active session to "killed" BEFORE it awaits its own
  // `terminate()`, precisely so a slow-to-stop scope stays out of this
  // sweep's reach for the whole stop window (#1001). But if that
  // terminate's target process responds to SIGTERM fast enough,
  // the liveness check can legitimately observe "dead" for a row
  // this pass already fetched a moment earlier — i.e. the exact
  // moment BEFORE the kill-CAS landed. Writing here unconditionally
  // would silently overwrite that "killed" back to "exited" and, far
  // worse, fall through into the task-failure/worktree-removal block
  // below for a task whose re-seed is still actively spawning into
  // that exact worktree — task 258971's incident, PR #136. `changes
  // === 0` means some other writer already won that race for this
  // session; that writer owns resolving whatever it's claimed to
  // (task-reseed's own success/rollback path, or a plain kill), so
  // this pass backs off from the task-level teardown entirely rather
  // than racing it. This creates no NEW stuck-task exposure: any
  // writer that moves a session off "active" already drops it out of
  // this sweep's own re-queried WHERE clause on every later tick
  // regardless (e.g. a human directly killing a task's worker session
  // via DELETE /api/sessions/:id today never gets caught here either)
  // — losing this CAS just makes the in-flight tick consistent with
  // how every subsequent tick would already treat the row.
  const interrupted = await readRebootInterruption(row.session, restoreInfo);
  // A remote lookup takes a round trip, during which a terminal attach could
  // have started a new program for this still-"active" row (A9 above): read
  // once more so the flip below does not orphan it.
  if (
    hostId !== LOCAL_HOST_ID &&
    isRestorable(row.session) &&
    !(await confirmDead(app, hostId, row.session.id))
  ) {
    return;
  }
  const flipped = app.db
    .update(sessions)
    .set({
      status: "exited",
      ...(interrupted
        ? {
            interruptedAt: new Date(),
            restoreAgentSessionId: interrupted.agentSessionId,
          }
        : {}),
    })
    .where(and(eq(sessions.id, row.session.id), eq(sessions.status, "active")))
    .run();

  // H7 — only after the CAS WON (this pass owns the terminal
  // transition): terminate() = kill() + discardPendingSeed() (B9: the
  // process is confirmed gone, so a stashed promote seed can never be
  // picked up) + stopScope + removal of the token/state/agent-guide
  // files that would otherwise leak forever. Local host only — a remote
  // agent's own PtyManager owns its files. Gated on the CAS so a lost
  // race (e.g. an in-flight re-seed spawning into this id) never has
  // its files deleted from under it.
  // #3588 — a dock session (a dev server, a branch preview) keeps its last
  // output and exit code: read from the host before terminate() drops the
  // scrollback, and before the preview worktree is removed below.
  if (flipped.changes === 1 && isDevServerSession(row.session)) {
    await captureDockExitReport(app, row.session.id, hostId);
  }
  // #4176 — the last usage read, while the Session still knows its transcript.
  if (flipped.changes === 1) await refreshSessionUsage(app, row.session.id);
  if (flipped.changes === 1 && hostId === LOCAL_HOST_ID) {
    // A failed stop (#2076) must not skip the cleanup below: the row is
    // already flipped, so no later pass comes back to it.
    await app.pty.terminate(String(row.session.id)).catch((err) => {
      app.log.warn({ err, sessionId: row.session.id }, "failed to stop an exited session's scope");
    });
  }

  // Unconditional regardless of the CAS above — both are keyed to
  // this session id alone (a preview-worktree binding, a browser
  // binding), idempotent no-ops if already cleared, and correct to
  // run either way since the liveness check already confirmed the real
  // OS-level process is gone: whether THIS pass or some other writer
  // owns the DB row's terminal transition doesn't change that.
  const cleaned = await cleanupPreviewWorktree(row.session.id, app.log);
  // Issue #1964 — the same for an isolated session's own worktree: tried once
  // now that the process is gone, retried by the periodic sweep if its branch
  // is not yet pushed or merged. Not awaited — see killSession.
  void reclaimSessionWorktree(app, row.session.id);
  // #182 — same teardown as the user-initiated DELETE path
  // (session-lifecycle.ts's killSession), for the auto-detected
  // program-exited-on-its-own case.
  closeSessionBrowserBindings(app, row.session.id);

  if (flipped.changes === 0) {
    app.log.info(
      { sessionId: row.session.id, hostId },
      "session reconcile: lost the race to flip this session to exited — another writer already claimed its terminal transition (e.g. an in-flight re-seed), skipping this task's own teardown",
    );
    return;
  }

  // Phase 6 Task Master (6.2/#215, issue #282) — a task claimed by
  // this session dies with it if the session exits before the task
  // reached "reviewing" (the turn is over and the work is committed
  // on its branch by then — see task-state.ts's own comment on why
  // "reviewing" is deliberately NOT session-liveness-dependent). No
  // longer gated on `cleaned`: that gate existed only to keep this
  // transition in lockstep with a session row that could still be
  // "active" on a retry pass (PR #341) — now that the row above
  // always flips to "exited" on this same pass, there is no future
  // retry pass to desync against, so gating this on worktree-removal
  // success would just mean a session whose worktree happened to fail
  // to remove leaves its task stuck at "claimed"/"in_progress"
  // forever, with nothing left to ever revisit it.
  //
  // Captured before the UPDATE below, purely so the transition event
  // can report an accurate `from` — `.returning()` only gives back
  // the row's NEW values, not what it was before this write.
  const [taskBeforeExit] = app.db
    .select({ id: tasks.id, status: tasks.status })
    .from(tasks)
    .where(
      and(eq(tasks.sessionId, row.session.id), inArray(tasks.status, ["claimed", "in_progress"])),
    )
    .all();
  const [updatedTask] = app.db
    .update(tasks)
    .set({
      status: "failed",
      failureReason: "session exited before the task reached reviewing",
      completedAt: new Date(),
    })
    .where(
      and(eq(tasks.sessionId, row.session.id), inArray(tasks.status, ["claimed", "in_progress"])),
    )
    .returning()
    .all();
  if (updatedTask) {
    recordTaskTransition(app, {
      taskId: updatedTask.id,
      projectId: updatedTask.projectId,
      from: (taskBeforeExit?.status as "claimed" | "in_progress" | undefined) ?? "claimed",
      to: "failed",
      via: "session-death",
      context: { sessionId: row.session.id },
    });
    const [project] = app.db
      .select()
      .from(projects)
      .where(eq(projects.id, updatedTask.projectId))
      .all();
    if (project) {
      await syncTaskTransition(app, updatedTask, project, "failed");
      // 6.8/#283 — same best-effort, leave-dirty-trees-in-place
      // posture as task-reconciler.ts's budget-exceeded path.
      if (updatedTask.worktreePath) {
        // Issue #3193 — the task's worktree is on its worker's host, not
        // necessarily the project's. Resolve that host and the project's
        // path ON IT together; skip (with a warning from the helper) when the
        // project has no path there, rather than send the primary's cwd to a
        // worker that does not have it.
        const target = resolveCleanupTarget(app, updatedTask, project);
        if (target) {
          try {
            await removeCheckoutIfClean(app, {
              projectId: project.id,
              hostId: target.hostId,
              worktreePath: updatedTask.worktreePath,
              parentCwd: target.cwdOnHost,
            });
          } catch (err) {
            app.log.warn(
              { err, taskId: updatedTask.id, worktreePath: updatedTask.worktreePath },
              "session reconcile: removeWorktreeIfClean threw after task failure",
            );
          }
        }
      }
    }
  }
  app.log.info(
    {
      sessionId: row.session.id,
      hostId,
      worktreeCleaned: cleaned,
      interruptedByReboot: !!interrupted,
    },
    interrupted
      ? "session reconciled: the host rebooted under it (restorable)"
      : "session reconciled: program exited on its own",
  );
}
