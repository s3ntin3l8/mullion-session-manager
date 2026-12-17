import type { FastifyInstance } from "fastify";
import { getAdapterInterruptSequence } from "./hook-adapters/index.js";
import { withPromptLock, type PromptRefusal } from "./session-prompt.js";

// Cancels a running agent's CURRENT turn — the "lead agent redirects a worker"
// primitive behind `sessions.interrupt`. It writes the adapter's declared cancel
// sequence (Esc for Claude Code and Codex) through Session.writeAgentInput, not
// write(): a parent's interrupt is not the human acknowledging the child's
// pending attention. The SAME delivery runs on whichever host owns the PTY: the
// control socket calls it for a local child, and the agent's
// `/internal/sessions/:id/interrupt` route calls it for a remote one.

export type InterruptDelivery = { ok: true } | ({ ok: false } & PromptRefusal);

/** What `SessionBackend.interrupt` reports. */
export type InterruptOutcome = InterruptDelivery;

/**
 * Interrupts session `id` on THIS process's PtyManager.
 *
 * `check` is the caller's gate on whether Esc is safe right now — the control
 * socket injects its blocked/gone check, because Esc on a permission, plan or
 * question dialog would ANSWER it (the agent route passes none: the primary
 * already decided from the derived status before it proxied the call). It runs
 * under the per-session prompt lock, so it cannot interleave with a prompt that
 * has typed its body and not yet pressed Enter.
 */
export async function deliverInterrupt(
  app: FastifyInstance,
  id: string,
  opts: { notRunning: string; check?: () => Promise<PromptRefusal | null> },
): Promise<InterruptDelivery> {
  const refuse = (r: PromptRefusal): InterruptDelivery => ({ ok: false, ...r });
  const initial = app.pty.get(id);
  if (!initial || !initial.isAlive) return refuse({ status: 409, error: opts.notRunning });
  return withPromptLock(initial, async (): Promise<InterruptDelivery> => {
    const session = app.pty.get(id);
    if (session !== initial || !session.isAlive) {
      return refuse({ status: 409, error: opts.notRunning });
    }
    const sequence = getAdapterInterruptSequence(session.command);
    if (sequence === null) {
      return refuse({
        status: 501,
        error: "interrupt is not supported for this session's agent",
      });
    }
    const refusal = await opts.check?.();
    if (refusal) return refuse(refusal);
    if (!session.writeAgentInput(sequence)) {
      return refuse({
        status: 503,
        error: "the interrupt was not delivered (write backpressure or no live process)",
      });
    }
    // An interrupted turn fires no turn-end hook: end it here, so the session
    // stops reading as mid-turn and a following prompt + wait is accepted.
    session.endAgentTurn();
    return { ok: true };
  });
}
