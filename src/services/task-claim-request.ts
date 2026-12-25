// #4228 — asks the watcher to queue "Do next" tasks now rather than at its next
// poll: a slot that frees in between would go to a task queued earlier.
import type { FastifyInstance } from "fastify";

// Keyed by `app.db`, which the routes' encapsulated instances share with the
// watcher's, unlike `app` itself.
const handlers = new WeakMap<FastifyInstance["db"], () => void>();

/** Registers the watcher's claim pass. Returns the unregister function. */
export function onClaimRequest(app: FastifyInstance, handler: () => void): () => void {
  handlers.set(app.db, handler);
  return () => {
    if (handlers.get(app.db) === handler) handlers.delete(app.db);
  };
}

/** A no-op while no watcher runs. */
export function requestDoNextClaim(app: FastifyInstance): void {
  handlers.get(app.db)?.();
}
