/**
 * `sessions.interrupt` — cancels a CHILD agent's current turn without killing
 * the session, so a parent that sees it going the wrong way can redirect it
 * and keep its context. Its own module because `control-socket-ops-sessions.ts`
 * is at the file-size ceiling.
 *
 * Body: `sessionId` (a child at session scope). Refuses rather than guesses:
 *   - 403/404 for a session that is not the caller's child (the same
 *     `resolveOwnedSessionId` authority `sessions.prompt` uses);
 *   - 409 if the child is `blocked` on a permission / plan / question dialog
 *     (Esc would ANSWER it) or gone;
 *   - 501 if the child's agent declares no interrupt sequence (only Claude Code
 *     and Codex do), or its host's agent is too old for the route;
 *   - 503 if the bytes could not be delivered.
 * On success the child's turn is ended locally (an interrupted turn fires no
 * turn-end hook), so a following `sessions.prompt` with `wait` is accepted.
 */
import { LOCAL_HOST_ID } from "../services/host-registry.js";
import { resolveBackend } from "../services/session-backend.js";
import { deliverInterrupt } from "../services/session-interrupt.js";
import { resolveOwnedSessionId } from "../services/control-session-authority.js";
import { bad, type OpSpec } from "./control-socket-core.js";
import {
  NOT_LOCAL_MESSAGE,
  adoptLocalChild,
  childHostId,
  refuseIfBlockedOrGone,
} from "./control-socket-support.js";

export const interruptOps: Record<string, OpSpec> = {
  "sessions.interrupt": {
    scopes: ["full", "session"],
    handler: async ({ app, conn, body, reply }) => {
      const target = resolveOwnedSessionId(app, conn, body, { childOnly: true });
      if (!target.ok) {
        reply(target.reply);
        return;
      }
      const id = target.id;
      const hostId = childHostId(app, id);
      if (hostId !== LOCAL_HOST_ID) {
        // The child's PTY is on another host; what the primary can still decide
        // itself is whether Esc is safe, from a fresh read of the child's status.
        const refusal = await refuseIfBlockedOrGone(app, id);
        if (refusal) {
          reply(refusal);
          return;
        }
        const outcome = await resolveBackend(app, hostId).interrupt(id);
        reply(
          outcome.ok
            ? { ok: true, status: 200, result: { interrupted: true } }
            : bad(outcome.status, outcome.error),
        );
        return;
      }
      const unverifiable = await adoptLocalChild(app, id);
      if (unverifiable) {
        reply(unverifiable);
        return;
      }
      const delivery = await deliverInterrupt(app, id, {
        notRunning: NOT_LOCAL_MESSAGE,
        check: async () => {
          const refusal = await refuseIfBlockedOrGone(app, id);
          return refusal && !refusal.ok
            ? { status: refusal.status ?? 500, error: refusal.error ?? "refused" }
            : null;
        },
      });
      reply(
        delivery.ok
          ? { ok: true, status: 200, result: { interrupted: true } }
          : bad(delivery.status, delivery.error),
      );
    },
  },
};
