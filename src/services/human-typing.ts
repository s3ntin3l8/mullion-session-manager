// A queued human prompt must not be typed into a terminal the human is typing in: it would
// merge with their half-typed input. `Session.lastGenuineUserInputAt` is the signal: set by
// terminal-channel writes that pass `isGenuineUserInput` (keystrokes, pastes, and raw bytes
// from `sessions.input`), never by an agent's own prompt or by the automated terminal-protocol
// replies (OSC colour answers, theme pushes) that share the same channel.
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
  const at = app.pty.get(id)?.lastGenuineUserInputAt;
  return at !== null && at !== undefined && now - at < HUMAN_TYPING_QUIET_MS;
}
