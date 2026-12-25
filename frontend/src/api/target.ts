// Which checkout of a project a git or file request works on: a session's, the
// project's checkout on a named host, or (`undefined`) the project's own.
// The server refuses a request that names both.

export type HostTarget = { hostId: string; sessionId?: never };
export type CheckoutTarget = { sessionId: number; hostId?: never } | HostTarget | undefined;

export function sessionTarget(sessionId: number | undefined): CheckoutTarget {
  return sessionId === undefined ? undefined : { sessionId };
}

/** `sessionId=…` / `hostId=…`, or `""` for the project's own checkout. */
export function targetParam(target: CheckoutTarget): string {
  if (target === undefined) return "";
  return target.hostId === undefined
    ? `sessionId=${target.sessionId}`
    : `hostId=${encodeURIComponent(target.hostId)}`;
}

/** A request path with the target appended to whatever query it already has. */
export function withTarget(url: string, target: CheckoutTarget): string {
  const param = targetParam(target);
  return param === "" ? url : `${url}${url.includes("?") ? "&" : "?"}${param}`;
}
