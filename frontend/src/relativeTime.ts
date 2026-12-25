// Shared "Nm/Nh/Nd ago" formatter — originally lived only in
// NotificationBell.tsx (for attention timestamps); extracted so
// Settings.tsx's "Last checked" staleness indicator (issue #123) can reuse
// the same behavior instead of duplicating it.
export function formatRelativeAge(epochMs: number): string {
  const deltaSec = Math.max(0, Math.round((Date.now() - epochMs) / 1000));
  if (deltaSec < 45) return "just now";
  const deltaMin = Math.round(deltaSec / 60);
  if (deltaMin < 60) return `${deltaMin}m ago`;
  const deltaHour = Math.round(deltaMin / 60);
  if (deltaHour < 24) return `${deltaHour}h ago`;
  const deltaDay = Math.round(deltaHour / 24);
  return `${deltaDay}d ago`;
}

// The same age where there is no room for "ago" (a narrow task card).
export function formatShortAge(epochMs: number): string {
  const age = formatRelativeAge(epochMs);
  return age === "just now" ? "now" : age.replace(" ago", "");
}

// The forward-looking counterpart of formatRelativeAge — "when will this
// happen" for a deadline in the future (a held-back review's start). A time
// already reached reads as "any moment" rather than a negative duration.
export function formatRelativeUntil(epochMs: number): string {
  const deltaSec = Math.round((epochMs - Date.now()) / 1000);
  if (deltaSec < 45) return "any moment";
  const deltaMin = Math.round(deltaSec / 60);
  if (deltaMin < 60) return `in ${deltaMin}m`;
  const deltaHour = Math.round(deltaMin / 60);
  if (deltaHour < 24) return `in ${deltaHour}h`;
  return `in ${Math.round(deltaHour / 24)}d`;
}

// Local wall-clock HH:MM for an absolute deadline (e.g. a scheduled
// automatic retry). Kept here so absolute formatters have one shared home.
export function formatClockTime(epochMs: number): string {
  const d = new Date(epochMs);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// An ABSOLUTE point in time for a deadline ("resets 01:00"): the local clock
// time, with the weekday when it is not today. Lives here because the timestamp
// guard allows locale-dependent Date formatting only in this module.
export function formatDeadlineTime(epochMs: number, now: Date = new Date()): string {
  const at = new Date(epochMs);
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (at.toDateString() === now.toDateString()) return time;
  return `${at.toLocaleDateString([], { weekday: "short" })} ${time}`;
}
