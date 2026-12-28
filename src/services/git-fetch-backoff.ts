/**
 * Retry delay for a clone whose BACKGROUND fetch failed (issue #4061).
 *
 * A fetch that cannot succeed (timed out, no repository, bad credentials) would
 * otherwise be retried every tick, forever. Each consecutive failure doubles the wait before the
 * next background attempt, up to a few hours; a success resets it. In memory
 * only, keyed by clone (`<hostId>:<resolved cwd>`, like git-clone-busy.ts) so one
 * clone's state never leaks into another's. The manual Fetch button does not
 * consult it. An offline host's managed checkout is skipped, not recorded here.
 */
import path from "node:path";

const BASE_DELAY_MS = 5 * 60_000;
const MAX_DELAY_MS = 4 * 60 * 60_000;
/** An entry this long past its retry time is dropped (a removed project's). */
const STALE_AFTER_MS = 24 * 60 * 60_000;

interface State {
  failures: number;
  retryAt: number;
}
const states = new Map<string, State>();

const keyOf = (hostId: string, cwd: string) => `${hostId}:${path.resolve(cwd)}`;

/** Records a failure; returns the delay before the next background attempt. */
export function recordFetchFailure(hostId: string, cwd: string, now = Date.now()): number {
  for (const [k, s] of states) if (now - s.retryAt > STALE_AFTER_MS) states.delete(k);
  const key = keyOf(hostId, cwd);
  const failures = (states.get(key)?.failures ?? 0) + 1;
  const delay = Math.min(BASE_DELAY_MS * 2 ** (failures - 1), MAX_DELAY_MS);
  states.set(key, { failures, retryAt: now + delay });
  return delay;
}

export function recordFetchSuccess(hostId: string, cwd: string): void {
  states.delete(keyOf(hostId, cwd));
}

export function isFetchBackedOff(hostId: string, cwd: string, now = Date.now()): boolean {
  const s = states.get(keyOf(hostId, cwd));
  return s !== undefined && now < s.retryAt;
}

export function clearFetchBackoff(): void {
  states.clear();
}
