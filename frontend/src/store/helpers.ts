import type { NotificationEvent, Theme as ThemePreference } from "../api/index.js";
import { STORAGE_KEYS, readJSON, readNumber, readString } from "../lib/persistedState.js";
import {
  DEFAULT_RIGHT_SIDEBAR_VIEW,
  EVENTS_PER_SESSION_CAP,
  RIGHT_SIDEBAR_DEFAULT_WIDTH,
  RIGHT_SIDEBAR_MAX_WIDTH,
  RIGHT_SIDEBAR_MIN_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_MAX_WIDTH,
} from "./constants.js";
import type { ResolvedTheme, ViewMode } from "./types.js";

/**
 * Runs one refresh at a time. A call that arrives during a run shares ONE
 * further run that starts after it, never the running one: a caller that just
 * wrote something must not get a response from before its own write (#1008,
 * PR #477). That further run does not inherit the running one's failure;
 * `beforeQueued` may throw to skip it.
 */
export function createRefreshQueue() {
  let active: Promise<void> | null = null;
  let queued: Promise<void> | null = null;
  return {
    run(refresh: () => Promise<void>, beforeQueued?: () => void): Promise<void> {
      const start = () =>
        (active = refresh().finally(() => {
          active = null;
        }));
      if (!active && !queued) return start();
      return (queued ??= (active ?? Promise.resolve())
        .catch(() => {})
        .then(() => {
          queued = null;
          beforeQueued?.();
          return start();
        }));
    },
    resetForTests() {
      active = queued = null;
    },
  };
}

/** How long the ended rows of a list are kept before they are loaded again. */
const FULL_LIST_MAX_AGE_MS = 10 * 60_000;
/** When a list `refreshList` returned was last loaded in full. */
const fullLoadedAt = new WeakMap<object, number>();
let endedRowsChangedAt = 0;

/** Call after deleting or changing rows that may have ended: the next refresh
 * of either list loads everything, also when a refresh is running now. */
export function endedRowsChanged(): void {
  endedRowsChangedAt = Date.now();
}

/**
 * Refresh a list whose ended rows (killed sessions, archived tasks) pile up
 * and rarely change: load the open rows and keep the ended ones of `known`.
 * Loads everything when an open row is gone (it ended, or was deleted), when
 * `known` did not come from here (first load, a local edit), after
 * `endedRowsChanged`, and every ten minutes, which picks up another client's
 * change to a row that had already ended.
 */
export async function refreshList<T extends { id: number }>(
  known: T[],
  isEnded: (row: T) => boolean,
  loadOpen: () => Promise<T[]>,
  loadAll: () => Promise<T[]>,
): Promise<T[]> {
  const fullAt = fullLoadedAt.get(known) ?? 0;
  if (fullAt > endedRowsChangedAt && Date.now() - fullAt < FULL_LIST_MAX_AGE_MS) {
    const open = await loadOpen();
    const openIds = new Set(open.map((row) => row.id));
    const others = known.filter((row) => !openIds.has(row.id));
    if (others.every(isEnded)) {
      const rows = [...open, ...others];
      fullLoadedAt.set(rows, fullAt);
      return rows;
    }
  }
  const startedAt = Date.now();
  const rows = await loadAll();
  fullLoadedAt.set(rows, startedAt);
  return rows;
}

/**
 * Task Master is OFF, and known to be (#2461): settings and server-info have
 * both loaded. `taskMasterEnabled` starts false and stays so until they do, so
 * a check on it alone would treat every cold start as "off" and throw away a
 * persisted Tasks view for a user who has Task Master on.
 */
export function taskMasterKnownOff(s: {
  settingsLoaded: boolean;
  taskMasterEnv: unknown;
  taskMasterEnabled: boolean;
}): boolean {
  return s.settingsLoaded && s.taskMasterEnv !== null && !s.taskMasterEnabled;
}

