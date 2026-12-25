// Issue #4392 — how a running update's step reads, for the primary's own update
// and for an agent host's. `elapsedSeconds` comes from the updating host: the
// browser never compares its own clock with that host's. An older agent sends
// none, and its step reads as it always has.
import type { UpdateStatus } from "../api/index.js";

export const SLOW_INSTALL_HINT = "This can take several minutes on a busy host.";

const HINT_AFTER_SECONDS = 120;

export function updatePhaseText({ phase, elapsedSeconds }: UpdateStatus): string {
  if (elapsedSeconds === undefined) return `${phase}…`;
  const label = `${phase.charAt(0).toUpperCase()}${phase.slice(1)}…`;
  const minutes = Math.floor(elapsedSeconds / 60);
  return minutes < 1 ? label : `${label} ${minutes} min`;
}

export function showSlowInstallHint({ phase, elapsedSeconds }: UpdateStatus): boolean {
  return phase === "installing" && (elapsedSeconds ?? 0) >= HINT_AFTER_SECONDS;
}
