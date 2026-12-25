// The share of a host's cores and memory that all its background sessions get
// together (issue #4205). Shared so the Settings page shows the same numbers
// the host applies.

export const DEFAULT_BACKGROUND_CPU_PERCENT = 70;
export const DEFAULT_BACKGROUND_MEMORY_PERCENT = 70;
/** How much of the host background sessions may use while the rest is idle (#4344). */
export const DEFAULT_BACKGROUND_BORROW_PERCENT = 90;
export const MIN_BACKGROUND_PERCENT = 10;
export const MAX_BACKGROUND_PERCENT = 100;

/** A settable percentage: a whole number from 10 to 100. */
export function isBackgroundPercent(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_BACKGROUND_PERCENT &&
    value <= MAX_BACKGROUND_PERCENT
  );
}

/** How many whole cores `percent` of `totalCores` is, at least one. */
export function backgroundCpuCores(totalCores: number, percent: number): number {
  return Math.max(1, Math.floor((totalCores * percent) / 100));
}

/** The most cores background sessions may use while the rest is idle: never below `guaranteed`. */
export function borrowCeiling(
  logicalCores: number,
  guaranteed: number,
  borrowPercent: number = DEFAULT_BACKGROUND_BORROW_PERCENT,
): number {
  return Math.max(guaranteed, Math.floor((logicalCores * borrowPercent) / 100));
}
