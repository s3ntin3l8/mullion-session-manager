// The Task Master board's saved views (#4226): `settings.taskBoard.savedViews`.
// Not through updateSettings: that is debounced and swallows a failed PATCH,
// and these writes have to report one.

import type { StateCreator } from "zustand";
import { api } from "../../api/index.js";
import type { SavedTaskView } from "../../../../src/shared/saved-task-views.js";
import type { DashboardState, TaskViewsSlice } from "../types.js";

export const createTaskViewsSlice: StateCreator<DashboardState, [], [], TaskViewsSlice> = (
  set,
  get,
) => {
  // One write at a time, each on top of the server's list as it is now.
  let chain: Promise<unknown> = Promise.resolve();
  let writes = 0;

  const adopt = (savedViews: SavedTaskView[]) =>
    // Only this key: the rest of `settings` may hold an edit not yet sent.
    set((s) => ({ settings: { ...s.settings, taskBoard: { savedViews } } }));

  return {
    taskViewRequest: null,
    requestTaskView: (id) => set({ taskViewRequest: id }),

    refreshTaskViews: async () => {
      const seen = writes;
      const settings = await api.getSettings();
      // A write that started meanwhile has the newer list.
      if (seen === writes) adopt(settings.taskBoard?.savedViews ?? []);
    },

    saveTaskViews: (change) => {
      writes++;
      const run = chain.then(async () => {
        const current = await api.getSettings();
        const savedViews = change(current.taskBoard?.savedViews ?? []);
        const saved = await api.patchSettings({ taskBoard: { savedViews } });
        adopt(saved.taskBoard?.savedViews ?? savedViews);
        return get().settings.taskBoard.savedViews;
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
};
