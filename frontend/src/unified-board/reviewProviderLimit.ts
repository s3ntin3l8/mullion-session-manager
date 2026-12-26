// #4096 — the card line for a review the provider's rate limit cut short. The
// reset time is what the provider's own message named (read server-side), shown
// in the viewer's local time, with the day when it is not today.

import { formatDeadlineTime } from "../relativeTime.js";

export interface ReviewProviderLimit {
  /** ISO time the limit lifts; null when the provider's message named none. */
  resetAt: string | null;
  /** #4610 — the reviewer's name, for a review that runs as a session. */
  reviewer?: string;
}

export function reviewProviderLimitText(
  limit: ReviewProviderLimit,
  now: Date = new Date(),
): string {
  const { reviewer } = limit;
  const base = reviewer ? `${reviewer} at its usage limit` : "Review provider rate-limited";
  if (limit.resetAt === null) return base;
  const reset = new Date(limit.resetAt);
  if (Number.isNaN(reset.getTime())) return base;
  const when = formatDeadlineTime(reset.getTime(), now);
  return reviewer ? `${base}, review resumes ${when}` : `${base}, resets ${when}`;
}
