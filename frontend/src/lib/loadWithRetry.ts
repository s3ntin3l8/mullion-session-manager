// Bounded retry with backoff for a load that must eventually succeed (#1618),
// shared by the workspace list and the settings (#4424). After the last attempt
// it waits for the browser to come online or the tab to become visible, then
// starts a new round.

export const LOAD_MAX_ATTEMPTS = 5;
export const LOAD_RETRY_BASE_MS = 500;

export interface LoadWithRetryOptions {
  load: () => Promise<unknown>;
  onSuccess?: () => void;
  /** A whole round failed. */
  onGiveUp: (err: unknown) => void;
  /** True once something else has loaded it: no further attempts are made. */
  isDone?: () => boolean;
}

/** Starts loading and returns a function that stops it. */
export function loadWithRetry({
  load,
  onSuccess,
  onGiveUp,
  isDone = () => false,
}: LoadWithRetryOptions): () => void {
  let cancelled = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let rearmed = false;
  const rearm = () => {
    if (cancelled || !rearmed || document.visibilityState === "hidden") return;
    disarm();
    if (!isDone()) run(0);
  };
  const disarm = () => {
    rearmed = false;
    window.removeEventListener("online", rearm);
    document.removeEventListener("visibilitychange", rearm);
  };
  const run = (attempt: number) => {
    load().then(
      () => {
        if (!cancelled) onSuccess?.();
      },
      (err: unknown) => {
        if (cancelled || isDone()) return;
        if (attempt + 1 >= LOAD_MAX_ATTEMPTS) {
          onGiveUp(err);
          rearmed = true;
          window.addEventListener("online", rearm);
          document.addEventListener("visibilitychange", rearm);
          return;
        }
        retryTimer = setTimeout(
          () => {
            if (!isDone()) run(attempt + 1);
          },
          LOAD_RETRY_BASE_MS * 2 ** attempt,
        );
      },
    );
  };
  run(0);
  return () => {
    cancelled = true;
    clearTimeout(retryTimer);
    disarm();
  };
}
