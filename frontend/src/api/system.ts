// Host-level, non-resource-scoped surface: the global launcher/action
// catalog, server info + self-update, and in-process auth — none of these
// are naturally "projects/sessions/tasks/github/git/hosts/workspaces/
// settings/docker/skills", so they're grouped here as their own domain
// rather than force-fit into one of those. See this PR's write-up for the
// deviation note. Split out of the former flat frontend/src/api.ts (PR 22
// of the refactoring roadmap).
import { request, setGlobalRateLimitMax } from "./client.js";
import type {
  Agent,
  ServerInfo,
  UpdateCheckResult,
  UpdateStatus,
  AuthStatus,
  SystemStats,
  DockerStorageStatus,
  DockerPruneMode,
  TempStorageStatus,
  CacheStorageStatus,
  OpencodeStorageStatus,
  SpaceReportStatus,
  Measured,
  DevWorktreeStatus,
  WorktreeArtifactStatus,
  OrphanRemovalStatus,
  OrphanRemovalSnapshot,
  CleanupJob,
  CleanupStatus,
} from "./types.js";
import type { Launcher } from "../../../src/shared/types.js";
import type {
  LeftoverCheckout,
  LeftoverRemoveResponse,
} from "../../../src/shared/leftover-worktrees.js";
import type { AndroidImagesStatus } from "./storage-types.js";

export function normalizeAgentId(id: string): string {
  return id.startsWith("agent:") ? id.slice(6) : id;
}

