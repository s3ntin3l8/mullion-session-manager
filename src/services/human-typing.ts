// A queued human prompt must not be typed into a terminal the human is typing in: it would
// merge with their half-typed input. `Session.lastUserInputAt` is set by keystrokes from
// the dashboard terminal only (an agent's own input never touches it), so it is the signal.
//
// Local sessions only: a session on another host keeps that stamp on its host, which the
// primary does not read.
import type { FastifyInstance } from "fastify";

/** How long after the last keystroke a human is still taken to be typing. */
export const HUMAN_TYPING_QUIET_MS = 10_000;

export function humanTypedRecently(
  app: FastifyInstance,
  id: string,
  now: number = Date.now(),
): boolean {
  const at = app.pty.get(id)?.lastUserInputAt;
  return at !== null && at !== undefined && now - at < HUMAN_TYPING_QUIET_MS;
}
