// Moved here from routes/project-docker.ts (#3051) so a service can use it
// too; project-docker.ts re-exports it for its own callers and tests.
// Issue #1182 — a generic keyed async mutex: calls for the SAME key run one
// at a time, in order; calls for different keys never wait on each other.
// Each key gets its own promise CHAIN, not a coalescing cache — a later
// call for a key waits for the earlier one to fully SETTLE before its own
// `fn` runs, rather than sharing the earlier call's result (a coalescing
// map, the shape git-status.ts/docker-service-detect.ts use elsewhere in
// this repo, would hand both callers the same result — wrong here, since
// startStackSession's second caller needs to see `reused: true`, not
// whatever the first caller got).
//
// A module-level export (rather than defined inline in projectsRoute's
// closure, where it originally lived) specifically so it's unit-testable
// with fully controlled promises — see test/routes/projects-docker.test.ts.
// The check-then-create race this exists to close (findActiveStackSession's
// select, then createSessionRecord's insert) is a single-microtask-wide
// window in a synchronous-SQLite codebase, which two `app.inject()` calls
// racing under `Promise.all` don't reliably land in — Hermes review, PR
// #1182: that HTTP-level test passed even with a reverted fix on one host,
// because the two requests never actually interleaved there. A direct test
// against this function needs no such luck.
//
// No timeout on a queued `fn()` — a caller stuck behind a hung `fn()` waits
// indefinitely. For `startStackSession`'s own use (routes/project-docker.ts), the unbounded wait
// is inherited from `listOwnedScopes`'s `systemctl --user list-units` spawn
// (session-process.ts), which has no timeout at all — `isMasterAlive`
// already depended on that being fast; this lock just makes a hang there
// block every OTHER stack action on the same compose project too, not only
// the one that triggered it. Deliberately not worked around here: racing a
// timeout against `fn()` and moving on while it's still running would let a
// second `fn()` start before the first's insert completes — reopening the
// exact race this lock exists to close, just narrowed to the rare hang case
// instead of closed. The correct fix is a timeout in `listOwnedScopes`
// itself, which resolves for every caller of isMasterAliveState/
// isMasterAliveStateBatch/isMasterAliveBatch, not just this one — landed in
// issue #1232. That fix
// converts a hang into a fast, confident "unknown," which is exactly what
// findActiveStackSession/startStackSession (routes/project-docker.ts) now consult via
// `app.pty.isMasterAliveState` rather than the single-id `isMasterAlive`
// boolean that existed at the time (removed, issue #1265) — that function's
// own `?? false` posture would otherwise have folded a merely-slow D-Bus
// round trip into the same branch as a session that's actually dead.
export function createKeyedLock(): <T>(key: string, fn: () => Promise<T>) => Promise<T> {
  const locks = new Map<string, Promise<unknown>>();
  return function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    // `previous` is always this same function's own `tail` below, which is
    // built to never reject — so `fn` only ever runs as the onFulfilled
    // handler here, never as onRejected.
    const run = previous.then(fn);
    // Swallow so a failed run doesn't become an unhandled rejection via the
    // map entry alone — the caller's own `run` promise still rejects.
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    locks.set(key, tail);
    tail.finally(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    return run;
  };
}
