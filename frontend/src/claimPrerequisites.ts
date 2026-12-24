// #4218 — claiming a blocked task asks first. The store's claimTask is the one
// path every claim goes through, so the question is asked here once, and
// ClaimPrerequisitesDialog answers it.
import { api } from "./api/index.js";
import type { Task, TaskPrerequisite, TaskPrerequisiteList } from "./api/index.js";
import { describeError } from "./lib/describeError.js";

export interface ClaimPrompt {
  /** Distinguishes one question from the next. */
  seq: number;
  /** The one task being claimed; null for a batch claim. */
  task: Task | null;
  /** How many tasks a batch claims; 0 for a single claim. */
  batch: number;
  /** Null when the list could not be loaded (`loadError` says why). */
  list: TaskPrerequisiteList | null;
  loadError: string | null;
  /** The ids to queue first (empty: only the task), or null to cancel. */
  decide: (prerequisiteTaskIds: number[] | null) => void;
}

interface PromptStore {
  get: () => { claimPrompt: ClaimPrompt | null };
  set: (patch: { claimPrompt: ClaimPrompt | null }) => void;
}

let seq = 0;

/**
 * The prerequisites to queue before claiming `task`: empty when there is nothing
 * to ask about, null when the human cancelled.
 */
export async function askAboutPrerequisites(
  store: PromptStore,
  task: Task,
): Promise<number[] | null> {
  let list: TaskPrerequisiteList | null = null;
  let loadError: string | null = null;
  try {
    list = await api.getTaskPrerequisites(task.id);
  } catch (err) {
    loadError = describeError(err);
  }
  if (list && !worthAsking(list)) return [];
  return askPrompt(store, { task, batch: 0, list, loadError });
}

/** Whether the list holds anything a human can act on or should hear about. */
export function worthAsking(list: TaskPrerequisiteList): boolean {
  return list.prerequisites.some(
    (p) => p.state === "queueable" || p.state === "backlog" || p.state === "unavailable",
  );
}

/** Shows the question: the ticked ids (empty: none), or null when cancelled. */
export function askPrompt(
  store: PromptStore,
  question: Pick<ClaimPrompt, "task" | "batch" | "list" | "loadError">,
): Promise<number[] | null> {
  return new Promise((resolve) => {
    // A second claim replaces the first question, which counts as cancelled.
    store.get().claimPrompt?.decide(null);
    const prompt: ClaimPrompt = {
      seq: ++seq,
      ...question,
      decide: (ids) => {
        if (store.get().claimPrompt?.seq === prompt.seq) store.set({ claimPrompt: null });
        resolve(ids);
      },
    };
    store.set({ claimPrompt: prompt });
  });
}

/** Has a checkbox: it has a task that the claim can queue. */
export function isTickable(p: TaskPrerequisite): boolean {
  return p.taskId !== null && (p.state === "queueable" || p.state === "backlog");
}

/**
 * Every queueable entry, plus what it needs: a ticked entry with an unticked
 * prerequisite would be queued behind a task nothing starts.
 */
export function initialTicks(list: readonly TaskPrerequisite[]): Set<string> {
  let ticked = new Set<string>();
  for (const p of list) {
    if (p.state === "queueable" && isTickable(p) && !ticked.has(p.key)) {
      ticked = toggleTick(list, ticked, p.key);
    }
  }
  return ticked;
}

/** Every key reachable from `start` along `next`, `start` included. */
function closure(start: string, next: (key: string) => string[]): Set<string> {
  const found = new Set([start]);
  for (const key of found) for (const other of next(key)) found.add(other);
  return found;
}

/**
 * Ticking an entry ticks its own prerequisites too; unticking one unticks what
 * needs it. Both follow the chain through entries without a checkbox.
 */
export function toggleTick(
  list: readonly TaskPrerequisite[],
  ticked: ReadonlySet<string>,
  key: string,
): Set<string> {
  const byKey = new Map(list.map((p) => [p.key, p]));
  const ticking = !ticked.has(key);
  const affected = closure(key, (k) =>
    ticking
      ? (byKey.get(k)?.waitsFor.map((w) => w.key) ?? [])
      : list.filter((p) => p.waitsFor.some((w) => w.key === k)).map((p) => p.key),
  );
  const result = new Set(ticked);
  for (const k of affected) {
    const entry = byKey.get(k);
    if (!entry || !isTickable(entry)) continue;
    if (ticking) result.add(k);
    else result.delete(k);
  }
  return result;
}
