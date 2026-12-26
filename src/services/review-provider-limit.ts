import { parseClaudeCodeResetTime } from "./claude-reset-time.js";

// #4096 — a review run that ended because the review provider (Hermes) is
// rate-limited is an outage, not a verdict: nothing was reviewed, no round was
// spent, and the worker has nothing to fix. This module only recognises it and
// reads the reset time; the reconciler owns what happens next.

/** How long past the provider's reset time the automatic retry waits. */
export const PROVIDER_RETRY_MARGIN_MS = 2 * 60_000;

// Only explicit markers: an HTTP 429, or the provider's own usage/rate-limit
// wording. A failed review with any other error is a crashed run, never an outage.
const LIMIT_MARKERS: readonly RegExp[] = [
  /\bHTTP[\s/]*429\b/i,
  /\busage limit (?:has been |was )?(?:reached|exceeded|hit)\b/i,
  /\brate[\s-]?limit(?:ed| exceeded| reached)?\b/i,
  /\btoo many requests\b/i,
];

export interface ProviderLimit {
  /** When the provider says the limit lifts; null when its message carried no time. */
  resetAt: Date | null;
}

const RELATIVE_RE =
  /\bresets?\s+in\s+(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?(?![\w])/gi;

/**
 * The reset time inside a provider's rate-limit message: a relative "resets in
 * 10h 47m" when there is one (no timezone to guess), else the last absolute
 * "resets at 01:00" / "resets 6:30pm (Europe/Berlin)" (a time without a zone
 * is read in the server's own). Null when the message has neither, or the time
 * it names is not in the future.
 */
export function parseProviderResetAt(message: string, now: Date): Date | null {
  let relativeMs: number | null = null;
  for (const m of message.matchAll(RELATIVE_RE)) {
    const [, d, h, min] = m;
    if (d === undefined && h === undefined && min === undefined) continue;
    relativeMs = ((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(min ?? 0)) * 60_000;
    break;
  }
  if (relativeMs !== null) return new Date(now.getTime() + relativeMs);

  const at = [...message.matchAll(/\bresets?\s+(?:at\s+)?[^\n.;]*/gi)].pop();
  if (!at) return null;
  // "resets at 01:00 UTC" -> the parenthesized zone the shared parser reads.
  const text = at[0].replace(/\s+(UTC|GMT)\s*$/i, " (UTC)");
  const parsed = parseClaudeCodeResetTime(text, now);
  return parsed !== null && parsed.getTime() > now.getTime() ? parsed : null;
}

/**
 * Whether a failed run's error is the provider's rate limit. Reads the run's
 * own `error` only, never its reply: a review of a rate-limit fix quotes
 * "HTTP 429" and "usage limit" in its findings.
 */
export function classifyProviderLimit(
  run: { status: string; error?: string },
  now: Date = new Date(),
): ProviderLimit | null {
  if (run.status !== "failed") return null;
  const error = run.error?.trim();
  if (!error || !LIMIT_MARKERS.some((re) => re.test(error))) return null;
  return { resetAt: parseProviderResetAt(error, now) };
}

/**
 * Is this task's review held by a provider rate limit? True while the run or
 * session the limit was recorded against is still the task's current one, and
 * for a task with no review that waits on another task's held session (#4610).
 */
export function isReviewProviderLimited(task: {
  status: string;
  reviewSessionId: number | null;
  reviewRunId: string | null;
  reviewProviderLimitedRunId: string | null;
  reviewProviderLimitedSessionId: number | null;
}): boolean {
  if (task.status !== "reviewing") return false;
  if (task.reviewRunId !== null) return task.reviewProviderLimitedRunId === task.reviewRunId;
  const held = task.reviewProviderLimitedSessionId;
  return (
    typeof held === "number" && (task.reviewSessionId === null || task.reviewSessionId === held)
  );
}

/**
 * Is the one automatic retry due? Only for a known reset time that has passed
 * (plus the margin) and that is later than the window already retried, so a
 * limit that stays active is attempted once per window, never in a loop.
 */
export function providerRetryDue(
  task: { reviewProviderResetAt: Date | null; reviewProviderRetriedResetAt: Date | null },
  now: number,
): boolean {
  const reset = task.reviewProviderResetAt;
  if (reset === null) return false;
  if (now < reset.getTime() + PROVIDER_RETRY_MARGIN_MS) return false;
  const retried = task.reviewProviderRetriedResetAt;
  return retried === null || reset.getTime() > retried.getTime();
}
