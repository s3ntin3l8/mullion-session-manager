import { useCallback, useEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import type { SavedTaskView } from "../../../src/shared/saved-task-views.js";
import { useDashboardStore } from "../store/index.js";
import { newViewId, viewMatches } from "./savedViews.js";
import type { TaskFilterApi } from "./useTaskFilters.js";

const NO_VIEWS: SavedTaskView[] = [];

/** The board's saved views (#4226): the list, the chosen one, and every change to it. */
export function useTaskViews(api: TaskFilterApi) {
  const { views, loaded, request } = useDashboardStore(
    useShallow((s) => ({
      // Optional: a server from before #4226 sends no `taskBoard`.
      views: s.settings?.taskBoard?.savedViews ?? NO_VIEWS,
      loaded: s.settingsLoaded,
      request: s.taskViewRequest,
    })),
  );
  const { applyView, chooseView } = api;
  // A write that outlives a pick must not take the choice back: the panel's
  // buttons are only disabled while it stays open, and the palette has none.
  const picks = useRef(0);
  const apply = useCallback(
    (view: SavedTaskView) => {
      picks.current++;
      applyView(view);
    },
    [applyView],
  );

  // Another device may have changed the list since the app loaded.
  const refresh = () => {
    useDashboardStore
      .getState()
      .refreshTaskViews()
      .catch((err: unknown) => console.error("Failed to read saved views", err));
  };
  useEffect(refresh, []);

  // The command palette's "Tasks: <name>".
  useEffect(() => {
    if (!request || !loaded) return;
    const view = views.find((v) => v.id === request);
    if (view) apply(view);
    useDashboardStore.getState().requestTaskView(null);
  }, [request, loaded, views, apply]);

  // A deleted view leaves the filters as they are and simply isn't named.
  const current = views.find((v) => v.id === api.chosenViewId) ?? null;
  const state = {
    filters: api.filters,
    groupBy: api.groupBy,
    hideDone: api.hideDone,
    sort: api.sort,
  };
  const changed = current !== null && !viewMatches(current, state);

  const save = (change: (list: SavedTaskView[]) => SavedTaskView[]) =>
    useDashboardStore.getState().saveTaskViews(change);
  // A change to a view another device deleted must not report success.
  const edit = (id: string, patch: Partial<SavedTaskView>) =>
    save((list) => {
      if (!list.some((v) => v.id === id)) throw new Error("this view no longer exists");
      return list.map((v) => (v.id === id ? { ...v, ...patch } : v));
    });
  const snapshot = () => ({
    filters: { ...api.filters },
    groupBy: api.groupBy,
    hideDone: api.hideDone,
    sortBy: api.sort.by,
    sortDir: api.sort.dir,
  });

  return {
    views,
    current,
    changed,
    refresh,
    apply,
    saveCurrent: async (name: string) => {
      const view = { id: newViewId(), name: name.trim(), ...snapshot() };
      const before = picks.current;
      await save((list) => [...list, view]);
      if (picks.current === before) chooseView(view.id, api.filters);
    },
    update: async (id: string) => {
      const next = snapshot();
      const before = picks.current;
      await edit(id, next);
      if (picks.current === before) chooseView(id, api.filters);
    },
    rename: (id: string, name: string) => edit(id, { name: name.trim() }),
    remove: (id: string) => save((list) => list.filter((v) => v.id !== id)),
    move: (id: string, by: -1 | 1) =>
      save((list) => {
        const from = list.findIndex((v) => v.id === id);
        const to = from + by;
        if (from < 0 || to < 0 || to >= list.length) return list;
        const next = [...list];
        [next[from], next[to]] = [next[to], next[from]];
        return next;
      }),
  };
}

export type TaskViewsApi = ReturnType<typeof useTaskViews>;
