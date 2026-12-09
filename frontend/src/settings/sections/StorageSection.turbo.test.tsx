// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "../../api/index.js";
import { StorageSection } from "./StorageSection.js";
import { useDashboardStore } from "../../store/index.js";
import { DEFAULT_SETTINGS } from "../../api/settings.js";

const GIB = 1024 ** 3;

function ready<T>(data: T) {
  return { state: "ready" as const, measuredAt: new Date().toISOString(), durationMs: 1, ...data };
}

afterEach(() => vi.restoreAllMocks());

describe("StorageSection Turborepo cache", () => {
  it("shows the cache per checkout and saves the age limit", async () => {
    useDashboardStore.setState({ settings: DEFAULT_SETTINGS, settingsLoaded: true });
    const empty = ready({ available: false });
    for (const name of [
      "getDockerStorage",
      "getOpencodeStorage",
      "getDevWorktrees",
      "getSpaceReport",
      "getTempStorage",
      "getAndroidImages",
    ] as const) {
      vi.spyOn(api, name).mockResolvedValue(empty as never);
    }
    vi.spyOn(api, "getCacheStorage").mockResolvedValue(
      ready({
        available: true,
        root: "/home/me/.cache",
        caches: [
          {
            id: "turbo",
            label: "Turborepo cache",
            bytes: 3 * GIB,
            exists: true,
            permanent: false,
            breakdown: [
              { project: "web", path: "/p/web/.wt/feat/.turbo/cache", bytes: 2 * GIB },
              { project: "web", path: "/p/web/.turbo/cache", bytes: GIB },
            ],
          },
        ],
      }) as never,
    );
    vi.spyOn(api, "getCleanupStatus").mockResolvedValue({ state: "idle" });
    vi.spyOn(api, "getOrphanRemoval").mockResolvedValue({ job: { state: "idle" }, recoveries: [] });
    vi.spyOn(api, "getSystemStats").mockResolvedValue({
      sampledAt: "2026-09-13T12:00:00.000Z",
      cpu: { logicalCores: 8, loadAverage1m: 1 },
      memory: { totalBytes: GIB, freeBytes: GIB },
      filesystems: [],
    });
    render(<StorageSection />);
    expect(await screen.findByText("Turborepo cache")).toBeInTheDocument();
    expect(screen.getByText(/\/p\/web\/\.wt\/feat\/\.turbo\/cache/)).toBeInTheDocument();
    const select = screen.getByLabelText("Turborepo cache age limit") as HTMLSelectElement;
    expect(select.value).toBe("7");
    await userEvent.selectOptions(select, "0");
    expect(useDashboardStore.getState().settings.diskCleanup.turboMaxAgeDays).toBe(0);
  });
});
