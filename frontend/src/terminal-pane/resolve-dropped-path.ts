import type { FileDragPayload } from "../lib/fileDrag.js";
import { isWithin, joinAbs, relativeAbs } from "../lib/posixPath.js";
import { sessionCheckoutRoot } from "../lib/sessionCheckout.js";
import { sessionHostId } from "../lib/checkoutContext.js";
import type { Project, Session } from "../api/index.js";

/** What to type into a terminal for a file dragged out of a file tree.
 *
 *  - Same project: the path relative to the session's directory, and the
 *    same file in ITS checkout — a worktree session gets its worktree's copy,
 *    not the main checkout's, whichever tree the file was dragged from.
 *  - Another project (or a session with no project): the absolute path.
 *
 * `target.cwd` is the session's configured directory (null = it inherits the
 * project's) — where the session was started, not necessarily where its shell is
 * now after a `cd`; `target.projectCwd` the project's. Falls back to the absolute path when no
 * sensible relative one exists (the terminal's directory is outside the
 * checkout the file is in). */
export function resolveDroppedPath(
  payload: Pick<FileDragPayload, "projectId" | "path" | "rootCwd">,
  target: { projectId: number | null; cwd: string | null; projectCwd: string | null },
): string {
  const absolute = joinAbs(payload.rootCwd, payload.path);
  if (target.projectId !== payload.projectId || target.projectCwd === null) return absolute;
  const termCwd = target.cwd ?? target.projectCwd;
  // The checkout the terminal sits in: its own worktree, or the project's.
  const checkout =
    sessionCheckoutRoot({ cwd: termCwd }, { cwd: target.projectCwd }) ?? target.projectCwd;
  const sameFile = joinAbs(checkout, payload.path);
  if (!isWithin(checkout, termCwd)) return sameFile;
  const rel = relativeAbs(termCwd, sameFile);
  return rel === "" ? "." : rel;
}

/** The terminal a file was dropped on, as `resolveDroppedPath` wants it — or a
 * refusal when the file is on another host, where its path would be wrong. */
export function droppedPathTarget(
  payload: Pick<FileDragPayload, "hostId">,
  session: Pick<Session, "projectId" | "cwd" | "resolvedHostId"> | undefined,
  project: Pick<Project, "cwd" | "hostId" | "hostCwds"> | undefined,
):
  | { ok: true; projectId: number | null; cwd: string | null; projectCwd: string | null }
  | { ok: false; reason: string } {
  const hostId = session && project ? sessionHostId(session, project) : session?.resolvedHostId;
  if (payload.hostId && hostId && payload.hostId !== hostId) {
    return { ok: false, reason: "That file is on another host than this terminal" };
  }
  // On another host than the project's own, the project lives at that host's path.
  const hostCwd = hostId && hostId !== project?.hostId ? project?.hostCwds?.[hostId] : undefined;
  return {
    ok: true,
    projectId: session?.projectId ?? null,
    cwd: session?.cwd ?? null,
    projectCwd: hostCwd ?? project?.cwd ?? null,
  };
}
