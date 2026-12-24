/**
 * The agent's time budget for stopping a session (#4328), in its own module so
 * the primary's client (remote-host-sessions.ts) can size its request to the
 * agent's worst case without importing pty-manager.ts or a scope backend.
 */

/** How long `PtyManager.terminate` waits for a spawn still in flight. */
export const TERMINATE_SPAWN_WAIT_MS = 35_000;

/** Windows: reading the process table to find a session's master. */
export const PROCESS_TABLE_TIMEOUT_MS = 15_000;

/** Windows: `taskkill /T /F` on that master. */
export const TASKKILL_TIMEOUT_MS = 10_000;
