/**
 * Poll `check` until it returns true, or throw after `timeoutMs` of wall-clock
 * time (#1782: a count of event-loop turns runs out in microseconds, so it fails
 * on a loaded host). Needs the real `setTimeout` and `Date`.
 */
export async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (await check()) return;
  throw new Error(`condition never became true within ${timeoutMs}ms`);
}
