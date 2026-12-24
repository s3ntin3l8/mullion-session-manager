// Keeping an open dashboard's copy of the server's settings current (#4376):
// reading them without undoing a change the user is making, and deciding when
// to read them again.

import { api } from "../api/index.js";
import type { AppSettings } from "../api/index.js";
import { settingsWritesSettled, settingsWritesStarted } from "../api/settingsWrites.js";
import { isPlainObject } from "../settingsMerge.js";

const REFETCH_DEBOUNCE_MS = 250;
// A return to the app usually finds the socket closed or about to close; the
// wait lets its reopening and the return share one request.
const RETURN_DELAY_MS = 500;
const RECONNECT_WAIT_MS = 3000;

/** `next`, with every part that is equal to `prev`'s replaced by `prev`'s own
 * object, so an unchanged value keeps its identity. Returns `prev` itself when
 * nothing differs. */
export function shareUnchanged<T>(prev: T, next: T): T {
  if (Object.is(prev, next)) return prev;
  const isArray = Array.isArray(prev) && Array.isArray(next);
  if (!isArray && !(isPlainObject(prev) && isPlainObject(next))) return next;
  const before = prev as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  const result = (isArray ? [] : {}) as Record<string, unknown>;
  const keys = Object.keys(after);
  let same = keys.length === Object.keys(before).length;
  for (const key of keys) {
    const known = Object.hasOwn(before, key);
    result[key] = known ? shareUnchanged(before[key], after[key]) : after[key];
    if (!known || result[key] !== before[key]) same = false;
  }
  return same ? prev : (result as T);
}

/** Returns a function that reads the settings and hands them to `apply`. It
 * reads again when a PATCH was sent while it was reading, and drops a response
 * older than one already applied. A failed read rejects. */
export function createSettingsReader(apply: (fetched: AppSettings) => void): () => Promise<void> {
  let requested = 0;
  let applied = 0;
  return async () => {
    for (;;) {
      const writing = settingsWritesSettled();
      if (writing) {
        await writing;
        continue;
      }
      const seq = ++requested;
      const writes = settingsWritesStarted();
      const fetched = await api.getSettings();
      if (seq < applied) return;
      if (writes !== settingsWritesStarted()) continue;
      applied = seq;
      apply(fetched);
      return;
    }
  };
}

export interface SettingsRefetchTriggers {
  /** The server said the settings changed. */
  changed: () => void;
  /** The live connection dropped. */
  dropped: () => void;
  /** The live connection opened again after a drop. */
  reopened: () => void;
  dispose: () => void;
}

/** One debounced refetch for everything that can make the settings stale: the
 * server's frame, a reopened connection and a return to a hidden page. */
export function watchSettings(
  refetch: () => void,
  connection: { isOpen: () => boolean; reconnectNow: () => void },
): SettingsRefetchTriggers {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const schedule = (delay: number) => {
    cancel();
    timer = setTimeout(() => {
      timer = null;
      refetch();
    }, delay);
  };
  const onVisibilityChange = () => {
    if (document.visibilityState !== "visible") return;
    if (connection.isOpen()) {
      schedule(RETURN_DELAY_MS);
    } else {
      schedule(RECONNECT_WAIT_MS);
      connection.reconnectNow();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  return {
    changed: () => schedule(REFETCH_DEBOUNCE_MS),
    dropped: () => {
      if (timer) schedule(RECONNECT_WAIT_MS);
    },
    reopened: () => {
      // A hidden page reads when it is shown again.
      if (document.visibilityState === "visible") schedule(REFETCH_DEBOUNCE_MS);
    },
    dispose: () => {
      cancel();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    },
  };
}