/**
 * The Tasks view has no rail button while Task Master is off, so opening it
 * would leave a drawer with nothing highlighted and only an "off" note in it:
 * a request for its list opens the default view instead. A task's own detail
 * still opens there (`openRightSidebarTask`) — Reject and Give up stay usable
 * while Task Master is off, by design (TaskActions.tsx).
 */
export function guardTasksView<V extends string>(
  view: V,
  s: Parameters<typeof taskMasterKnownOff>[0],
): V | typeof DEFAULT_RIGHT_SIDEBAR_VIEW {
  return view === "tasks" && taskMasterKnownOff(s) ? DEFAULT_RIGHT_SIDEBAR_VIEW : view;
}

export function readStoredSidebarWidth(): number {
  const parsed = readNumber(STORAGE_KEYS.sidebarWidth, SIDEBAR_MIN_WIDTH);
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, parsed));
}

export function clampRightSidebarWidth(value: number): number {
  return Math.max(RIGHT_SIDEBAR_MIN_WIDTH, Math.min(RIGHT_SIDEBAR_MAX_WIDTH, value));
}

export function readStoredRightSidebarWidth(): number {
  return clampRightSidebarWidth(
    readNumber(STORAGE_KEYS.rightSidebarWidth, RIGHT_SIDEBAR_DEFAULT_WIDTH),
  );
}

// Which workspace was last active survives a reload via localStorage (not
// the DB — it's a per-browser UI preference, not shared server state).
export function readStoredActiveWorkspaceId(): number | null {
  const parsed = readNumber(STORAGE_KEYS.activeWorkspaceId, NaN);
  return Number.isInteger(parsed) ? parsed : null;
}

export function readStoredViewMode(): ViewMode {
  return readString(STORAGE_KEYS.viewMode, "list") === "kanban" ? "kanban" : "list";
}

/**
 * Reads persisted per-project, per-control Dock worktree/branch selections,
 * sanitizing malformed entries so a corrupted localStorage payload never
 * crashes store initialization.
 */
export function readStoredDockControlWorktrees(): Record<string, Record<string, string>> {
  const raw = readJSON<unknown>(STORAGE_KEYS.dockControlWorktrees, {});
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const result: Record<string, Record<string, string>> = {};
  for (const [projectKey, controls] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof controls !== "object" || controls === null || Array.isArray(controls)) continue;
    const cleaned: Record<string, string> = {};
    for (const [controlId, val] of Object.entries(controls as Record<string, unknown>)) {
      if (typeof val === "string" && val.length > 0) {
        cleaned[controlId] = val;
      }
    }
    if (Object.keys(cleaned).length > 0) {
      result[projectKey] = cleaned;
    }
  }
  return result;
}

export function systemPrefersDark(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)").matches
    : true;
}

export function resolveTheme(pref: ThemePreference): ResolvedTheme {
  if (pref === "system") return systemPrefersDark() ? "dark" : "light";
  return pref;
}

// A thin first-paint mirror of the *resolved* theme only — settings.theme
// itself (dark/light/system) is server-persisted (see hydrateSettings in
// slices/ui.ts), but waiting on that fetch before the very first render
// would flash the wrong theme. This one key is written every time the
// resolved theme changes and read once, synchronously, at module load.
//
// `fallback` defaults to "dark" (the store's own call site relies on that
// default, matching this app's dark-by-default design) but AuthGate.tsx
// passes the OS `prefers-color-scheme` result instead — a login screen has
// no prior resolved-theme write to fall back on for a genuinely first-ever
// visit, so guessing dark there would be wrong for a light-OS visitor.
export function readThemeHint(fallback: ResolvedTheme = "dark"): ResolvedTheme {
  return readString(STORAGE_KEYS.themeHint, fallback) === "light" ? "light" : "dark";
}

