// For code under test that waits out real deadlines (seconds of setTimeout,
// measured with Date.now()): drive them on a fake clock instead. setImmediate
// stays real, so fake children and real I/O still make progress. The caller
// restores with vi.useRealTimers().
import { vi } from "vitest";

export function useFakeClock(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
}

/** Advances the fake clock timer by timer until `pending` settles. */
export async function runOnFakeClock<T>(pending: Promise<T>): Promise<T> {
  let settled = false;
  const tracked = pending.finally(() => {
    settled = true;
  });
  tracked.catch(() => {});
  while (!settled) {
    await new Promise((resolve) => setImmediate(resolve));
    if (!settled) await vi.advanceTimersToNextTimerAsync();
  }
  return tracked;
}
