// Multi-host registry (issue #26/#246) — registering, updating, pinging, and
// reading the config of a remote Mullion host. Split out of the former flat
// frontend/src/api.ts (PR 22 of the refactoring roadmap).
import { request } from "./client.js";
import type { HostEditableRole } from "../../../src/shared/constants.js";
import type {
  CliAction,
  CliJobStatus,
  HostSettingsState,
  HostValues,
} from "../../../src/shared/types.js";
import type { DetectCheckoutsResult, Host, HostConfig, HostUpdateRun } from "./types.js";

export const hostsApi = {
  listHosts: () => request<Host[]>("/api/hosts"),

  // Issue #4881 — detect this host's agent CLIs again, now.
  refreshHostAgents: (id: string) =>
    request<Pick<Host, "clis" | "agentsCheckedAt">>(
      `/api/hosts/${encodeURIComponent(id)}/agents/refresh`,
      { method: "POST" },
    ),

  // Issue #4994 — install and update jobs, per CLI (its binary).
  getCliJobs: (id: string) =>
    request<Record<string, CliJobStatus>>(`/api/hosts/${encodeURIComponent(id)}/agents/jobs`),
  startCliJob: (id: string, cli: string, action: CliAction) =>
    request<void>(`/api/hosts/${encodeURIComponent(id)}/agents/${cli}/${action}`, {
      method: "POST",
    }),
  setCliAutoUpdate: (id: string, cli: string, on: boolean) =>
    request<void>(`/api/hosts/${encodeURIComponent(id)}/agents/${cli}/auto-update`, {
      method: "PUT",
      body: JSON.stringify({ on }),
    }),
  signInCli: (id: string, cli: string) =>
    request<{ sessionId: number }>(`/api/hosts/${encodeURIComponent(id)}/agents/${cli}/sign-in`, {
      method: "POST",
    }),

  // Issue #4883 — re-reads the published CLI versions now.
  refreshLatestCliVersions: () =>
    request<{ latestCliVersions: Record<string, string> }>("/api/agents/latest/refresh", {
      method: "POST",
    }),

  // Issue #2568 — final revocation of the host's machine identity.
  revokeHost: (id: string) =>
    request<void>(`/api/hosts/${encodeURIComponent(id)}/revoke`, { method: "POST" }),

  // Issue #2622 — unbind a host from the outbound channel transport.
  unbindHost: (id: string) =>
    request<{ ok: boolean }>(`/api/hosts/${encodeURIComponent(id)}/unbind`, { method: "POST" }),

  // Issue #3441 — approve a host awaiting approval.
  approveHost: (id: string) =>
    request<{ ok: boolean }>(`/api/hosts/${encodeURIComponent(id)}/approve`, {
      method: "POST",
    }),

  // Issue #3181 — the operator confirms `oldId` was a previous identity of
  // `newId`: its project mappings move to `newId` and the old row is deleted.
  adoptHost: (newId: string, oldId: string) =>
    request<{ projectsMoved: number }>(
      `/api/hosts/${encodeURIComponent(newId)}/adopt/${encodeURIComponent(oldId)}`,
      { method: "POST" },
    ),

  // Issue #3435 — acknowledgement of replaced machine identities.
  acknowledgeHostIdentityReplacement: (id: string) =>
    request<{ ok: boolean }>(`/api/hosts/${encodeURIComponent(id)}/identity-events/acknowledge`, {
      method: "POST",
    }),

  // Issue #1725 / roadmap 8.11 — `drained` parks the host (it takes no new
  // work) or un-parks it. A flag, not an action: nothing is terminated.
  updateHost: (
    id: string,
    patch: Partial<{
      name: string;
      drained: boolean;
      role: HostEditableRole;
      // Issue #4016 — per-host Task Master worker cap; null = no limit.
      maxConcurrentTasks: number | null;
      backgroundCpuPercent: number | null;
      backgroundMemoryPercent: number | null;
      backgroundCpuBorrowPercent: number | null;
    }>,
  ) =>
    request<Host>(`/api/hosts/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  // `?cascade=true` best-effort terminates every live session under this
  // host's projects and deletes them along with it — see
  // src/routes/hosts.ts's DELETE handler. Without it, a host that still
  // owns projects 409s (surfaced to the caller as a thrown Error whose
  // message names the project count, per ./client.ts's request() own
  // body.message handling).
  deleteHost: (id: string, opts?: { cascade?: boolean }) =>
    request<void>(`/api/hosts/${encodeURIComponent(id)}${opts?.cascade ? "?cascade=true" : ""}`, {
      method: "DELETE",
    }),

  pingHost: (id: string) =>
    request<{ online: boolean }>(`/api/hosts/${encodeURIComponent(id)}/ping`, { method: "POST" }),

  // Issue #2090 — "Detect now": run the auto-detect sweep for this host. A no-op
  // (`enabled: false`) while the setting is off, so the caller can say so.
  detectHostCheckouts: (id: string) =>
    request<DetectCheckoutsResult>(`/api/hosts/${encodeURIComponent(id)}/detect-checkouts`, {
      method: "POST",
    }),

  getHostConfig: (id: string) => request<HostConfig>(`/api/hosts/${encodeURIComponent(id)}/config`),

  // Issue #4988 — changes only the given values. `refused` names what the host
  // did not take, `pending` that it gets the change when it connects.
  setHostSettings: (id: string, change: HostValues) =>
    request<HostSettingsState>(`/api/hosts/${encodeURIComponent(id)}/settings`, {
      method: "PUT",
      body: JSON.stringify(change),
    }),

  // Issue #647 / roadmap 7.8.
  applyHostUpdate: (id: string, opts?: { force?: boolean }) =>
    request<HostUpdateRun>(
      `/api/hosts/${encodeURIComponent(id)}/update/apply${opts?.force ? "?force=true" : ""}`,
      {
        method: "POST",
      },
    ),

  // Issue #4351 — forgets a finished update's result.
  dismissHostUpdateRun: (id: string) =>
    request<void>(`/api/hosts/${encodeURIComponent(id)}/update/run`, { method: "DELETE" }),
};