// The composite key `dismissedEventKeys` and PaneTab.tsx's own
// dismissed-filter are keyed on — `seq` alone isn't unique across sessions
// (it's a per-session monotonic counter, see api.ts's NotificationEvent
// doc comment), so any per-event state keyed just by seq would collide
// across sessions. Exported so PaneTab.tsx's badge filter and
// NotificationBell.tsx's feed use the exact same key shape as
// dismissEvent() writes.
//
// Issue #1427: gained a third `ts` segment. `seq` is also no longer unique
// on its own ACROSS A BACKEND RESTART — pty-manager.ts's `Session.eventSeq`
// resets to 0 when the process restarts (it's not persisted), so two
// genuinely different events for the same session can now share a
// (sessionId, seq) pair. `ts` (the event's own wall-clock timestamp) breaks
// that tie without needing any new counter. pruneDismissedEventKeys' own
// parsing (below) only ever reads the prefix up to the FIRST colon, so it
// keeps working unmodified against this wider key.
export function eventKey(sessionId: number, seq: number, ts: number): string {
  return `${sessionId}:${seq}:${ts}`;
}

// Issue #1427's read-cursor merge rule, applied per session id to every
// `cursors` frame. The server's cursor is ephemeral, so neither side can
// simply win: a reconnect must not regress a cursor this tab just advanced,
// and a local cursor above anything the server ever emitted (`head`) means
// its counters reset. A confirmed restart (bootId) never gets that far:
// store/slices/events.ts renumbers the frame above the local cursor first.
export function mergeServerCursor(local: number, server: { seen: number; head: number }): number {
  if (local > server.head) return server.seen;
  return Math.max(local, server.seen);
}

// Applies mergeServerCursor across every session id present in a `cursors`
// frame. A session id ABSENT from `cursors` — a remote host's own session,
// or one this process doesn't track — is left completely untouched, not
// defaulted to anything: `cursors` only ever describes this process's own
// local sessions (PtyManager.listCursors's own doc comment), so silence
// about a session says nothing about its read state either way.
export function mergeCursorsFrame(
  lastSeenSeq: Record<number, number>,
  cursors: Record<string, { seen: number; head: number }>,
): Record<number, number> {
  const next = { ...lastSeenSeq };
  for (const [key, server] of Object.entries(cursors)) {
    const sessionId = Number(key);
    if (!Number.isFinite(sessionId)) continue;
    next[sessionId] = mergeServerCursor(next[sessionId] ?? 0, server);
  }
  return next;
}

// Applies one live "seen" broadcast (issue #1427 — another currently-open
// connection just advanced this session's cursor) to the local
// `lastSeenSeq` record. Monotonic-only, same as markEventSeen's own local
// half — but this deliberately does NOT also call eventsClientHandle's
// sendSeen: the update already originated server-side (some other
// connection sent it), so echoing it back would be a pointless round trip,
// not a bug fix.
export function applyLiveSeen(
  lastSeenSeq: Record<number, number>,
  sessionId: number,
  seq: number,
): Record<number, number> {
  const current = lastSeenSeq[sessionId] ?? 0;
  if (seq <= current) return lastSeenSeq;
  return { ...lastSeenSeq, [sessionId]: seq };
}

// Issue #1427 — bounds dismissedEventKeys the same way EVENTS_PER_SESSION_CAP
// bounds `events`, so an old, long-lived browser tab's localStorage entry
// can't grow unboundedly. Object key insertion order is preserved for
// string keys that aren't canonical array indices — eventKey()'s
// `sid:seq:ts` format always contains a colon, so it never qualifies as one
// — meaning `Object.keys` here really does return dismissal order, oldest
// first, so trimming the front evicts the oldest dismissals first.
export const DISMISSED_EVENT_KEYS_CAP = 500;

export function capDismissedEventKeys(record: Record<string, true>): Record<string, true> {
  const keys = Object.keys(record);
  if (keys.length <= DISMISSED_EVENT_KEYS_CAP) return record;
  const next: Record<string, true> = {};
  for (const key of keys.slice(keys.length - DISMISSED_EVENT_KEYS_CAP)) next[key] = true;
  return next;
}

