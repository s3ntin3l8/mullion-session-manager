// Issue #4016 — the Max task workers field's parsing, apart from the component.

/** The parsed field: a limit, null for "no limit", or undefined for an invalid entry. */
export function parseMaxTaskWorkers(text: string): number | null | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value >= 1 ? value : undefined;
}
