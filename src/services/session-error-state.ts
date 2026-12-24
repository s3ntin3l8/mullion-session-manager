// One session's error latch (issue #3274). `errorState`, `errorAt` and
// `errorDetail` used to be three private fields on Session, repeated at every
// reset, restore and `toInfo()` site. They are one value now so a new error
// field (`errorTransient` is the fourth) is a change here, not a 15-line edit
// of pty-manager.ts.
//
// The public names are the persisted ones. `.state.json` and `SessionInfo`
// still store the four as sibling keys; restore and the hook-handler context
// write those keys one at a time. `clear()` is the only place all four go back
// to idle together; writing `errorState` alone also resets `errorTransient`.

import type { StoredFieldSetters } from "./session-state-persistence.js";

export type SessionErrorLatch = "idle" | "api_error" | "tool_failure";

const ERROR_KEYS = ["errorState", "errorAt", "errorDetail", "errorTransient"] as const;
type ErrorKey = (typeof ERROR_KEYS)[number];

export class SessionErrorState {
  errorState: SessionErrorLatch = "idle";
  errorAt: number | null = null;
  errorDetail: string | null = null;
  /** #4399 — see StopFailureHookMessage.transient. */
  errorTransient = false;

  clear(): void {
    this.errorState = "idle";
    this.errorAt = null;
    this.errorDetail = null;
    this.errorTransient = false;
  }

  /** The keys `collectState()` / `SessionInfo` already publish. */
  snapshot(): {
    errorState: SessionErrorLatch;
    errorAt: number | null;
    errorDetail: string | null;
    errorTransient: boolean;
  } {
    return {
      errorState: this.errorState,
      errorAt: this.errorAt,
      errorDetail: this.errorDetail,
      errorTransient: this.errorTransient,
    };
  }

  /** Restore setters. Applying an older `.state.json` still writes each key. */
  setters(): Pick<StoredFieldSetters, ErrorKey> {
    return {
      errorState: (v) => {
        this.errorState = v;
        this.errorTransient = false;
      },
      errorAt: (v) => {
        this.errorAt = v;
      },
      errorDetail: (v) => {
        this.errorDetail = v;
      },
      errorTransient: (v) => {
        this.errorTransient = v;
      },
    };
  }
}

/**
 * Live get/set proxies onto `error` for the hook-handler context. A spread
 * would copy the current values and drop the setters, so the properties are
 * defined on the object the context is.
 */
export function defineErrorHookAccessors<T extends object>(
  target: T,
  error: SessionErrorState,
): T & Pick<SessionErrorState, ErrorKey> {
  for (const key of ERROR_KEYS) {
    Object.defineProperty(target, key, {
      enumerable: true,
      configurable: true,
      get: () => error[key],
      set: (value: SessionErrorState[ErrorKey]) => {
        if (key === "errorState") {
          error.errorState = value as SessionErrorLatch;
          // Belongs to the failure being replaced; stop_failure sets it again.
          error.errorTransient = false;
        } else if (key === "errorTransient") error.errorTransient = value as boolean;
        else if (key === "errorAt") error.errorAt = value as number | null;
        else error.errorDetail = value as string | null;
      },
    });
  }
  return target as T & Pick<SessionErrorState, ErrorKey>;
}