// Merges one incoming NotificationEvent into the per-session accumulated
// list, deduped by (seq, ts) (a reconnect's replay batch can re-deliver an
// event this store already holds — see startEventsStream) and capped at
// EVENTS_PER_SESSION_CAP, oldest evicted first.
//
// Issue #1427: dedupe used to compare `seq` alone, which was correct right
// up until this same issue made seq collide across a backend restart (see
// eventKey's own doc comment) — a genuine, brand-new post-restart event can
// now share a seq with an old, still-buffered pre-restart one. Comparing
// `seq` alone would treat that as "the same event replayed" and silently
// drop it — never reaching the notification feed, badge count, or
// timeline. `ts` (each event's own wall-clock timestamp, immutable once
// assigned) disambiguates the same way it does for eventKey: a genuine
// replay of the SAME event carries the SAME ts, so this still dedupes the
// case the original comment describes, while a same-seq-different-ts pair
// is now correctly treated as two distinct events.
export function addEvent(
  events: Record<number, NotificationEvent[]>,
  event: NotificationEvent,
): Record<number, NotificationEvent[]> {
  const existing = events[event.sessionId] ?? [];
  if (existing.some((e) => e.seq === event.seq && e.ts === event.ts)) return events;
  const next = [...existing, event].sort((a, b) => a.seq - b.seq).slice(-EVENTS_PER_SESSION_CAP);
  return { ...events, [event.sessionId]: next };
}

// Returns the SAME reference when nothing was dropped: a no-op prune must not
// give a slice's subscribers a new identity every tick.
function pruneRecord<R extends object>(record: R, keep: (key: string) => boolean): R {
  const entries = Object.entries(record);
  const kept = entries.filter(([key]) => keep(key));
  return kept.length === entries.length ? record : (Object.fromEntries(kept) as R);
}

// P6 perf/correctness fix — `events`, `lastSeenSeq`, and
// `dismissedEventKeys` are keyed by session id and, unlike `gitStatuses`
// (which refreshGitStatuses rebuilds fresh from the live session id list
// every cycle), nothing ever removed a key from any of them: a long-lived
// dashboard accumulates one entry per session id it has EVER seen,
// unbounded. Pruned here (alongside every successful refreshSessions()
// call) rather than at kill/delete time directly: per this repo's own
// AGENTS.md ("the sessions DB row records intent... live process state
// lives only in PtyManager's in-memory map"), a killed session's DB row
// survives and GET /api/sessions keeps returning it — Sidebar's
// hideEndedSessions toggle can still show a killed/exited row — so pruning
// on kill would delete event history a still-visible row needs. The one
// case that's genuinely safe (and the only one this prunes): a session id
// that no longer appears in the live list AT ALL, which — verified against
// routes/sessions.ts's GET /api/sessions (no status filter; killed/exited
// rows are returned same as active ones) — only happens when the DB row
// itself is gone (its project, or the project's host, was deleted; FK
// cascade removes the row outright). That is the remediation plan's own
// conservative boundary: "prune only ids that no longer appear in the
// sessions API response at all, not ids that are merely killed."
export function pruneSessionKeyedRecord<T>(
  record: Record<number, T>,
  liveIds: ReadonlySet<number>,
): Record<number, T> {
  return pruneRecord(record, (key) => liveIds.has(Number(key)));
}

// Same shape as pruneSessionKeyedRecord above, but `dismissedEventKeys` is
// keyed by the composite `eventKey(sessionId, seq)` string (`seq` alone
// isn't unique across sessions — see that function's own doc comment), so
// the session id has to be parsed out of the key's prefix rather than used
// directly.
export function pruneDismissedEventKeys(
  record: Record<string, true>,
  liveIds: ReadonlySet<number>,
): Record<string, true> {
  // Every key in this map is written by dismissEvent() via eventKey()
  // above, so this should always parse — but a key this prune pass
  // can't confidently attribute to a session id is kept, not dropped:
  // this pass only removes keys it can PROVE belong to a gone session.
  return pruneRecord(record, (key) => {
    const sep = key.indexOf(":");
    const sessionId = Number(key.slice(0, sep));
    return sep <= 0 || !Number.isFinite(sessionId) || liveIds.has(sessionId);
  });
}
