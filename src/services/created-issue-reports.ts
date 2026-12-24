// Issue #4323 — an agent host has no database, so it cannot record a session's
// `issue_created` hook message (task-follow-up.ts). It forwards the report to
// the primary as its own frame on the events stream the primary subscribes to
// (remote-event-subscriber.ts). Live only: a report sent while no subscription
// is open is dropped, and that follow-up waits for a human Approve.
import type { FastifyInstance } from "fastify";

export interface CreatedIssueReport {
  type: "issue_created";
  /** The reporting session, from the hook handshake. */
  sessionId: number;
  url: string;
}

type Listener = (report: CreatedIssueReport) => void;

// Keyed by `app.pty`, not `app`: the internal routes get an encapsulated child
// of the instance the hooks plugin publishes on.
const listeners = new WeakMap<object, Set<Listener>>();

export function onCreatedIssue(app: FastifyInstance, listener: Listener): () => void {
  const set = listeners.get(app.pty) ?? new Set<Listener>();
  listeners.set(app.pty, set.add(listener));
  return () => {
    set.delete(listener);
  };
}

export function publishCreatedIssue(app: FastifyInstance, sessionId: number, url: string): void {
  for (const listener of listeners.get(app.pty) ?? []) {
    listener({ type: "issue_created", sessionId, url });
  }
}

export function isCreatedIssueReport(value: unknown): value is CreatedIssueReport {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return v.type === "issue_created" && Number.isInteger(v.sessionId) && typeof v.url === "string";
}
