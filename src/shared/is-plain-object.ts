// Issue #3693 — one copy of the plain-object guard that six modules used to
// write out for themselves. Pure and dependency-free: the backend and the
// frontend (frontend/src/settingsMerge.ts, which re-exports it) both import it.

/** A non-null, non-array object — what a JSON object parses to. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
