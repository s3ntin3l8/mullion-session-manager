// Which settings PATCHes are in flight (#4376). A refetch of the settings has to
// wait for them and notice any that started while it ran, whoever sent them:
// not every writer goes through the store's debounced updateSettings.

const inFlight = new Set<Promise<unknown>>();
let started = 0;

export function trackSettingsWrite<T>(write: Promise<T>): Promise<T> {
  started++;
  inFlight.add(write);
  const done = () => void inFlight.delete(write);
  write.then(done, done);
  return write;
}

/** How many writes have been sent so far. */
export function settingsWritesStarted(): number {
  return started;
}

/** Resolves once no write is in flight, or `null` when none is. */
export function settingsWritesSettled(): Promise<unknown> | null {
  return inFlight.size === 0 ? null : Promise.allSettled([...inFlight]);
}
