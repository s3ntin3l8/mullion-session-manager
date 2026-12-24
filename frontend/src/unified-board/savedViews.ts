// Reading and comparing the board's saved views (#4226). A view's `filters` is
// stored as an opaque object, so every field is read with its default here: one
// added to `TaskFilters` later leaves stored views working.

import type { SavedTaskView } from "../../../src/shared/saved-task-views.js";
import { isPlainObject } from "../../../src/shared/is-plain-object.js";
import { STORAGE_KEYS, readJSON, removeItem, writeJSON } from "../lib/persistedState.js";
import { NO_FILTERS, isQuickView, isWaitKind } from "./taskFilters.js";
import type { TaskFilters } from "./taskFilters.js";
import type { GroupBy } from "./taskLanes.js";
import { readTaskSort } from "../tasksBoard.js";
import type { TaskSort } from "../tasksBoard.js";

const strings = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
const flag = (raw: unknown, fallback: boolean): boolean =>
  typeof raw === "boolean" ? raw : fallback;

/** One reader per filter; the type makes a new filter fail to compile until it has one. */
const READERS: { [K in keyof TaskFilters]: (raw: unknown) => TaskFilters[K] } = {
  projectIds: (raw) =>
    Array.isArray(raw) ? raw.filter((x): x is number => typeof x === "number") : [],
  view: (raw) => (isQuickView(raw) ? raw : NO_FILTERS.view),
  epicKeys: strings,
  agents: strings,
  hosts: strings,
  waitKinds: (raw) => strings(raw).filter(isWaitKind),
  types: strings,
  areas: strings,
  unblocking: (raw) => flag(raw, NO_FILTERS.unblocking),
  text: (raw) => (typeof raw === "string" ? raw : NO_FILTERS.text),
  showArchived: (raw) => flag(raw, NO_FILTERS.showArchived),
};

export function readViewFilters(raw: unknown): TaskFilters {
  const source = isPlainObject(raw) ? raw : {};
  return Object.fromEntries(
    (Object.keys(READERS) as Array<keyof TaskFilters>).map((key) => [
      key,
      READERS[key](source[key]),
    ]),
  ) as unknown as TaskFilters;
}

/** What a view saves and restores. */
export interface BoardState {
  filters: TaskFilters;
  groupBy: GroupBy;
  hideDone: boolean;
  sort: TaskSort;
}

/** A selection's order says nothing, so two orders of it compare equal. */
function canonical({ filters, groupBy, hideDone, sort }: BoardState): string {
  return JSON.stringify([
    Object.values(filters).map((v) => (Array.isArray(v) ? [...v].sort() : v)),
    groupBy,
    hideDone,
    sort.by,
    // Queue order has no direction.
    sort.by === "queue" ? null : sort.dir,
  ]);
}

export function viewMatches(view: SavedTaskView, state: BoardState): boolean {
  return (
    canonical({
      filters: readViewFilters(view.filters),
      groupBy: view.groupBy,
      hideDone: view.hideDone,
      sort: readTaskSort(view.sortBy, view.sortDir),
    }) === canonical({ ...state, filters: readViewFilters(state.filters) })
  );
}

/** The view this browser chose. `filters` is what it applied: a value in it that
 * names something gone stays selected instead of being dropped, which would
 * widen the board (an empty filter means "all"). `text` is the search box, which
 * is otherwise not remembered. */
export interface ChosenView {
  id: string;
  filters: TaskFilters;
  text: string;
}

export function readChosenView(): ChosenView | null {
  const raw = readJSON<unknown>(STORAGE_KEYS.taskSavedView, null);
  if (!isPlainObject(raw) || typeof raw.id !== "string") return null;
  return {
    id: raw.id,
    filters: readViewFilters(raw.filters),
    text: typeof raw.text === "string" ? raw.text : "",
  };
}

export function writeChosenView(chosen: ChosenView | null): void {
  if (chosen) writeJSON(STORAGE_KEYS.taskSavedView, chosen);
  else removeItem(STORAGE_KEYS.taskSavedView);
}

/** Not `crypto.randomUUID`: a dashboard served over plain http has none. */
export function newViewId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
