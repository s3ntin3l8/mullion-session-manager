import { findSsrfBlock, type SsrfBlockedError } from "./pinned-connect.js";

// The error taxonomy of src/services/remote-host-client.ts, in its own module
// so the outbound-channel transport (agent-channel-tunnel.ts) can throw the
// same errors without importing the client. remote-host-client.ts re-exports
// them, so existing imports are unchanged.

/**
 * Read-only POSTs (a mid-request close is reported as plain unreachable, not as an
 * unknown outcome; nothing here retries); every other non-GET request is a mutation. A
 * test pins this list against the `/internal` POST routes, so a new route has
 * to be classified (here, or in the mutation list that test keeps).
 */
const IDEMPOTENT_POST_PATHS =
  /^\/internal\/(sessions\/(live|liveness|[^/]+\/(wait-output|usage))|project-files\/(list|read|stat|search|download)|scaffold-scan|read-files|git-lockfiles|worktrees\/compare-paths|dock-port-check|preview-port)(\?|$)/;

/** `/internal/git-repair` is a read-only plan unless the body says `confirm: true`. */
const GIT_REPAIR_PATH = /^\/internal\/git-repair(\?|$)/;

export function isIdempotentRequest(
  method: string,
  path: string,
  body?: string | Buffer | null,
): boolean {
  if (method === "GET" || method === "HEAD") return true;
  if (method !== "POST") return false;
  if (IDEMPOTENT_POST_PATHS.test(path)) return true;
  if (GIT_REPAIR_PATH.test(path) && body !== undefined && body !== null) {
    try {
      const parsed = JSON.parse(body.toString()) as { confirm?: unknown };
      return parsed.confirm !== true;
    } catch {
      return false;
    }
  }
  return false;
}

export const HOST_AWAITING_APPROVAL_MESSAGE = "host is awaiting approval";

/**
 * Issue #3441 — raised when a direct operation or dispatch targets a host
 * whose `approvedAt` is still null. Maps to HTTP 409.
 */
export class HostAwaitingApprovalError extends Error {
  readonly statusCode = 409 as const;

  constructor(readonly hostId: string) {
    super(HOST_AWAITING_APPROVAL_MESSAGE);
    this.name = "HostAwaitingApprovalError";
  }
}

export class HostUnreachableError extends Error {
  /** Set when this "unreachable" was actually the SSRF guard refusing to
   * connect (issue #250), not a network failure. Without it the two are
   * indistinguishable to every caller — a blocked host would just go red in
   * the hosts panel with nothing to explain why. */
  readonly ssrfBlocked: SsrfBlockedError | null;

  constructor(hostId: string, cause: unknown) {
    // fetch() reports a lookup failure as `TypeError: fetch failed` with the
    // real error on `.cause`, so the useful message is two levels down —
    // hoist it into this message rather than making every log site dig.
    const blocked = findSsrfBlock(cause);
    const detail = blocked
      ? blocked.message
      : cause instanceof Error
        ? cause.message
        : String(cause);
    super(`Host ${hostId} is unreachable: ${detail}`);
    this.name = "HostUnreachableError";
    this.cause = cause;
    this.ssrfBlocked = blocked;
  }
}

/** Issue #2451 — a request over the outbound channel was (or may have been)
 * delivered, and the connection was lost before the response completed, so
 * whether a non-idempotent operation ran is UNKNOWN. A HostUnreachableError so
 * existing "host is down" handling still applies, but never retried by this
 * client or silently repeated on another transport: the caller must check the
 * result (list sessions, git status, ...) before deciding to run it again. */
export class HostOutcomeUnknownError extends HostUnreachableError {
  readonly outcomeUnknown = true as const;

  constructor(hostId: string, cause: unknown) {
    super(hostId, cause);
    this.name = "HostOutcomeUnknownError";
    this.message = `Host ${hostId} lost the outbound connection mid-request; the outcome is unknown and the request was not repeated: ${
      cause instanceof Error ? cause.message : String(cause)
    }`;
  }
}

/**
 * Returns true if the error indicates a mid-request channel disconnect where
 * the operation may or may not have executed on the host. Callers must not retry
 * mutating requests when this returns true without first checking host state.
 */
export function isOutcomeUnknown(err: unknown): err is HostOutcomeUnknownError {
  return (
    err instanceof HostOutcomeUnknownError ||
    (Boolean(err) &&
      typeof err === "object" &&
      "outcomeUnknown" in (err as Record<string, unknown>) &&
      Boolean((err as Record<string, unknown>).outcomeUnknown))
  );
}

/**
 * The ONE wording for an unknown mutation outcome, used by every route and
 * service that reports one (spawn, git writes, uploads, promote, push, ...):
 * the request may have been delivered, so check before retrying. `what` names
 * the operation ("the spawn", "git pull"); `detail` is the optional transport
 * error text.
 */
