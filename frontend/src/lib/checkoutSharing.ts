import type { Project, Session } from "../api/index.js";
import { sessionHostId } from "./checkoutContext.js";
import { normalizeAbs } from "./posixPath.js";
import { sessionCheckoutRoot } from "./sessionCheckout.js";

// "The same checkout" for review comments (issue #3981): one project, one
// host, one working-tree root. A session started in a subfolder of the project
// edits the project's checkout, a session in its own worktree does not, and
// the same path on two hosts is two checkouts. `checkoutSessionId` from
// useCheckoutTarget is null for a session working in the project's own
// checkout, so it cannot name the sessions that share a checkout; this key can.

export function checkoutKey(
  session: Pick<Session, "cwd" | "resolvedHostId"> | null,
  project: Pick<Project, "id" | "cwd" | "hostId">,
): string {
  const hostId = session ? sessionHostId(session, project) : project.hostId;
  const root =
    (session ? sessionCheckoutRoot(session, project) : null) ?? normalizeAbs(project.cwd);
  return `${project.id}\0${hostId}\0${root}`;
}

/** Live agent sessions that work in the checkout `key` names, and can take a queued prompt. */
export function sessionsInCheckout(
  key: string,
  sessions: readonly Session[],
  project: Pick<Project, "id" | "cwd" | "hostId">,
): Session[] {
  return sessions.filter(
    (s) =>
      s.projectId === project.id &&
      s.kind === "terminal" &&
      s.status === "active" &&
      Boolean(s.canQueuePrompts) &&
      checkoutKey(s, project) === key,
  );
}
