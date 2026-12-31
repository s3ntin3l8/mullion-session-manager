import {
  GIT_CONFIG_MAX_ENTRIES,
  GIT_CONFIG_NO_AUTO_GC_ENV,
  GIT_CONFIG_TASK_PUSH_BLOCK_ENV,
  SERVER_ENV_KEYS,
} from "./session-env.js";
import { MAX_SESSION_ENV_ENTRIES } from "./session-limits.js";

// Issue #822 — the reserved-key predicate shared by dock-config.ts's write
// path (throws on a reserved key), project-config.ts's read path (drops one
// leniently), and session-lifecycle.ts's createSessionRecord (throws on a
// reserved key for a DIRECT `POST /api/sessions` caller — dock-config.ts is
// not the only producer of a session's env, and a key reserved here is
// unconditionally reserved regardless of which one supplied it). One
// function, not independently-maintained lists per call site: a key
// reserved here is unconditionally reserved, regardless of whether
// MULLION_SSH_AUTH_SOCK happens to be configured on the host resolving this
// config — a dock control is per-project and may be read on a host with
// different config than the one that will eventually launch it.
//
// Hermes review, this PR — the original version of this comment claimed
// createSessionRecord's reserved-key check was unnecessary because
// "dock-config.ts is the one gate." That was wrong: a full-scope
// `POST /api/sessions` caller never goes through dock-config.ts at all, so
// its `env` reached launch-plan.ts's buildLaunchPlan completely
// unvalidated — silently re-introducing exactly the server-identity vars
// buildSessionEnv()'s scrub exists to strip (session-env.ts's SERVER_ENV_KEYS
// — PORT, DATABASE_URL, SESSIONS_DIR, DB_ENCRYPTION_KEY, the GIT_* keys,
// NODE_ENV, ...), since buildLaunchPlan only re-injects a handful of
// MULLION_*-prefixed keys after applying session.env, not the full list.
const VALID_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_SERVER_ENV_KEYS = new Set<string>(SERVER_ENV_KEYS);
// Issue #1851 — the gc.auto override buildSessionEnv() sets for the session.
// GIT_CONFIG_COUNT is already reserved (it is in SERVER_ENV_KEYS, so the
// scrub removes an ambient one), but the KEY/VALUE pair is not: a session's
// own `env` is applied AFTER buildSessionEnv()'s scrub (launch-plan.ts), so
// without reserving these a session could point index 0 at something else —
// `core.bare=true` being the #1602 hazard again — and turn the gc protection
// off at the same time.
const RESERVED_GIT_CONFIG_NO_AUTO_GC_KEYS = new Set<string>(Object.keys(GIT_CONFIG_NO_AUTO_GC_ENV));
// #2102 — index 1 of the same GIT_CONFIG_* list is the task-push block, so a
// session's own `env` cannot overwrite it either.
const RESERVED_GIT_CONFIG_TASK_PUSH_KEYS = new Set<string>(
  Object.keys(GIT_CONFIG_TASK_PUSH_BLOCK_ENV),
);
// The configured git identity (user.name/user.email), commit.gpgsign and the
// credential helper take the later indices, so every KEY_n/VALUE_n the merged
// list can use is reserved.
const RESERVED_GIT_CONFIG_IDENTITY_KEYS = new Set<string>(
  Array.from({ length: GIT_CONFIG_MAX_ENTRIES }, (_, i) => [
    `GIT_CONFIG_KEY_${i}`,
    `GIT_CONFIG_VALUE_${i}`,
  ]).flat(),
);

export function isReservedSessionEnvKey(key: string): boolean {
  if (key.length === 0) return true;
  if (!VALID_ENV_KEY_PATTERN.test(key)) return true;
  if (key.startsWith("MULLION_")) return true;
  // SSH_AUTH_SOCK (issue #819) — the one non-MULLION_-prefixed var Mullion's
  // own launch-plan.ts conditionally injects. Reserved unconditionally, not
  // just when MULLION_SSH_AUTH_SOCK happens to be configured — see this
  // module's own header comment.
  if (key === "SSH_AUTH_SOCK") return true;
  // Every key buildSessionEnv() strips from the inherited process env
  // (session-env.ts) is reserved too — session.env is applied to a FRESH
  // copy of that scrubbed env, so an unvalidated caller-supplied key here
  // would re-introduce the exact leak the scrub exists to prevent, just
  // from a different source (issue #822, Hermes review).
  if (RESERVED_SERVER_ENV_KEYS.has(key)) return true;
  if (RESERVED_GIT_CONFIG_NO_AUTO_GC_KEYS.has(key)) return true;
  if (RESERVED_GIT_CONFIG_TASK_PUSH_KEYS.has(key)) return true;
  if (RESERVED_GIT_CONFIG_IDENTITY_KEYS.has(key)) return true;
  return false;
}

/**
 * Issue #3555 — whether a caller's `env` leaves room for the `PORT` that
 * `previewPort` adds (resolveCreateSessionEnv below) within the session env
 * cap: an agent host refuses more entries at spawn and on every reattach, so a
 * `previewPort` caller checks this first to refuse with a readable message.
 */
export function hasRoomForPreviewPort(
  env: Record<string, string> | undefined,
  entries = 1,
): boolean {
  return Object.keys(env ?? {}).length + entries <= MAX_SESSION_ENV_ENTRIES;
}

/** Set beside `PORT` when Mullion picked it for a direct dock start
 * (dock-preview-port.ts); `MULLION_` keys are reserved, so no caller can. */
export const PICKED_PORT_ENV_KEY = "MULLION_PICKED_PORT";

/** Set for a new session while `terminal.voice.hostMicrophone` is on; the host
 * that launches it (launch-plan.ts, a remote agent included) then puts the
 * recorder on its PATH. */
export const HOST_MICROPHONE_ENV_KEY = "MULLION_HOST_MICROPHONE";

/**
 * The env a session create launches with (issue #3555): the caller's `env`,
 * refused if it carries a reserved key, plus — only AFTER that check — a
 * branch preview's allocated port as `PORT`. `PORT` is reserved (a
 * server-identity var buildSessionEnv() scrubs), so a branch preview cannot
 * pass it in `env`; `previewPort` is its one exemption, and the result is what
 * sessions.env persists, so a reattach replays the same PORT.
 */
export function resolveCreateSessionEnv(
  env: Record<string, string> | undefined,
  previewPort: number | undefined,
): { ok: true; env: Record<string, string> | undefined } | { ok: false; reservedKey: string } {
  const reservedKey =
    env === undefined ? undefined : Object.keys(env).find(isReservedSessionEnvKey);
  if (reservedKey !== undefined) return { ok: false, reservedKey };
  if (previewPort === undefined) return { ok: true, env };
  return { ok: true, env: { ...env, PORT: String(previewPort) } };
}
