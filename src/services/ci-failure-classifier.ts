// What a red check actually was. A required check that timed out or lost its
// runner is not something a code change fixes, and a human who sees only "CI
// still red" has to open the log to learn that (PR #1289 of another repo sat
// parked for a `panic: test timed out` in a package it never touched). This
// classifies a failed job's log tail so the card can say so and offer a re-run.
//
// Pure: no I/O. The log is untrusted text; anything quoted from it is cut to a
// tight character class and a length cap before it reaches the card.

export type CiFailureKind = "timeout" | "infrastructure" | "failure";

export interface CiFailureClassification {
  kind: CiFailureKind;
  /** Where it happened (a Go package, a job name), when the log names one. */
  where?: string;
}

// Log lines carry a leading timestamp, so none of these is anchored.
const TIMEOUT_PATTERNS = [
  /panic: test timed out after/i,
  /has exceeded the maximum execution time/i,
  /The operation was canceled/i,
  /##\[error\]The job was canceled/i,
];

const INFRASTRUCTURE_PATTERNS = [
  /The runner has received a shutdown signal/i,
  /lost communication with the server/i,
  /No space left on device/i,
  /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND/,
  /connection reset by peer/i,
  /TLS handshake timeout/i,
  /Temporary failure in name resolution|Could not resolve host/i,
  /(?:HTTP|status|error)[ :]+(?:502|503|504)\b|\b(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Time-?out)/i,
];

// A test that ran and failed. When one is present an incidental network line
// in the same log is the test's own output, not the cause.
const REAL_FAILURE_PATTERNS = [
  /--- FAIL:/,
  /AssertionError/,
  /\bFAIL\s+\S+\.(?:test|spec)\./,
  /error TS\d+:/,
  /Expected .* (?:to|but)/,
];

const MAX_WHERE_CHARS = 80;

/** The failing Go package from `FAIL\t<module path>\t600.01s`, module prefix dropped. */
function goPackage(log: string): string | undefined {
  const m = log.match(/^[^\n]*\bFAIL\s+([A-Za-z0-9._/-]+)\s+[\d.]+s\b/m);
  if (!m) return undefined;
  const parts = m[1].split("/");
  // `github.com/owner/repo/internal/httpapi` -> `internal/httpapi`
  const local = parts[0].includes(".") && parts.length > 3 ? parts.slice(3) : parts;
  const where = local.join("/");
  return where.length > 0 && where.length <= MAX_WHERE_CHARS ? where : undefined;
}

/**
 * @param conclusion the check run's conclusion (`timed_out`, `cancelled`, `failure`, ...)
 * @param logTail the failed job's last log lines, or null when it could not be read
 * @param job the check's name, used as `where` when the log names nothing
 */
export function classifyCiFailure(
  conclusion: string | null | undefined,
  logTail: string | null | undefined,
  job?: string,
): CiFailureClassification {
  const log = logTail ?? "";
  const named = (where: string | undefined) => (where ? { where } : {});
  if (conclusion === "timed_out" || conclusion === "cancelled") {
    return { kind: "timeout", ...named(goPackage(log) ?? job) };
  }
  if (TIMEOUT_PATTERNS.some((p) => p.test(log))) {
    return { kind: "timeout", ...named(goPackage(log) ?? job) };
  }
  if (REAL_FAILURE_PATTERNS.some((p) => p.test(log))) return { kind: "failure" };
  if (INFRASTRUCTURE_PATTERNS.some((p) => p.test(log))) {
    return { kind: "infrastructure", ...named(job) };
  }
  return { kind: "failure" };
}

/** The card sentence for a non-real failure, e.g. "CI timed out in internal/httpapi, likely a flake". */
export function ciFailureCause(c: CiFailureClassification): string | null {
  if (c.kind === "failure") return null;
  const where = c.where ? ` in ${c.where}` : "";
  return c.kind === "timeout"
    ? `CI timed out${where}, likely a flake`
    : `CI hit an infrastructure problem${where}, likely a flake`;
}
