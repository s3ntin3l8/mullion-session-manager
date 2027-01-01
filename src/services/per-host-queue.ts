import type { FastifyInstance } from "fastify";

/**
 * One send per host at a time, so an older value can never land after a newer
 * one. Keyed by the PtyManager: every encapsulated `app` shares it. With
 * nothing in flight, `run` starts before this returns.
 */
export function perHostQueue() {
  const inFlight = new WeakMap<object, Map<string, Promise<unknown>>>();
  return <T>(app: FastifyInstance, hostId: string, run: () => Promise<T>): Promise<T> => {
    let pending = inFlight.get(app.pty);
    if (!pending) inFlight.set(app.pty, (pending = new Map()));
    const queue = pending;
    const next = (queue.get(hostId)?.then(run, run) ?? run()).finally(() => {
      if (queue.get(hostId) === next) queue.delete(hostId);
    });
    queue.set(hostId, next);
    return next;
  };
}
