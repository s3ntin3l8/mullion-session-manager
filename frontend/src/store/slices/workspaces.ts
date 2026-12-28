import type { StateCreator } from "zustand";
import { api, ApiError } from "../../api/index.js";
import type { DashboardState, WorkspacesSlice } from "../types.js";
import type { Workspace } from "../../api/index.js";

export const RESTORE_FETCH_TIMEOUT_MS = 1500;

// #4427 — the revision each workspace's on-screen layout started from. Not the
// one in `workspaces`: a refetch can move that past what is on screen.
const revisions = new Map<number, string | undefined>();
const saves = new Map<number, Promise<unknown>>();

// Chained, so a save reads the revision the one before it returned.
function queue<T>(id: number, run: () => Promise<T>): Promise<T> {
  const next = (saves.get(id) ?? Promise.resolve()).then(run);
  saves.set(id, next);
  return next;
}

type SetState = Parameters<StateCreator<DashboardState, [], [], WorkspacesSlice>>[0];

function clearConflict(set: SetState, id: number): void {
  set((state) => {
    if (!(id in state.layoutConflicts)) return state;
    const rest = { ...state.layoutConflicts };
    delete rest[id];
    return { layoutConflicts: rest };
  });
}

async function sendLayout(
  set: SetState,
  id: number,
  layout: Record<string, unknown>,
  revision?: string,
): Promise<"saved" | "conflict" | "failed"> {
  try {
    const updated = await api.saveWorkspaceLayout(id, layout, revision);
    revisions.set(id, updated.layoutRevision);
    set((state) => ({
      workspaces: state.workspaces.map((w) => (w.id === id ? updated : w)),
    }));
    clearConflict(set, id);
    return "saved";
  } catch (err) {
    if (err instanceof ApiError && err.statusCode === 409) {
      set((state) => ({ layoutConflicts: { ...state.layoutConflicts, [id]: layout } }));
      return "conflict";
    }
    console.error("[store] failed to save workspace layout:", err);
    return "failed";
  }
}

// The server's current copy, or undefined if it failed or took too long.
async function fetchLatest(set: SetState, id: number): Promise<Workspace | undefined> {
  const fetched = (saves.get(id) ?? Promise.resolve())
    .then(() => api.listWorkspaces())
    .then((list) => list.find((w) => w.id === id))
    .catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, RESTORE_FETCH_TIMEOUT_MS);
  });
  const fresh = await Promise.race([fetched, timedOut]);
  clearTimeout(timer);
  if (fresh) {
    set((state) => ({ workspaces: state.workspaces.map((w) => (w.id === id ? fresh : w)) }));
  }
  return fresh;
}

export const createWorkspacesSlice: StateCreator<DashboardState, [], [], WorkspacesSlice> = (
  set,
  get,
) => ({
  workspaces: [],
  groups: [],
  layoutConflicts: {},
  layoutReload: null,

  refreshWorkspaces: async () => {
    set({ workspaces: await api.listWorkspaces() });
  },

  createWorkspace: async (name) => {
    const workspace = await api.createWorkspace(name);
    await get().refreshWorkspaces();
    return workspace;
  },

  renameWorkspace: async (id, name) => {
    await api.renameWorkspace(id, name);
    await get().refreshWorkspaces();
  },

  deleteWorkspace: async (id) => {
    await api.deleteWorkspace(id);
    // #3010 — its device-local halves assignment goes with it.
    get().forgetFoldHalvesWorkspace(id);
    await get().refreshWorkspaces();
  },

  setWorkspaceGroup: async (id, groupId, position) => {
    await api.setWorkspaceGroup(id, groupId, position);
    await get().refreshWorkspaces();
  },

  reorderWorkspaces: async (updates) => {
    if (updates.length === 0) return;
    set((state) => ({
      workspaces: state.workspaces.map((w) => {
        const u = updates.find((x) => x.id === w.id);
        return u ? { ...w, groupId: u.groupId, position: u.position } : w;
      }),
    }));
    await Promise.all(updates.map((u) => api.setWorkspaceGroup(u.id, u.groupId, u.position)));
    await get().refreshWorkspaces();
  },

  saveWorkspaceLayout: (id, layout) =>
    queue(id, async () => {
      // #4806 — refused until the user chooses: only keep the latest.
      if (!get().layoutConflicts[id]) return sendLayout(set, id, layout, revisions.get(id));
      set((state) => ({ layoutConflicts: { ...state.layoutConflicts, [id]: layout } }));
      return "conflict";
    }),

  fetchNewerLayout: async (id) => {
    const fresh = await fetchLatest(set, id);
    return fresh && fresh.layoutRevision !== revisions.get(id) ? fresh : undefined;
  },

  reloadLayout: (id) => set({ layoutReload: { id } }),

  fetchWorkspaceForRestore: async (id) =>
    (await fetchLatest(set, id)) ?? get().workspaces.find((w) => w.id === id),

  adoptLayoutRevision: (workspace) => {
    revisions.set(workspace.id, workspace.layoutRevision);
  },

  resolveLayoutConflict: async (id, choice) => {
    const layout = get().layoutConflicts[id];
    if (!layout) return;
    if (choice === "keep") {
      // No revision: overwrite. A failure leaves the notice up. The grid
      // already shows this layout, so there is nothing to restore.
      await queue(id, () => sendLayout(set, id, layout));
      return;
    }
    // Without the server's copy there is nothing to load: keep the notice.
    if (!(await fetchLatest(set, id))) return;
    clearConflict(set, id);
    get().reloadLayout(id);
  },

  setWorkspacePinnedProjects: async (id, pinnedProjectIds) => {
    const previous = get().workspaces.find((w) => w.id === id)?.pinnedProjectIds;
    const apply = (ids: number[]) =>
      set((state) => ({
        workspaces: state.workspaces.map((w) =>
          w.id === id ? { ...w, pinnedProjectIds: ids } : w,
        ),
      }));
    apply(pinnedProjectIds);
    try {
      const updated = await api.setWorkspacePinnedProjects(id, pinnedProjectIds);
      set((state) => ({
        workspaces: state.workspaces.map((w) => (w.id === id ? updated : w)),
      }));
    } catch (err) {
      // Roll back only while the store still shows this call's own optimistic
      // list: a later toggle may have moved it on since. Then resync, since
      // the server holds whatever the last successful PATCH wrote.
      const shown = get().workspaces.find((w) => w.id === id)?.pinnedProjectIds;
      if (shown === pinnedProjectIds) apply(previous ?? []);
      void get()
        .refreshWorkspaces()
        .catch(() => {});
      throw err;
    }
  },

  refreshGroups: async () => {
    set({ groups: await api.listGroups() });
  },

  createGroup: async (name, color) => {
    const group = await api.createGroup(name, color);
    await get().refreshGroups();
    return group;
  },

  updateGroup: async (id, patch) => {
    await api.updateGroup(id, patch);
    await get().refreshGroups();
  },

  deleteGroup: async (id) => {
    await api.deleteGroup(id);
    // A group's member workspaces get groupId set null server-side (ON
    // DELETE SET NULL) — refresh both so they reappear ungrouped instead of
    // looking like they vanished with the group.
    await Promise.all([get().refreshGroups(), get().refreshWorkspaces()]);
  },
});
