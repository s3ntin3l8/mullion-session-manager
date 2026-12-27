// Dock.tsx's backend surface: a project's persistent dock controls (the
// merged view and the raw, unmerged .crs/dock.json editor pair) plus Docker
// Compose service management for a discovered dock control. Both "dock" and
// "docker" concerns share this one file — they're two facets of the same
// panel and the plan names only "docker" in its suggested domain list; see
// this PR's write-up for the deviation note. Split out of the former flat
// frontend/src/api.ts (PR 22 of the refactoring roadmap).
import { request } from "./client.js";
import type {
  DockConfigResult,
  DockControlInput,
  DockerUpdateCheckResult,
  DockerUpdateResult,
  DockerStackActionResult,
  DockerServiceActionResult,
} from "./types.js";
import type { DockControl, DockSetupRun } from "../../../src/shared/types.js";

export const dockerApi = {
  listProjectDock: (projectId: number) => request<DockControl[]>(`/api/projects/${projectId}/dock`),

  // #3588 — the project's dock starts waiting for its setup recipe right now.
  listDockSetups: (projectId: number) =>
    request<DockSetupRun[]>(`/api/projects/${projectId}/dock/setups`),

  // U4 — the raw, per-project `.crs/dock.json` (unmerged — see
  // DockConfigResult's own doc comment). Distinct from listProjectDock
  // above, which returns the merged, Docker-discovery-enriched view
  // Dock.tsx renders from; this pair is for the editor only.
  getProjectDockConfig: (projectId: number) =>
    request<DockConfigResult>(`/api/projects/${projectId}/dock/config`),

  writeProjectDockConfig: (
    projectId: number,
    controls: DockControlInput[],
    expectedMtimeMs?: number | null,
  ) =>
    request<DockConfigResult>(`/api/projects/${projectId}/dock/config`, {
      method: "PUT",
      body: JSON.stringify({ controls, expectedMtimeMs }),
    }),

  // Issue #73 — Docker Compose service management for a discovered dock
  // control (control.docker). Both scoped to a `controlId` the server
  // re-resolves against this project's own discovery result server-side —
  // never trust-on-sight.
  checkDockerUpdate: (projectId: number, controlId: string) =>
    request<DockerUpdateCheckResult>(`/api/projects/${projectId}/docker/check-update`, {
      method: "POST",
      body: JSON.stringify({ controlId }),
    }),

  updateDockerStack: (projectId: number, controlId: string) =>
    request<DockerUpdateResult>(`/api/projects/${projectId}/docker/update`, {
      method: "POST",
      body: JSON.stringify({ controlId }),
    }),

  // Per-service, inline lifecycle actions — run synchronously server-side
  // (bounded compose operations), so the response is just success/failure,
  // never a session to render.
  restartDockerService: (projectId: number, controlId: string) =>
    request<DockerServiceActionResult>(`/api/projects/${projectId}/docker/service/restart`, {
      method: "POST",
      body: JSON.stringify({ controlId }),
    }),

  stopDockerService: (projectId: number, controlId: string) =>
    request<DockerServiceActionResult>(`/api/projects/${projectId}/docker/service/stop`, {
      method: "POST",
      body: JSON.stringify({ controlId }),
    }),

  startDockerService: (projectId: number, controlId: string) =>
    request<DockerServiceActionResult>(`/api/projects/${projectId}/docker/service/start`, {
      method: "POST",
      body: JSON.stringify({ controlId }),
    }),

  // Stack-wide lifecycle actions — each spawns a kind:"dock" session (same
  // shape as updateDockerStack above) so a slow compose operation streams
  // its own output instead of blocking the request.
  restartDockerStack: (projectId: number, controlId: string) =>
    request<DockerStackActionResult>(`/api/projects/${projectId}/docker/stack/restart`, {
      method: "POST",
      body: JSON.stringify({ controlId }),
    }),

  applyDockerStack: (projectId: number, controlId: string) =>
    request<DockerStackActionResult>(`/api/projects/${projectId}/docker/stack/apply`, {
      method: "POST",
      body: JSON.stringify({ controlId }),
    }),

  rebuildDockerStack: (projectId: number, controlId: string) =>
    request<DockerStackActionResult>(`/api/projects/${projectId}/docker/stack/rebuild`, {
      method: "POST",
      body: JSON.stringify({ controlId }),
    }),

  stopDockerStack: (projectId: number, controlId: string) =>
    request<DockerStackActionResult>(`/api/projects/${projectId}/docker/stack/stop`, {
      method: "POST",
      body: JSON.stringify({ controlId }),
    }),
};
