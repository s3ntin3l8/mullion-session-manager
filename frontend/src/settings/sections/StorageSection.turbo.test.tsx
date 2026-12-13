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
            totalBytes: 5 * GIB,
            byAge: [
              { maxAgeDays: 0, bytes: 4 * GIB },
              { maxAgeDays: 7, bytes: 3 * GIB },
            ],
            exists: true,
            permanent: false,
            breakdown: [
              {
                project: "web",
                path: "/p/web/.wt/feat/.turbo/cache",
                bytes: 2 * GIB,
                totalBytes: 3 * GIB,
                byAge: [
                  { maxAgeDays: 0, bytes: 3 * GIB },
                  { maxAgeDays: 7, bytes: 2 * GIB },
                ],
              },
              {
                project: "web",
                path: "/p/web/.turbo/cache",
                bytes: GIB,
                totalBytes: 2 * GIB,
                byAge: [
                  { maxAgeDays: 0, bytes: GIB },
                  { maxAgeDays: 7, bytes: GIB },
                ],
              },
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
    // Short names per checkout, the full path on hover.
    expect(screen.getByText(".wt/feat")).toBeInTheDocument();
    expect(screen.getByTitle("/p/web/.wt/feat/.turbo/cache")).toBeInTheDocument();
    expect(screen.getByText("checkout")).toBeInTheDocument();
    // The figure is what the age limit frees, not the whole directory.
    const row = screen.getByTestId("turbo-cache-details");
    expect(row.textContent).toContain("3.0 GiB");
    expect(row.textContent).toContain("of 5.0 GiB in all");
    expect(row.textContent).toContain("2.0 GiB of 3.0 GiB");
    const select = screen.getByLabelText("Turborepo cache age limit") as HTMLSelectElement;
    expect(select.value).toBe("7");
    await userEvent.selectOptions(select, "0");
    expect(useDashboardStore.getState().settings.diskCleanup.turboMaxAgeDays).toBe(0);
    // Picking a limit re-reads the probe's figure for it, without re-measuring.
    expect(row.textContent).toContain("4.0 GiB");
    expect(row.textContent).toContain("3.0 GiB of 3.0 GiB");
  });
});