export function unknownOutcomeText(what: string, detail?: string): string {
  return `Host connection lost mid-request: ${what} MAY HAVE BEEN DELIVERED (outcome unknown); check the state on the host before retrying${
    detail ? ` (${detail})` : ""
  }`;
}

/**
 * The transport error text behind an unknown-outcome error: what belongs in
 * `unknownOutcomeText`'s `detail`. Never the error's own message, which is
 * already a sentence about the outcome (`HostOutcomeUnknownError`: "lost the
 * outbound connection mid-request ... outcome is unknown";
 * `MutationOutcomeUnknownError`: the whole `unknownOutcomeText`), so quoting it
 * would say "MAY HAVE BEEN DELIVERED" twice.
 */
export function unknownOutcomeDetail(err: unknown): string | undefined {
  // `MutationOutcomeUnknownError` wraps a `HostOutcomeUnknownError`, whose own
  // message is again a sentence about the outcome: go down to the transport error.
  let current: unknown = err;
  while (current instanceof Error && isOutcomeUnknown(current) && isOutcomeUnknown(current.cause)) {
    current = current.cause;
  }
  const cause = current instanceof Error ? current.cause : undefined;
  if (cause === undefined || cause === null) return undefined;
  return cause instanceof Error ? cause.message : String(cause);
}

/** The agent responded — it IS reachable — but rejected the request (4xx):
 * a real client-side error (a malformed body, an unknown session id), not
 * a connectivity problem. Distinct from HostUnreachableError so a caller
 * that cares can tell "the agent said no" apart from "couldn't reach it"
 * (e.g. never treat a 4xx as grounds to skip reconciling a host — the host
 * is fine). Existing callers that just want "did this succeed" keep
 * working unchanged since this is still a thrown Error either way. */
export class HostRequestError extends Error {
  constructor(
    hostId: string,
    public readonly statusCode: number,
    // Issue #431, Hermes review on PR #458 — retained (not just folded into
    // the message string) so a caller that wants to forward the agent's
    // actual rejection reason (e.g. a JSON {message} body) to its own
    // response doesn't have to re-parse it back out of `.message`.
    public readonly body: string,
  ) {
    super(`Host ${hostId} rejected the request: HTTP ${statusCode}${body ? ` — ${body}` : ""}`);
    this.name = "HostRequestError";
  }
}

/** The reason a host gave for refusing a request: its JSON body's `message`,
 * else HostRequestError's own message. */
export function hostRequestReason(err: HostRequestError): string {
  try {
    const parsed: unknown = JSON.parse(err.body);
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as { message?: unknown }).message === "string"
    ) {
      return (parsed as { message: string }).message;
    }
  } catch {
    // Not a JSON body — fall back to HostRequestError's own message.
  }
  return err.message;
}

/**
 * #3557 — what a failed spawn tells its caller. A remote host's refusal is its
 * own reason (e.g. "cwd does not exist: /home/me/proj"), named after the host,
 * rather than "Host <uuid> rejected the request: HTTP 422 — {json}".
 */
export function spawnFailureDetail(hostName: string, err: unknown): string | undefined {
  if (err instanceof HostRequestError) return `${hostName}: ${hostRequestReason(err)}`;
  return err instanceof Error ? err.message : undefined;
}

/** The host's RESPONSE outgrew the channel's limit, not the caller's request.
 * Still a 413 `HostRequestError` for callers that only check the status; the
 * preview proxy tells the two apart by class (#2702). */
export class HostResponseTooLargeError extends HostRequestError {
  constructor(hostId: string, body: string) {
    super(hostId, 413, body);
    this.name = "HostResponseTooLargeError";
  }
}

/**
 * Thrown when the outbound channel has no free request slot (the mux cap was
 * reached and none opened within the wait budget, or the peer refused the open
 * for being at its own cap). Distinct from HostUnreachableError so a caller can
 * tell "saturated right now" from "down", but every caller that retries or skips
 * on unreachable must do the same for busy: use `isHostTransientError`.
 */
export class HostBusyError extends Error {
  constructor(hostId: string, cause?: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause ?? "");
    super(`Host ${hostId} is busy: ${detail || "outbound channel concurrency cap reached"}`);
    this.name = "HostBusyError";
    this.cause = cause;
  }
}

/** True for a host that is saturated right now. An `instanceof` check on
 * purpose: duck-typing on a property would match unrelated errors. */
export function isHostBusyError(err: unknown): err is HostBusyError {
  return err instanceof HostBusyError;
}

/**
 * True for a condition that heals by waiting: the host cannot be reached
 * (HostUnreachableError, including an unknown outcome) or is busy. The one
 * predicate for the sites that retry next tick, skip the host, or log at a
 * lower level; do not test `instanceof HostUnreachableError` there.
 */
export function isHostTransientError(err: unknown): err is HostUnreachableError | HostBusyError {
  return err instanceof HostUnreachableError || err instanceof HostBusyError;
}
