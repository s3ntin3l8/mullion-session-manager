// The status fixtures and the api stubs every StorageSection suite that
// renders the full section shares. Extracted from the former
// frontend/src/settings/sections/StorageSection.test.tsx when its stale
// developer worktrees suite moved to StorageSection.worktrees.test.tsx
// (issue #3699).
import { vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  api,
  type DockerStorageStatus,
  type SystemStats,
  type DevWorktreeStatus,
  type RemoveOrphanResult,
  type OpencodeStorageStatus,
  type TempStorageStatus,
  type CacheStorageStatus,
  type SpaceReportStatus,
  type CleanupJob,
  type CleanupStepState,
} from "../api/index.js";
import { useDashboardStore } from "../store/index.js";
import { DEFAULT_SETTINGS } from "../api/settings.js";

export const GIB = 1024 ** 3;
export const stats: SystemStats = {
  sampledAt: "2026-09-13T12:00:00.000Z",
  cpu: { logicalCores: 8, loadAverage1m: 2.5 },
  memory: { totalBytes: 64 * GIB, freeBytes: 16 * GIB },
  filesystems: [
    {
      labels: ["Home", "Working directory"],
      paths: ["/home", "/work"],
      available: true,
      totalBytes: 100 * GIB,
      freeBytes: 12 * GIB,
      freePercent: 12,
      severity: "warning",
    },
  ],
};

export const docker: DockerStorageStatus = {
  available: true,
  rows: [],
  totalSizeBytes: 10 * GIB,
  reclaimableBytes: 4 * GIB,
  estimates: { safeBytes: 2 * GIB, aggressiveBytes: 3 * GIB },
};

export const tempUnavailable: TempStorageStatus = {
  available: false,
  root: "/tmp",
  estimates: { safeBytes: 0, aggressiveBytes: 0, npmCacheBytes: 0 },
  candidates: { safe: 0, aggressive: 0 },
  claudeScratch: { warnings: [] },
};

export const noOpencode: OpencodeStorageStatus = {
  available: false,
  path: "/home/me/.local/share/opencode/opencode.db",
  fileBytes: 0,
  reclaimableBytes: 0,
  liveBytes: 0,
  inUse: false,
  holdersUnknown: false,
  compacting: false,
};

export const noWorktrees: DevWorktreeStatus = { available: true, candidates: [], totalBytes: 0 };

export const noCaches: CacheStorageStatus = {
  available: true,
  root: "/home/me/.cache",
  caches: [],
};

export const noSpace: SpaceReportStatus = {
  available: true,
  root: "/home/me",
  entries: [],
  scannedBytes: 0,
  filesystemUsedBytes: 88 * GIB,
  outsideBytes: 0,
  unreadableEntries: 0,
};

export const ready = <T extends object>(value: T) => ({
  ...value,
  state: "ready" as const,
  measuredAt: new Date().toISOString(),
});

export const stepOf = (
  source: CleanupStepState["source"],
  over: Partial<CleanupStepState> = {},
): CleanupStepState => ({
  source,
  label: {
    docker: "Docker",
    temp: "Temp files",
    caches: "Caches",
    opencode: "opencode database",
    worktrees: "Developer worktrees",
  }[source as "docker"],
  state: "done",
  reclaimedBytes: 0,
  ...over,
});

export const jobOf = (over: Partial<CleanupJob> = {}): CleanupJob => ({
  id: "job-1",
  mode: "safe",
  state: "done",
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  steps: [stepOf("docker"), stepOf("temp")],
  ...over,
});

/** The server finishes a job instantly: starting it returns it already done. */
export function mockCleanup(job: CleanupJob) {
  return vi.spyOn(api, "startCleanup").mockResolvedValue(job);
}

export async function confirm(name: string) {
  const button = await screen.findByRole("button", { name });
  await userEvent.click(button);
  await userEvent.click(button);
}

export function setup(
  overrides: {
    docker?: DockerStorageStatus;
    temp?: TempStorageStatus;
    caches?: CacheStorageStatus;
    opencode?: OpencodeStorageStatus;
    worktrees?: DevWorktreeStatus;
    space?: SpaceReportStatus;
  } = {},
) {
  useDashboardStore.setState({ settings: DEFAULT_SETTINGS, settingsLoaded: true });
  vi.spyOn(api, "getCacheStorage").mockResolvedValue(ready(overrides.caches ?? noCaches));
  vi.spyOn(api, "getOpencodeStorage").mockResolvedValue(ready(overrides.opencode ?? noOpencode));
  vi.spyOn(api, "getDevWorktrees").mockResolvedValue(ready(overrides.worktrees ?? noWorktrees));
  vi.spyOn(api, "getWorktreeArtifacts").mockResolvedValue(
    ready({ available: true, worktrees: [], byType: [], totalBytes: 0, idleDays: 7 }),
  );
  vi.spyOn(api, "getSpaceReport").mockResolvedValue(ready(overrides.space ?? noSpace));
  vi.spyOn(api, "getCleanupStatus").mockResolvedValue({ state: "idle" });
  vi.spyOn(api, "getOrphanRemoval").mockResolvedValue({ job: { state: "idle" }, recoveries: [] });
  vi.spyOn(api, "getSystemStats").mockResolvedValue(stats);
  vi.spyOn(api, "getDockerStorage").mockResolvedValue(ready(overrides.docker ?? docker));
  vi.spyOn(api, "getTempStorage").mockResolvedValue(ready(overrides.temp ?? tempUnavailable));
}

export function mockOrphanRemoval(result: RemoveOrphanResult) {
  const running = {
    id: "job-1",
    projectId: 1,
    path: "/p/.wt/stray",
    state: "running" as const,
    startedAt: new Date().toISOString(),
  };
  return vi.spyOn(api, "removeOrphanWorktree").mockImplementation(async () => {
    vi.mocked(api.getOrphanRemoval).mockResolvedValue({
      job: {
        ...running,
        state: "done",
        finishedAt: new Date().toISOString(),
        result,
      },
      recoveries:
        !result.removed && result.recoveryPath
          ? [
              {
                projectId: 1,
                originalPath: running.path,
                recoveryPath: result.recoveryPath,
                mayBePartial: result.reason === "remove-failed",
              },
            ]
          : [],
    });
    return running;
  });
}

/** Settings with these caches ticked for aggressive cleanup. */
export const withCaches = (cacheDirs: CacheStorageStatus["caches"][number]["id"][]) => ({
  ...DEFAULT_SETTINGS,
  diskCleanup: { ...DEFAULT_SETTINGS.diskCleanup, cacheDirs },
});
