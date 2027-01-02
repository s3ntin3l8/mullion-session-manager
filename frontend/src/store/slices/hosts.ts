import { endedRowsChanged } from "../helpers.js";
import type { StateCreator } from "zustand";
import { api } from "../../api/index.js";
import type { HostSettingsState } from "../../../../src/shared/types.js";
import type { DashboardState, HostsSlice } from "../types.js";

export const createHostsSlice: StateCreator<DashboardState, [], [], HostsSlice> = (set, get) => ({
  hosts: [],
  hostsLoaded: false,

  refreshHosts: async () => {
    set({ hosts: await api.listHosts(), hostsLoaded: true });
  },

  revokeHost: async (id) => {
    await api.revokeHost(id);
    await get().refreshHosts();
  },

  unbindHost: async (id) => {
    await api.unbindHost(id);
    await get().refreshHosts();
  },

  acknowledgeHostIdentityReplacement: async (id) => {
    await api.acknowledgeHostIdentityReplacement(id);
    await get().refreshHosts();
  },

  updateHost: async (id, patch) => {
    await api.updateHost(id, patch);
    await get().refreshHosts();
  },

  updateHostSettings: async (id, change) => {
    const show = (next: Partial<HostSettingsState>) =>
      set(({ hosts }) => ({
        hosts: hosts.map((host) =>
          host.id === id && host.hostSettings
            ? { ...host, hostSettings: { ...host.hostSettings, ...next } }
            : host,
        ),
      }));
    show(change);
    try {
      const saved = await api.setHostSettings(id, change);
      show(saved);
      return saved;
    } catch (err) {
      void get()
        .refreshHosts()
        .catch(() => undefined);
      throw err;
    }
  },

  deleteHost: async (id, opts) => {
    await api.deleteHost(id, opts);
    endedRowsChanged();
    // A cascade delete also removes the host's projects/sessions
    // server-side — refresh all three so the sidebar doesn't keep
    // showing now-deleted rows until the next unrelated refresh.
    await Promise.all([get().refreshHosts(), get().refreshProjects(), get().refreshSessions()]);
  },

  pingHost: async (id) => {
    const { online } = await api.pingHost(id);
    // Issue #3515 — the server records what Test found as the host's health,
    // so the row's badge and subtitle follow it now, not at the next poll. A
    // failed refresh changes nothing the Test answer itself says.
    await get()
      .refreshHosts()
      .catch(() => undefined);
    return online;
  },
});