export const systemApi = {
  listGlobalActions: () => request<Launcher[]>("/api/actions"),

  listAgents: (refresh?: boolean) => request<Agent[]>(`/api/agents${refresh ? "?refresh=1" : ""}`),
  getSkipPermissionFlags: () =>
    request<Record<string, string>>("/api/agents/skip-permissions-flags"),

  // Issue #1006 — every call also seeds client.ts's global 429-breaker
  // discriminator with the server's actual rateLimit.max (operator-
  // configurable via RATE_LIMIT_MAX), so a later 429 elsewhere can tell a
  // shared-bucket hit from a route-scoped one. Seeded here (not at one call
  // site) so it's live before ANY of this function's six call sites' own
  // first 429 could occur. Residual gap: if THIS request is itself the one
  // that 429s from the global bucket, the seed never lands for it — the
  // per-key breaker still covers that single retry, just not the wider
  // gate, until a later successful call gets through.
  //
  // Deliberately NOT `async () => { const info = await request(...); ...;
  // return info; }` — wrapping the request in an extra `await` returns a
  // NEW promise that resolves one microtask tick later than `request()`'s
  // own, which BrowserPanel.test.tsx's "re-requests a preview when Reload
  // is clicked" pins as observable: its project-bound preview effect races
  // an in-flight `await api.getServerInfo()` against that same effect's own
  // cleanup (`cancelled = true`) when `savedUrls` updates mid-flight, and
  // the extra tick was enough to flip which one wins, silently dropping a
  // preview-creation call. Attaching the seed as a second subscriber on the
  // SAME promise `request()` returns keeps that promise's resolution timing
  // untouched for every caller.
  getServerInfo: () => {
    const info = request<ServerInfo>("/api/server-info");
    info.then((data) => setGlobalRateLimitMax(data.rateLimit.max)).catch(() => {});
    return info;
  },
  checkForUpdate: (force?: boolean) =>
    request<UpdateCheckResult>(`/api/updates/check${force ? "?force=true" : ""}`),
  getUpdateStatus: () => request<UpdateStatus>("/api/updates/status"),
  applyUpdate: (version: string, assetUrl: string, checksumUrl: string) =>
    request<UpdateStatus>("/api/updates/apply", {
      method: "POST",
      body: JSON.stringify({ version, assetUrl, checksumUrl }),
    }),

  // Never gated by src/plugins/auth.ts's own onRequest hook (see its
  // /api/auth/ prefix exemption) — a request has to be able to reach these
  // to authenticate in the first place.
  getAuthStatus: () => request<AuthStatus>("/api/auth/me"),

  login: (token: string) =>
    request<void>("/api/auth/login", { method: "POST", body: JSON.stringify({ token }) }),

  logout: () => request<void>("/api/auth/logout", { method: "POST" }),

  // `refresh` skips the server's short-lived cache. For the slow storage
  // measurements it asks for a new run; a run already in progress is joined,
  // never doubled.
  getSystemStats: (refresh?: boolean, options?: { sessionMemory?: boolean }) => {
    const query = new URLSearchParams();
    if (refresh) query.set("refresh", "1");
    if (options?.sessionMemory) query.set("sessionMemory", "1");
    const suffix = query.toString();
    return request<SystemStats>(`/api/system-stats${suffix ? `?${suffix}` : ""}`);
  },
  getDockerStorage: (refresh?: boolean) =>
    request<Measured<DockerStorageStatus>>(`/api/storage/docker${refresh ? "?refresh=1" : ""}`),

  getTempStorage: (refresh?: boolean) =>
    request<Measured<TempStorageStatus>>(`/api/storage/temp${refresh ? "?refresh=1" : ""}`),

  getCacheStorage: (refresh?: boolean) =>
    request<Measured<CacheStorageStatus>>(`/api/storage/caches${refresh ? "?refresh=1" : ""}`),

  getAndroidImages: (refresh?: boolean) =>
    request<Measured<AndroidImagesStatus>>(
      `/api/storage/android-images${refresh ? "?refresh=1" : ""}`,
    ),

  getOpencodeStorage: (refresh?: boolean) =>
    request<Measured<OpencodeStorageStatus>>(`/api/storage/opencode${refresh ? "?refresh=1" : ""}`),

  getSpaceReport: (refresh?: boolean) =>
    request<Measured<SpaceReportStatus>>(`/api/storage/space${refresh ? "?refresh=1" : ""}`),

  getDevWorktrees: (refresh?: boolean) =>
    request<Measured<DevWorktreeStatus>>(`/api/storage/worktrees${refresh ? "?refresh=1" : ""}`),

  getWorktreeArtifacts: (refresh?: boolean) =>
    request<Measured<WorktreeArtifactStatus>>(
      `/api/storage/worktree-artifacts${refresh ? "?refresh=1" : ""}`,
    ),

  getLeftoverWorktrees: () =>
    request<{ checkouts: LeftoverCheckout[] }>("/api/storage/leftover-worktrees"),

  removeLeftoverWorktree: (projectId: number, hostId: string, name: string, force: boolean) =>
    request<LeftoverRemoveResponse>("/api/storage/leftover-worktrees/remove", {
      method: "POST",
      body: JSON.stringify({ projectId, hostId, name, force }),
    }),

  removeOrphanWorktree: (projectId: number, path: string) =>
    request<OrphanRemovalStatus>("/api/storage/worktrees/remove-orphan", {
      method: "POST",
      body: JSON.stringify({ projectId, path }),
    }),

  getOrphanRemoval: () => request<OrphanRemovalSnapshot>("/api/storage/worktrees/remove-orphan"),

  // Starts a cleanup in the background and returns at once; the server decides
  // which sources take part. Only the ticked cache ids that are ALSO in the
  // saved settings are emptied (settings are saved on a short debounce, so the
  // stored set can briefly lag an untick). 409 means one is already running.
  startCleanup: (mode: DockerPruneMode, cacheDirs?: string[], optIns?: string[]) =>
    request<CleanupJob>("/api/storage/cleanup", {
      method: "POST",
      body: JSON.stringify({
        mode,
        ...(cacheDirs ? { cacheDirs } : {}),
        ...(optIns ? { optIns } : {}),
      }),
    }),
  getCleanupStatus: () => request<CleanupStatus>("/api/storage/cleanup"),

  listOpenCodeModels: () => request<string[]>("/api/opencode/models"),
  listAgyModels: () => request<string[]>("/api/agy/models"),
  listCodexModels: () => request<string[]>("/api/codex/models"),
  // Issue #1784 — mcode's catalog is `provider/model` ids, read from mcode's
  // own config.yaml (not from `mcode provider list --json`, which reports an
  // empty model list for mcode's own MiniMax providers).
  listMcodeModels: () => request<string[]>("/api/mcode/models"),
  listGrokModels: () => request<string[]>("/api/grok/models"),
};
