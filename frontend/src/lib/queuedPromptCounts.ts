import { useEffect, useSyncExternalStore } from "react";
import { api } from "../api/index.js";
import type { QueuedPrompt } from "../api/index.js";

// Lightweight per-session cache of waiting prompt counts so PaneTab,
// PaneActionsMenu and QueuedPromptsModal agree without adding a global poll
// loop to the main dashboard store.
const counts = new Map<number, number>();
const fetchedAt = new Map<number, number>();
const inFlight = new Map<number, Promise<number>>();
const listeners = new Set<() => void>();

// Avoid re-fetching the same session repeatedly when multiple views mount
// (e.g. PaneTab + PaneActionsMenu for the same session).
const FETCH_STALE_MS = 10_000;
// While a session has waiting items, re-check gently so the badge clears once
// the backend delivers or expires them.
const WAITING_POLL_MS = 15_000;

export function countWaitingPrompts(messages: readonly QueuedPrompt[]): number {
  let n = 0;
  for (const m of messages) {
    if (m.status === "queued" || m.status === "delivering") n += 1;
  }
  return n;
}

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setQueuedPromptCount(sessionId: number, count: number): void {
  const prev = counts.get(sessionId);
  fetchedAt.set(sessionId, Date.now());
  if (prev === count) return;
  if (count <= 0) counts.delete(sessionId);
  else counts.set(sessionId, count);
  emit();
}

export function getQueuedPromptCount(sessionId: number | undefined): number {
  if (sessionId === undefined) return 0;
  return counts.get(sessionId) ?? 0;
}

export function refreshQueuedPromptCount(
  sessionId: number,
  opts?: { force?: boolean },
): Promise<number> {
  if (!opts?.force) {
    const existing = inFlight.get(sessionId);
    if (existing) return existing;
    const last = fetchedAt.get(sessionId);
    if (last !== undefined && Date.now() - last < FETCH_STALE_MS) {
      return Promise.resolve(counts.get(sessionId) ?? 0);
    }
  }
  const fn = api.listQueuedPrompts;
  if (typeof fn !== "function") return Promise.resolve(counts.get(sessionId) ?? 0);
  const promise = fn(sessionId)
    .then(({ messages }) => {
      const next = countWaitingPrompts(messages);
      setQueuedPromptCount(sessionId, next);
      return next;
    })
    .catch(() => counts.get(sessionId) ?? 0)
    .finally(() => {
      if (inFlight.get(sessionId) === promise) inFlight.delete(sessionId);
    });
  inFlight.set(sessionId, promise);
  return promise;
}

export function useQueuedPromptCount(sessionId: number | undefined, enabled: boolean): number {
  const count = useSyncExternalStore(
    subscribe,
    () => (enabled ? getQueuedPromptCount(sessionId) : 0),
    () => 0,
  );

  useEffect(() => {
    if (!enabled || sessionId === undefined) return;
    void refreshQueuedPromptCount(sessionId);
  }, [enabled, sessionId]);

  useEffect(() => {
    if (!enabled || sessionId === undefined || count <= 0) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void refreshQueuedPromptCount(sessionId, { force: true });
    }, WAITING_POLL_MS);
    return () => clearInterval(timer);
  }, [enabled, sessionId, count]);

  return count;
}

export function __resetQueuedPromptCountsForTests(): void {
  counts.clear();
  fetchedAt.clear();
  inFlight.clear();
  listeners.clear();
}
