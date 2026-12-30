/**
 * A forced re-read (#4881) is never answered by a read that was already running
 * when it was asked for: it waits for that one, then reads again. Callers that
 * ask before the new read starts share it.
 */
export function createForcedRead<T>(read: (key: string) => Promise<T>) {
  const latest = new Map<string, Promise<T>>();
  const waiting = new Map<string, Promise<T>>();
  return (key: string, running?: Promise<unknown> | null): Promise<T> => {
    let next = waiting.get(key);
    if (next) return next;
    next = Promise.allSettled([latest.get(key), running]).then(() => {
      waiting.delete(key);
      return read(key);
    });
    waiting.set(key, next);
    latest.set(key, next);
    return next;
  };
}
