import { HostHeldError } from "./remote-host-errors.js";
import { afterHostRelease } from "./host-holds.js";
import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { sessions } from "../db/schema.js";
import { cleanupPreviewWorktree } from "./git-worktree.js";
import { resolveBackend } from "./session-backend.js";
import { clearStopOwed, whileStopping } from "./session-stop-owed.js";
import { refreshSessionUsage } from "./task-usage.js";
import { reclaimSessionWorktree } from "./session-worktree-reclaim.js";
import { untrackSessionGithubAuth } from "./session-github-auth.js";
import { closeSessionBrowserBindings } from "./session-browsers.js";
import { dropPendingOpensForSession } from "./workspace-pending-opens.js";
import { resolveSessionHostId } from "./session-live-info.js";
import { removeSessionHtmlItems } from "./session-html-items.js";
import { markChildrenKilledByParent, noteChildKilled } from "./child-finish-notifier.js";

// Shared by DELETE /api/sessions/:id and POST /api/sessions/:id/promote (the
// latter kills the source session after the new worktree session is up).
// Returns null when the row doesn't exist; otherwise always flips it to
// "killed" (even if the host-side terminate call itself failed — see the
// inline comment this was factored out of for why that's still correct).
//
// Phase 5 (Track B, issue #193/#196 5.6) — `cascade` governs this session's
// LIVE children (parentSessionId = sessionId, status "active"), if any.
// Default "detach": explicitly clears each live child's parentSessionId to
// null, so it becomes an independent top-level session — silently killing a
// child that may be doing real work is the worse failure than leaving it
// running. NOT the `set null` FK's own ON DELETE behavior: killSession never
// actually deletes a row (see this function's own next paragraph — it only
// ever flips `status`), so that FK action is never triggered by a kill and
// detachment has to be done explicitly here instead. "kill" recurses through
// this SAME function, but always with cascade:"detach" per child, never
// "kill" — that hardcoded argument, not the one-level-nesting rule alone,
// is what actually bounds the recursion to a single level: nesting only
// guarantees a child has no children of ITS OWN at the moment it's killed,
// but a "detach"-ed former child (independent review, PR #426) becomes an
// ordinary top-level session afterward and could itself acquire children
// later — the recursion is safe because this call only ever passes
// "detach" downward, never propagating "kill" past one level, regardless
// of what an already-detached ex-child might do next.
export async function killSession(
  app: FastifyInstance,
  sessionId: number,
  cascade: "detach" | "kill" = "detach",
): Promise<typeof sessions.$inferSelect | null> {
  const [row] = app.db.select().from(sessions).where(eq(sessions.id, sessionId)).all();
  if (!row) return null;
  // #2246 — the session is ending: stop renewing its GitHub token.
  untrackSessionGithubAuth(String(sessionId));

  if (cascade === "kill") {
    const liveChildren = app.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.parentSessionId, sessionId), eq(sessions.status, "active")))
      .all();
    // #3971 — the parent knows these are gone: no wake about them.
    markChildrenKilledByParent(
      app,
      liveChildren.map((child) => child.id),
    );
    // Issue #1525 — listed once above, then stopped concurrently: each
    // child's terminate is an independent host round trip, so awaiting them
    // one by one made a cascade cost N sequential round trips.
    // allSettled, not all: one child's failure must never stop the parent's
    // own status flip below (the old sequential loop had no such short-circuit
    // either, since it logged-and-continued inside killSession itself).
    const results = await Promise.allSettled(
      liveChildren.map((child) => killSession(app, child.id, "detach")),
    );
    for (const [i, r] of results.entries()) {
      if (r.status === "rejected") {
        app.log.warn(
          { sessionId, childId: liveChildren[i].id, err: r.reason },
          "cascade kill: child kill failed, continuing",
        );
      }
    }
  } else {
    // Only LIVE children — an already-`exited`/`killed` child's
    // `parentSessionId` is deliberately left pointing at this now-killed
    // parent (Hermes review, PR #426): it's terminal history at this point,
    // not an active relationship needing detachment, and preserving the
    // link costs nothing since a terminal session isn't part of any
    // cascade/orphan-rule logic going forward.
    app.db
      .update(sessions)
      .set({ parentSessionId: null })
      .where(and(eq(sessions.parentSessionId, sessionId), eq(sessions.status, "active")))
      .run();
  }

  // Issue #1722 / roadmap 8.8 — the SESSION's host: this terminate call
  // ends the session's scope, and a scope lives on the host the session
  // was spawned on — which is not necessarily its project's host.
  const hostId = resolveSessionHostId(app, row);

  // A9 — kill/attach TOCTOU: flip the row to "killed" BEFORE awaiting the
  // host-side terminate call below, not after. Previously this update ran
  // only once terminate() had already resolved, leaving a window — for as
  // long as the host call takes — where the row still read "active" while
  // the terminate was in flight. A `/ws/terminal` upgrade landing in that
  // window passes both preValidation and the attach re-check (both just
  // read `active`), reaches getOrCreate() -> spawn() -> bootstrapMaster(),
  // and creates a brand-new systemd-run scope — and then this row flips to
  // "killed" underneath it, so terminal.ts refuses to ever reattach, and the
  // exited-session reconciler only scans `status = "active"` rows, so
  // nothing ever sweeps the orphaned master. Moving the flip first closes
  // that window. This is behavior-preserving for the failure case below:
  // the row already flipped to "killed" even when the host call failed
  // (see the catch's own comment), so flipping it earlier changes nothing
  // about what happens on failure — it only narrows when a concurrent
  // attach can still succeed.
  //
  // Issue #1521 — guarded on `status = 'active'`: only a live session is
  // terminated, and the CAS keeps this from racing the reconciler's own
  // flip to "exited".
  const [updated] = app.db
    .update(sessions)
    .set({ status: "killed", stopPendingSince: new Date() })
    .where(and(eq(sessions.id, sessionId), eq(sessions.status, "active")))
    .returning()
    .all();
  // #3971 — nothing queued about this child is news any more.
  if (updated) noteChildKilled(app, sessionId);
  if (!updated) {
    // An explicit kill of an already-"exited" session is a dismissal: the
    // UI only removes a row / closes its panel once it reads "killed", so
    // leaving it "exited" made the sidebar and pane-tab kill a silent
    // no-op. Nothing is running, so there is nothing to terminate. An
    // already-"killed" row is returned as-is (idempotent).
    if (row.status !== "exited") return row;
    // Dismissing an exited session ends the only other path that would
    // remove its `show_html` items (they live on the primary).
    await removeSessionHtmlItems(app.pty.sessionsDir, String(sessionId));
    const [dismissed] = app.db
      .update(sessions)
      .set({ status: "killed" })
      .where(and(eq(sessions.id, sessionId), eq(sessions.status, "exited")))
      .returning()
      .all();
    return dismissed ?? row;
  }

  const terminate = async () => {
    await resolveBackend(app, hostId).terminate(String(sessionId));
    clearStopOwed(app, sessionId);
  };

  await whileStopping(app, sessionId, async () => {
    // #4176 — a task session's last usage read, before terminate drops the
    // transcript's path.
    await refreshSessionUsage(app, sessionId);

    try {
      await terminate();
    } catch (err) {
      // Issue #4351 — a host being updated gets the terminate after the release,
      // or the session would keep running behind a "killed" row.
      if (err instanceof HostHeldError) {
        afterHostRelease(hostId, () =>
          terminate().catch((later: unknown) => {
            app.log.warn({ hostId, sessionId, err: later }, "deferred session terminate failed");
          }),
        );
      }
      // Best-effort: an unreachable host or an agent-side 4xx must never
      // surface as a 500, and the row is already "killed" above regardless —
      // leaving it "active" would mean terminal.ts keeps offering to
      // re-attach to a master this call couldn't actually confirm was
      // stopped. The master may still be running: the row keeps
      // `stopPendingSince`, and session-stop-owed.ts stops it once the host
      // can.
      app.log.warn(
        { hostId, sessionId, err },
        "session terminate: host call failed, marking killed anyway",
      );
    }
  });

  // `show_html` items live on the primary even for a remote-host session, so
  // the host's own terminate() never removes them. After terminate(), so the
  // kill is not delayed by file I/O.
  await removeSessionHtmlItems(app.pty.sessionsDir, String(sessionId));

  // #182 — "session close kills associated browser instances."
  closeSessionBrowserBindings(app, sessionId);

  // #3033 — a session killed on the fold or the phone before a desktop
  // applied its open must not be added at the desk afterwards.
  dropPendingOpensForSession(app.db, sessionId);

  // Clean up a preview worktree if this session had one. The row still
  // flips to "killed" above regardless of whether this succeeds — unlike
  // the reconciler (which can safely leave a row "active" for a later pass
  // to retry), killSession has no such fallback: terminate() has already
  // killed the process, so leaving the row un-flipped would show a dead
  // session as running until the 30s reconciler sweep, which would then
  // mark it "exited" and lose the "user explicitly killed this" distinction.
  // A leaked worktree directory is the cheaper failure — and it isn't even
  // permanently leaked: cleanupPreviewWorktree marks it pendingRemoval on
  // failure, and the sync tick actually retries it (git-worktree.ts).
  await cleanupPreviewWorktree(sessionId, app.log);

  // Issue #1964 — an isolated session's own worktree, if it is clean and its
  // branch is pushed or merged. Not awaited: it is git round trips (possibly
  // to another host) and the kill has already succeeded; whatever it cannot
  // reclaim yet, the periodic sweep retries.
  void reclaimSessionWorktree(app, sessionId);

  return updated;
}
