// #2940 — Codex states a quota reset in prose ("try again at Nov 4th, 2026
// 3:39 AM"), not a structured field. An unparseable phrase, or a time that
// is already past, is not a hold: the caller keeps the task on the grace
// path instead of parking it.
//
// A short (5-hour) window is stated time-only ("try again at 7:56 PM."): it
// is the next occurrence of that wall-clock time after `now`, so `now` must be
// when the message was produced (the stop_failure event's timestamp), not when
// it is read — read after the reset passed, it would roll a day forward.

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const DATED =
  /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})(?:st|nd|rd|th)?,\s+(\d{4}),?\s+(\d{1,2}):(\d{2})\s*(AM|PM)$/i;

const TIME_ONLY = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i;

const ISO = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)$/;

/**
 * The future instant a Codex rate-limit message says to retry, or null.
 * A zoneless date is the host's local time. `now` anchors a time-only phrase
 * (see the file comment), so pass the message's own timestamp when known.
 */
export function parseCodexResetTime(
  message: string | null | undefined,
  now = new Date(),
): Date | null {
  if (typeof message !== "string") return null;
  const extracted = message.match(/try again at\s+(.+?)\s*$/i);
  if (!extracted) return null;
  const raw = extracted[1].trim().replace(/\.$/, "");

  const dated = raw.match(DATED);
  const timeOnly = dated ? null : raw.match(TIME_ONLY);
  const parsed = dated
    ? parseDated(dated)
    : timeOnly
      ? parseTimeOnly(timeOnly, now)
      : parseIso(raw);
  if (parsed === null || parsed.getTime() <= now.getTime()) return null;
  return parsed;
}

/** 12-hour clock to 0-23, or null for an impossible time. */
function to24h(hour12: number, minute: number, ampm: string): number | null {
  if (hour12 < 1 || hour12 > 12 || minute > 59) return null;
  if (ampm.toUpperCase() === "AM") return hour12 === 12 ? 0 : hour12;
  return hour12 === 12 ? 12 : hour12 + 12;
}

/**
 * The end of the next stated local minute at or after `now`. Codex prints the
 * reset truncated to the minute, so a reset at 19:56:40 reads "7:56 PM"; the
 * end of that minute (19:57:00) is never early, and a turn refused within the
 * minute itself is not read as tomorrow's.
 */
function parseTimeOnly(match: RegExpMatchArray, now: Date): Date | null {
  const minute = Number(match[2]);
  const hour = to24h(Number(match[1]), minute, match[3]);
  if (hour === null) return null;
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute + 1, 0, 0);
  if (date.getTime() <= now.getTime()) date.setDate(date.getDate() + 1);
  return date;
}

function parseDated(dated: RegExpMatchArray): Date | null {
  const month = MONTHS.indexOf(dated[1].toLowerCase());
  const day = Number(dated[2]);
  const year = Number(dated[3]);
  const minute = Number(dated[5]);
  const hour = month < 0 ? null : to24h(Number(dated[4]), minute, dated[6]);
  if (hour === null) return null;
  const date = new Date(year, month, day, hour, minute, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day)
    return null;
  return date;
}

function parseIso(raw: string): Date | null {
  const iso = raw.match(ISO);
  if (!iso) return null;
  const date = new Date(iso[1]);
  if (Number.isNaN(date.getTime())) return null;
  return date;
}
