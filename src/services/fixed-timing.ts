// Fixed cadences that more than one module reads. A leaf with no imports, so
// test/setup.ts can load it without binding anything a suite mocks.

/** How often exited sessions and tasks are reconciled. */
export const RECONCILE_INTERVAL_MS = 30_000;

/** Seconds between liveness sweeps of the remote hosts; 0 turns them off.
 * Mutable only so the test suite can turn them off or speed them up. */
export const heartbeatTiming = { intervalSeconds: 30 };
