// The Task Master board's saved views (#4226), shared by the settings route, the
// settings sanitizer and the board. `filters` is stored as given: only the board
// knows its fields, and reads them with defaults (frontend/src/unified-board/savedViews.ts).
import { isPlainObject } from "./is-plain-object.js";

export const MAX_SAVED_VIEWS = 30;
export const MAX_VIEW_NAME_LENGTH = 40;
export const MAX_VIEW_FILTERS_BYTES = 10 * 1024;
const MAX_VIEW_ID_LENGTH = 100;

export type SavedViewGroupBy = "none" | "epic" | "project";

export type SavedViewSortBy = "queue" | "issue" | "time";
export type SavedViewSortDir = "newest" | "oldest";

export interface SavedTaskView {
  id: string;
  name: string;
  filters: Record<string, unknown>;
  groupBy: SavedViewGroupBy;
  hideDone: boolean;
  // Absent in views saved before the board could be sorted: queue order.
  sortBy?: SavedViewSortBy;
  sortDir?: SavedViewSortDir;
}

/** One view with its name trimmed, or why it is refused. */
function parseView(raw: unknown): SavedTaskView | string {
  if (!isPlainObject(raw)) return "each view must be an object";
  const { id, filters, groupBy, hideDone, sortBy, sortDir } = raw;
  if (typeof id !== "string" || id === "" || id.length > MAX_VIEW_ID_LENGTH) {
    return `each view needs an id of 1 to ${MAX_VIEW_ID_LENGTH} characters`;
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (name === "" || name.length > MAX_VIEW_NAME_LENGTH) {
    return `a view name must be 1 to ${MAX_VIEW_NAME_LENGTH} characters`;
  }
  if (!isPlainObject(filters)) return "a view's filters must be an object";
  if (new TextEncoder().encode(JSON.stringify(filters)).length > MAX_VIEW_FILTERS_BYTES) {
    return `a view's filters must be at most ${MAX_VIEW_FILTERS_BYTES} bytes`;
  }
  if (groupBy !== "none" && groupBy !== "epic" && groupBy !== "project") {
    return 'a view\'s groupBy must be "none", "epic" or "project"';
  }
  if (typeof hideDone !== "boolean") return "a view's hideDone must be a boolean";
  if (sortBy !== undefined && sortBy !== "queue" && sortBy !== "issue" && sortBy !== "time") {
    return 'a view\'s sortBy must be "queue", "issue" or "time"';
  }
  if (sortDir !== undefined && sortDir !== "newest" && sortDir !== "oldest") {
    return 'a view\'s sortDir must be "newest" or "oldest"';
  }
  return {
    id,
    name,
    filters,
    groupBy,
    hideDone,
    ...(sortBy !== undefined && { sortBy }),
    ...(sortDir !== undefined && { sortDir }),
  };
}

/** The valid views of a list, and the first reason anything was left out. */
export function parseSavedViews(raw: unknown): { views: SavedTaskView[]; error: string | null } {
  if (!Array.isArray(raw)) return { views: [], error: "savedViews must be a list" };
  const views: SavedTaskView[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  let error: string | null = null;
  for (const entry of raw) {
    const view = parseView(entry);
    if (typeof view === "string") {
      error ??= view;
    } else if (ids.has(view.id)) {
      error ??= "view ids must be unique";
    } else if (names.has(view.name.toLowerCase())) {
      error ??= `there is already a view named "${view.name}"`;
    } else if (views.length >= MAX_SAVED_VIEWS) {
      error ??= `at most ${MAX_SAVED_VIEWS} views can be saved`;
    } else {
      ids.add(view.id);
      names.add(view.name.toLowerCase());
      views.push(view);
    }
  }
  return { views, error };
}
