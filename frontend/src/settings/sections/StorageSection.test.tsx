// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  api,
  ApiError,
  RateLimitedError,
  type DockerStorageStatus,
  type OpencodeStorageStatus,
  type TempStorageStatus,
  type CacheStorageStatus,
  type SpaceReportStatus,
  type CleanupStepState,
} from "../../api/index.js";
import { StorageSection } from "./StorageSection.js";
import { useDashboardStore } from "../../store/index.js";
import { DEFAULT_SETTINGS } from "../../api/settings.js";
import {
  GIB,
  stats,
  docker,
  noSpace,
  ready,
  stepOf,
  jobOf,
  mockCleanup,
  confirm,
  setup,
} from "../../test/storageSectionFixtures.js";

// The stale developer worktrees suite (#1605) is in
// StorageSection.worktrees.test.tsx (#3699).
const withCaches = (cacheDirs: typeof DEFAULT_SETTINGS.diskCleanup.cacheDirs) => ({
  ...DEFAULT_SETTINGS,
  diskCleanup: { ...DEFAULT_SETTINGS.diskCleanup, cacheDirs },
});

describe("Settings -> Storage", () => {
  afterEach(() => vi.restoreAllMocks());

  it("shows each filesystem with a usage meter, and each tier's estimate per source", async () => {
    setup();
    render(<StorageSection />);
    expect(await screen.findByText("Home, Working directory")).toBeInTheDocument();
    expect(screen.getByText("12 GiB free of 100 GiB (12.0%)")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "88% used" })).toBeInTheDocument();
    const safe = (await screen.findByText("Safe")).closest(".storage-tier") as HTMLElement;
    const aggressive = screen.getByText("Aggressive").closest(".storage-tier") as HTMLElement;
    expect(within(safe).getByText("Docker").nextElementSibling).toHaveTextContent("2.0 GiB");
    expect(within(aggressive).getByText("Docker").nextElementSibling).toHaveTextContent("3.0 GiB");
    expect(within(safe).getByText(/^≈ 2.0 GiB/)).toBeInTheDocument();
  });

  describe("measuring in the background", () => {
    const measuringOnly = { state: "measuring" as const, measuredAt: null };
    const tempReady: TempStorageStatus = {
      available: true,
      root: "/tmp",
      estimates: { safeBytes: GIB, aggressiveBytes: 4 * GIB, npmCacheBytes: GIB },
      candidates: { safe: 3, aggressive: 9 },
      claudeScratch: { warnings: [] },
    };

    it("shows disks and Docker while temp files are still being measured", async () => {
      setup();
      vi.spyOn(api, "getTempStorage").mockResolvedValue(measuringOnly);
      render(<StorageSection />);
      expect(await screen.findByText("Home, Working directory")).toBeInTheDocument();
      const safe = screen.getByText("Safe").closest(".storage-tier") as HTMLElement;
      expect(await within(safe).findByText("2.0 GiB")).toBeInTheDocument();
      expect(within(safe).getByText("Temp files").nextElementSibling).toHaveTextContent(
        "measuring…",
      );
      // A total with something still missing is marked as a floor.
      expect(within(safe).getByText(/^≈ 2.0 GiB\+$/)).toBeInTheDocument();
      // The server decides what runs, so cleanup doesn't wait for the figures.
      expect(screen.getByRole("button", { name: "Clean up (safe)…" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Measuring…" })).toBeDisabled();
    });

    it("polls a measuring probe until it settles, then stops", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        setup();
        const temp = vi
          .spyOn(api, "getTempStorage")
          .mockResolvedValueOnce(measuringOnly)
          .mockResolvedValue(ready(tempReady));
        render(<StorageSection />);
        await screen.findByText("Home, Working directory");
        expect(temp).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(2100);
        const aggressive = screen.getByText("Aggressive").closest(".storage-tier") as HTMLElement;
        await waitFor(() =>
          expect(within(aggressive).getByText("npm cache").nextElementSibling).toHaveTextContent(
            "1.0 GiB",
          ),
        );
        expect(within(aggressive).getByText("Temp files").nextElementSibling).toHaveTextContent(
          "3.0 GiB",
        );
        const calls = temp.mock.calls.length;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(temp).toHaveBeenCalledTimes(calls);
        await waitFor(() =>
          expect(screen.getByRole("button", { name: "Aggressive cleanup…" })).toBeEnabled(),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("asks for new measurements on Refresh and shows it working", async () => {
      setup();
      let finish!: (value: ReturnType<typeof ready<DockerStorageStatus>>) => void;
      render(<StorageSection />);
      const button = await screen.findByRole("button", { name: "Refresh" });
      await waitFor(() => expect(button).toBeEnabled());
      vi.mocked(api.getDockerStorage).mockImplementation(
        (refresh) =>
          new Promise((resolve) => {
            if (refresh) finish = resolve;
            else resolve(ready(docker));
          }),
      );
      await userEvent.click(button);
      expect(api.getDockerStorage).toHaveBeenLastCalledWith(true);
      expect(api.getTempStorage).toHaveBeenLastCalledWith(true);
      expect(api.getSystemStats).toHaveBeenLastCalledWith(true);
      expect(screen.getByRole("button", { name: "Measuring…" })).toBeDisabled();
      finish(ready(docker));
      await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
    });

    it("shows a filesystem that can't be measured as unavailable, not as a low-disk alert", async () => {
      setup();
      vi.spyOn(api, "getSystemStats").mockResolvedValue({
        ...stats,
        filesystems: [
          { labels: ["Gone"], paths: ["/mnt/gone"], available: false, error: "ENOENT" },
        ],
      });
      render(<StorageSection />);
      const figure = await screen.findByText("ENOENT");
      expect(figure).toHaveClass("resource-unavailable");
      expect(figure).not.toHaveClass("resource-critical");
      expect(screen.queryByRole("img", { name: /used/ })).not.toBeInTheDocument();
    });

    it("says how long ago the oldest figure was measured", async () => {
      setup();
      const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString();
      vi.spyOn(api, "getDockerStorage").mockResolvedValue({
        ...docker,
        state: "ready",
        measuredAt: tenMinutesAgo,
      });
      render(<StorageSection />);
      expect(await screen.findByText("Measured 10m ago")).toBeInTheDocument();
    });

    it("keeps old figures on screen, marked as updating, while a re-measure runs", async () => {
      setup();
      vi.spyOn(api, "getDockerStorage").mockResolvedValue({
        ...docker,
        state: "measuring",
        measuredAt: new Date().toISOString(),
      });
      render(<StorageSection />);
      const safe = (await screen.findByText("Safe")).closest(".storage-tier") as HTMLElement;
      expect(await within(safe).findByText("2.0 GiB · updating…")).toBeInTheDocument();
    });

    it("reports a probe that failed, and still allows cleanup of the rest", async () => {
      setup();
      vi.spyOn(api, "getTempStorage").mockResolvedValue({
        state: "error",
        measuredAt: null,
        error: "disk gone",
      });
      render(<StorageSection />);
      const safe = (await screen.findByText("Safe")).closest(".storage-tier") as HTMLElement;
      expect(await within(safe).findByText(/disk gone/)).toBeInTheDocument();
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Clean up (safe)…" })).toBeEnabled(),
      );
    });

    it.each([
      ["temp files", "getTempStorage", { available: false, root: "/tmp", error: "EACCES: /tmp" }],
      ["opencode", "getOpencodeStorage", { available: false, path: "/x", error: "db unreadable" }],
      ["worktrees", "getDevWorktrees", { available: false, candidates: [], error: "git failed" }],
    ] as const)(
      "keeps the %s row and says why when it reports an error",
      async (_label, method, payload) => {
        setup();
        vi.spyOn(api, method).mockResolvedValue({
          ...payload,
          state: "ready",
          measuredAt: new Date().toISOString(),
        } as never);
        render(<StorageSection />);
        const message = payload.error;
        expect((await screen.findAllByText(new RegExp(message))).length).toBeGreaterThan(0);
      },
    );

    it("leaves opencode out when it simply isn't there", async () => {
      setup();
      render(<StorageSection />);
      await screen.findByText("Home, Working directory");
      expect(screen.queryByText("opencode database")).not.toBeInTheDocument();
    });

    it("shows a failed request for a probe instead of measuring forever", async () => {
      setup();
      vi.spyOn(api, "getTempStorage").mockRejectedValue(new Error("network"));
      render(<StorageSection />);
      const safe = (await screen.findByText("Safe")).closest(".storage-tier") as HTMLElement;
      expect(await within(safe).findByText(/Could not load/)).toBeInTheDocument();
    });

    it("shows a failed disk-usage request", async () => {
      setup();
      vi.spyOn(api, "getSystemStats").mockRejectedValue(new Error("network"));
      render(<StorageSection />);
      expect(await screen.findByText("Could not load disk usage")).toBeInTheDocument();
    });

    it("lists the npm cache on its own in the aggressive tier only", async () => {
      setup({ temp: tempReady });
      render(<StorageSection />);
      const aggressive = (await screen.findByText("Aggressive")).closest(
        ".storage-tier",
      ) as HTMLElement;
      const safe = screen.getByText("Safe").closest(".storage-tier") as HTMLElement;
      expect(await within(aggressive).findByText("npm cache")).toBeInTheDocument();
      expect(within(safe).queryByText("npm cache")).not.toBeInTheDocument();
      // 4 GiB aggressive temp total, of which 1 GiB is the npm cache.
      expect(within(aggressive).getByText("Temp files").nextElementSibling).toHaveTextContent(
        "3.0 GiB",
      );
    });
  });

  it("explains why Docker is missing from the tiers when it is unavailable", async () => {
    setup({
      docker: {
        available: false,
        rows: [],
        totalSizeBytes: 0,
        reclaimableBytes: 0,
        estimates: { safeBytes: null, aggressiveBytes: 0 },
        error: "permission denied",
      },
    });
    render(<StorageSection />);
    expect(
      await screen.findByText(/Docker cleanup unavailable: permission denied/),
    ).toBeInTheDocument();
    const safe = screen.getByText("Safe").closest(".storage-tier") as HTMLElement;
    expect(within(safe).queryByText("Docker")).not.toBeInTheDocument();
  });
  it("labels the armed safe button without moving or arming the aggressive one", async () => {
    setup();
    render(<StorageSection />);
    const safe = await screen.findByRole("button", { name: "Clean up (safe)…" });
    await waitFor(() => expect(safe).toBeEnabled());
    await userEvent.click(safe);
    expect(screen.getByRole("button", { name: /Confirm safe cleanup/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Aggressive cleanup…" })).not.toHaveClass("armed");
  });
  it("says when Claude scratch is left alone, and which registry files were skipped", async () => {
    setup({
      temp: {
        available: true,
        root: "/tmp",
        estimates: { safeBytes: 0, aggressiveBytes: 0, npmCacheBytes: 0 },
        candidates: { safe: 0, aggressive: 0 },
        claudeScratch: {
          skipped: "/home/me/.claude/sessions/x.json is unparseable and its process may be running",
          warnings: [
            "/home/me/.claude/sessions/9.json is unparseable; skipped (its process is gone)",
          ],
        },
      },
    });
    render(<StorageSection />);
    expect(await screen.findByText(/is being left alone:/)).toHaveTextContent(
      "x.json is unparseable and its process may be running",
    );
    expect(screen.getByText(/9\.json is unparseable; skipped/)).toBeInTheDocument();
  });

  describe("running a cleanup", () => {
    it("requires two clicks, starts the job once, and shows what it freed", async () => {
      setup();
      mockCleanup(jobOf({ steps: [stepOf("docker", { reclaimedBytes: GIB }), stepOf("temp")] }));
      render(<StorageSection />);
      const first = await screen.findByRole("button", { name: "Clean up (safe)…" });
      await userEvent.click(first);
      expect(api.startCleanup).not.toHaveBeenCalled();
      await userEvent.click(first);
      await waitFor(() => expect(api.startCleanup).toHaveBeenCalledOnce());
      expect(api.startCleanup).toHaveBeenCalledWith("safe", [], []);
      expect(
        await screen.findByText("Freed 1.0 GiB (Docker 1.0 GiB, temp files 0 B)."),
      ).toBeInTheDocument();
    });

    it("is available before anything has finished measuring: the server decides what runs", async () => {
      setup();
      vi.spyOn(api, "getTempStorage").mockReturnValue(new Promise(() => {}));
      vi.spyOn(api, "getDockerStorage").mockReturnValue(new Promise(() => {}));
      mockCleanup(jobOf());
      render(<StorageSection />);
      const safe = await screen.findByRole("button", { name: "Clean up (safe)…" });
      expect(safe).toBeEnabled();
      expect(screen.getByRole("button", { name: "Aggressive cleanup…" })).toBeEnabled();
    });

    it("runs the aggressive tier with its own mode", async () => {
      setup();
      mockCleanup(
        jobOf({
          mode: "aggressive",
          steps: [stepOf("docker", { reclaimedBytes: 3 * GIB, note: "step failed" })],
        }),
      );
      render(<StorageSection />);
      await confirm("Aggressive cleanup…");
      await waitFor(() => expect(api.startCleanup).toHaveBeenCalledWith("aggressive", [], []));
      expect(
        await screen.findByText("Freed 3.0 GiB, then stopped: step failed"),
      ).toBeInTheDocument();
    });

    it("sends the ticked caches along, and nothing when none are ticked", async () => {
      setup({
        caches: {
          available: true,
          root: "/home/me/.cache",
          caches: [{ id: "pip", label: "pip", bytes: GIB, exists: true, permanent: false }],
        },
      });
      useDashboardStore.setState({ settings: withCaches(["pip"]) });
      mockCleanup(jobOf({ mode: "aggressive" }));
      render(<StorageSection />);
      await confirm("Aggressive cleanup…");
      await waitFor(() => expect(api.startCleanup).toHaveBeenCalledWith("aggressive", ["pip"], []));
    });

    it("lists each source's outcome, with why one was skipped or failed", async () => {
      setup();
      mockCleanup(
        jobOf({
          mode: "aggressive",
          steps: [
            stepOf("docker", { state: "skipped", note: "Docker unavailable: permission denied" }),
            stepOf("temp", { reclaimedBytes: GIB / 2 }),
            stepOf("opencode", { state: "skipped", note: "opencode is running" }),
            stepOf("worktrees", { state: "error", note: "network" }),
          ],
        }),
      );
      render(<StorageSection />);
      await confirm("Aggressive cleanup…");
      const panel = (await screen.findByText(/^Last cleanup \(aggressive/)).closest(
        ".storage-job",
      ) as HTMLElement;
      const row = (label: string) => within(panel).getByText(label).nextElementSibling;
      expect(row("Docker")).toHaveTextContent("skipped: Docker unavailable: permission denied");
      expect(row("Temp files")).toHaveTextContent("freed 512 MiB");
      expect(row("opencode database")).toHaveTextContent("skipped: opencode is running");
      expect(row("Developer worktrees")).toHaveTextContent("failed: network");
      expect(
        within(panel).getByText(
          "Freed 512 MiB (temp files 512 MiB, developer worktrees 0 B), then stopped: network",
        ),
      ).toBeInTheDocument();
    });

    it("says what failed when nothing was freed", async () => {
      setup();
      mockCleanup(jobOf({ steps: [stepOf("docker", { state: "error", note: "failed" })] }));
      render(<StorageSection />);
      await confirm("Clean up (safe)…");
      expect(await screen.findAllByText("failed")).not.toHaveLength(0);
    });

    it("mentions developer worktrees only when they did or reported something", async () => {
      setup();
      mockCleanup(
        jobOf({
          mode: "aggressive",
          steps: [stepOf("docker", { reclaimedBytes: 7 }), stepOf("worktrees")],
        }),
      );
      render(<StorageSection />);
      await confirm("Aggressive cleanup…");
      expect(await screen.findByText("Freed 7 B.")).toBeInTheDocument();
    });

    it("includes developer worktrees in the sentence when they freed space", async () => {
      setup();
      mockCleanup(
        jobOf({
          mode: "aggressive",
          steps: [stepOf("docker"), stepOf("worktrees", { reclaimedBytes: 3 * GIB })],
        }),
      );
      render(<StorageSection />);
      await confirm("Aggressive cleanup…");
      expect(await screen.findByText(/developer worktrees 3.0 GiB/)).toBeInTheDocument();
    });

    it("shows the error when the cleanup can't be started", async () => {
      setup();
      vi.spyOn(api, "startCleanup").mockRejectedValue(new RateLimitedError(429, 12_300));
      render(<StorageSection />);
      await confirm("Clean up (safe)…");
      expect(
        await screen.findByText("Too many cleanup requests. Try again in 13 s."),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Clean up (safe)…" })).toBeEnabled();
    });

    it("falls back to a generic message for an unexpected start failure", async () => {
      setup();
      vi.spyOn(api, "startCleanup").mockRejectedValue(new Error("network"));
      render(<StorageSection />);
      await confirm("Clean up (safe)…");
      expect(await screen.findByText("Could not start the cleanup.")).toBeInTheDocument();
    });

    it("joins a cleanup another tab already started instead of reporting an error", async () => {
      setup();
      const running = jobOf({
        state: "running",
        finishedAt: undefined,
        steps: [stepOf("docker", { state: "running" })],
      });
      vi.spyOn(api, "startCleanup").mockRejectedValue(
        new ApiError("A cleanup is already running", 409),
      );
      render(<StorageSection />);
      await screen.findByText("Safe");
      vi.mocked(api.getCleanupStatus).mockResolvedValue(running);
      await confirm("Clean up (safe)…");
      expect(await screen.findByText("Cleaning up (safe)…")).toBeInTheDocument();
      expect(screen.queryByText("A cleanup is already running")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Aggressive cleanup…" })).toBeDisabled();
    });
  });

  describe("a cleanup that runs in the background", () => {
    it("says so when the status of a cleanup it joined can't be read", async () => {
      setup();
      vi.spyOn(api, "startCleanup").mockRejectedValue(
        new ApiError("A cleanup is already running", 409),
      );
      render(<StorageSection />);
      await screen.findByText("Safe");
      vi.mocked(api.getCleanupStatus).mockRejectedValue(new Error("network"));
      await confirm("Clean up (safe)…");
      expect(
        await screen.findByText(
          "A cleanup is already running, but its progress could not be read.",
        ),
      ).toBeInTheDocument();
    });

    it("picks up a cleanup another tab started when the idle tab regains focus", async () => {
      setup();
      render(<StorageSection />);
      await screen.findByText("Safe");
      expect(screen.getByRole("button", { name: "Aggressive cleanup…" })).toBeEnabled();
      vi.mocked(api.getCleanupStatus).mockResolvedValue(
        jobOf({
          state: "running",
          finishedAt: undefined,
          steps: [stepOf("docker", { state: "running" })],
        }),
      );
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(await screen.findByText("Cleaning up (safe)…")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Aggressive cleanup…" })).toBeDisabled();
    });

    it("keeps a finished step's note next to its figure", async () => {
      setup();
      vi.mocked(api.getCleanupStatus).mockResolvedValue(
        jobOf({
          steps: [
            stepOf("temp", { state: "done", reclaimedBytes: 2 * GIB, note: "stopped early" }),
          ],
        }),
      );
      render(<StorageSection />);
      // A note is prose that wraps; a bare figure stays on one line.
      expect(await screen.findByText("freed 2.0 GiB: stopped early")).toHaveClass("has-note");
    });

    const running = (steps: CleanupStepState[]) =>
      jobOf({ state: "running", finishedAt: undefined, steps });

    it("shows one already running on load, with both buttons disabled", async () => {
      setup();
      vi.mocked(api.getCleanupStatus).mockResolvedValue(
        running([stepOf("docker", { state: "running" }), stepOf("temp", { state: "pending" })]),
      );
      render(<StorageSection />);
      expect(await screen.findByText("Cleaning up (safe)…")).toBeInTheDocument();
      const safe = screen.getByRole("button", { name: "Cleaning up…" });
      expect(safe).toBeDisabled();
      expect(screen.getByRole("button", { name: "Aggressive cleanup…" })).toBeDisabled();
      const panel = screen.getByText("Cleaning up (safe)…").closest(".storage-job") as HTMLElement;
      expect(within(panel).getByText("Docker").nextElementSibling).toHaveTextContent(
        "cleaning up…",
      );
      expect(within(panel).getByText("Temp files").nextElementSibling).toHaveTextContent(
        "waiting…",
      );
    });

    it("shows the last cleanup on load without re-measuring anything", async () => {
      setup();
      vi.mocked(api.getCleanupStatus).mockResolvedValue(
        jobOf({ steps: [stepOf("docker", { reclaimedBytes: GIB })] }),
      );
      render(<StorageSection />);
      expect(await screen.findByText(/^Last cleanup \(safe, just now\)/)).toBeInTheDocument();
      expect(screen.getByText("Freed 1.0 GiB.")).toBeInTheDocument();
      expect(api.getDockerStorage).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "Clean up (safe)…" })).toBeEnabled();
    });

    it("follows the job until it is done, then re-measures and stops polling", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        setup();
        const status = vi.mocked(api.getCleanupStatus);
        status.mockResolvedValue({ state: "idle" });
        vi.spyOn(api, "startCleanup").mockResolvedValue(
          running([stepOf("docker", { state: "running" }), stepOf("temp", { state: "pending" })]),
        );
        render(<StorageSection />);
        await confirm("Clean up (safe)…");
        expect(await screen.findByText("Cleaning up (safe)…")).toBeInTheDocument();
        expect(api.getDockerStorage).toHaveBeenCalledTimes(1);

        // First poll: Docker is done, temp is running.
        status.mockResolvedValue(
          running([
            stepOf("docker", { reclaimedBytes: GIB }),
            stepOf("temp", { state: "running" }),
          ]),
        );
        await vi.advanceTimersByTimeAsync(2100);
        await waitFor(() =>
          expect(
            screen.getByText("Docker", { selector: ".storage-job span" }).nextElementSibling,
          ).toHaveTextContent("freed 1.0 GiB"),
        );
        expect(api.getDockerStorage).toHaveBeenCalledTimes(1);

        // Second poll: finished. The figures are measured again, once.
        status.mockResolvedValue(
          jobOf({
            steps: [
              stepOf("docker", { reclaimedBytes: GIB }),
              stepOf("temp", { reclaimedBytes: GIB }),
            ],
          }),
        );
        await vi.advanceTimersByTimeAsync(2100);
        expect(
          await screen.findByText("Freed 2.0 GiB (Docker 1.0 GiB, temp files 1.0 GiB)."),
        ).toBeInTheDocument();
        await waitFor(() => expect(api.getDockerStorage).toHaveBeenLastCalledWith(true));
        const polls = status.mock.calls.length;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(status).toHaveBeenCalledTimes(polls);
        expect(screen.getByRole("button", { name: "Clean up (safe)…" })).toBeEnabled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("says so, and re-measures, when the server forgot the job (it restarted mid-cleanup)", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        setup();
        vi.mocked(api.getCleanupStatus).mockResolvedValue(
          running([stepOf("docker", { state: "running" })]),
        );
        render(<StorageSection />);
        expect(await screen.findByText("Cleaning up (safe)…")).toBeInTheDocument();
        vi.mocked(api.getCleanupStatus).mockResolvedValue({ state: "idle" });
        await vi.advanceTimersByTimeAsync(2100);
        expect(await screen.findByText(/The cleanup was interrupted/)).toBeInTheDocument();
        await waitFor(() => expect(api.getDockerStorage).toHaveBeenLastCalledWith(true));
        expect(screen.getByRole("button", { name: "Clean up (safe)…" })).toBeEnabled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps what is on screen when a status poll fails", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        setup();
        vi.mocked(api.getCleanupStatus).mockResolvedValue(
          running([stepOf("docker", { state: "running" })]),
        );
        render(<StorageSection />);
        expect(await screen.findByText("Cleaning up (safe)…")).toBeInTheDocument();
        vi.mocked(api.getCleanupStatus).mockRejectedValue(new Error("offline"));
        await vi.advanceTimersByTimeAsync(2100);
        expect(screen.getByText("Cleaning up (safe)…")).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("opencode database compaction (#1604)", () => {
    const opencode: OpencodeStorageStatus = {
      available: true,
      path: "/home/me/.local/share/opencode/opencode.db",
      fileBytes: 17 * GIB,
      reclaimableBytes: 15 * GIB,
      liveBytes: 2 * GIB,
      inUse: false,
      holdersUnknown: false,
      compacting: false,
    };

    it("shows the file size and what compacting returns, and nothing when opencode is absent", async () => {
      setup({ opencode });
      const { unmount } = render(<StorageSection />);
      const row = (await screen.findByText("opencode database")).closest(
        ".storage-tier-row",
      ) as HTMLElement;
      // The label renders while the figure still reads "measuring…": wait for it.
      await waitFor(() => expect(row).toHaveTextContent("15 GiB"));
      expect(screen.getByText(/17 GiB/)).toBeInTheDocument();
      expect(screen.getByText(/skipped whenever opencode is running/)).toBeInTheDocument();
      unmount();
      vi.restoreAllMocks();
      setup();
      render(<StorageSection />);
      await screen.findByText("Disk cleanup");
      expect(screen.queryByText("opencode database")).not.toBeInTheDocument();
    });
  });

  describe("last opencode compaction", () => {
    const base: OpencodeStorageStatus = {
      available: true,
      path: "/home/me/.local/share/opencode/opencode.db",
      fileBytes: 2 * GIB,
      reclaimableBytes: 0,
      liveBytes: 2 * GIB,
      inUse: false,
      holdersUnknown: false,
      compacting: false,
    };

    it("reports the last outcome, freed bytes or error", async () => {
      setup({
        opencode: {
          ...base,
          lastPrune: {
            output: "Compacted opencode.db.",
            reclaimedBytes: 15 * GIB,
            finishedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      });
      const { unmount } = render(<StorageSection />);
      expect(await screen.findByText(/Compacted opencode\.db\. Freed 15 GiB/)).toBeInTheDocument();
      unmount();
      vi.restoreAllMocks();
      setup({
        opencode: {
          ...base,
          lastPrune: {
            output: "",
            reclaimedBytes: 0,
            error: "disk full",
            finishedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      });
      render(<StorageSection />);
      expect(await screen.findByText(/failed: disk full/)).toBeInTheDocument();
    });
  });

  describe("opt-in ~/.cache cleanup (#1606)", () => {
    const caches: CacheStorageStatus = {
      available: true,
      root: "/home/me/.cache",
      caches: [
        {
          id: "ms-playwright",
          label: "Playwright browsers",
          bytes: 2 * GIB,
          exists: true,
          permanent: false,
        },
        { id: "pip", label: "pip", bytes: GIB, exists: true, permanent: false },
        { id: "go-build", label: "Go build cache", bytes: 0, exists: false, permanent: false },
      ],
    };

    it("lists existing caches, hides missing ones, and saves the opted-in ids", async () => {
      setup({ caches });
      render(<StorageSection />);
      const toggle = await screen.findByRole("button", {
        name: "Clean Playwright browsers in aggressive cleanup",
      });
      expect(screen.queryByText("Go build cache")).not.toBeInTheDocument();
      await userEvent.click(toggle);
      expect(useDashboardStore.getState().settings.diskCleanup.cacheDirs).toEqual([
        "ms-playwright",
      ]);
    });

    it("keeps an opted-in cache that vanished from disk listed so the stale opt-in can be cleared", async () => {
      setup({ caches });
      useDashboardStore.setState({ settings: withCaches(["go-build"]) });
      render(<StorageSection />);
      const toggle = await screen.findByRole("button", {
        name: "Clean Go build cache in aggressive cleanup",
      });
      expect(screen.getByText("not found")).toBeInTheDocument();
      await userEvent.click(toggle);
      expect(useDashboardStore.getState().settings.diskCleanup.cacheDirs).toEqual([]);
    });
  });
});

describe("Settings -> Storage: progress and where the space is", () => {
  afterEach(() => vi.restoreAllMocks());

  const startedAgo = (ms: number) => new Date(Date.now() - ms).toISOString();

  it("says how long a measurement has run, and that it carries on if the page is left", async () => {
    setup();
    vi.spyOn(api, "getTempStorage").mockResolvedValue({
      state: "measuring",
      measuredAt: null,
      startedAt: startedAgo(80_000),
    });
    render(<StorageSection />);
    const safe = (await screen.findByText("Safe")).closest(".storage-tier") as HTMLElement;
    expect(within(safe).getByText("Temp files").nextElementSibling).toHaveTextContent(
      /measuring… 1m \d+s/,
    );
    const note = await screen.findByRole("status");
    expect(note).toHaveTextContent(/Measuring for 1m/);
    expect(note).toHaveTextContent(/leave this page and come back/);
  });

  it("says how long the slowest measurement took next to its age", async () => {
    setup();
    vi.spyOn(api, "getDockerStorage").mockResolvedValue({
      ...ready(docker),
      durationMs: 42_000,
    });
    render(<StorageSection />);
    expect(await screen.findByText(/slowest took 42s/)).toBeInTheDocument();
  });

  it("names the process holding opencode's database, and what closing it would free", async () => {
    setup({
      opencode: {
        available: true,
        path: "/home/me/.local/share/opencode/opencode.db",
        fileBytes: 18 * GIB,
        reclaimableBytes: 15 * GIB,
        liveBytes: 3 * GIB,
        inUse: true,
        holders: [{ pid: 3310180, command: "opencode serve --service" }],
        holdersUnknown: false,
        compacting: false,
      },
    });
    render(<StorageSection />);
    const row = (await screen.findByText("opencode database")).closest(
      ".storage-tier-row",
    ) as HTMLElement;
    expect(row).toHaveTextContent("pid 3310180: opencode serve --service");
    expect(row).toHaveTextContent("15 GiB once it is closed");
    expect(row.querySelector(".storage-tier-figure")).toHaveTextContent("0 B");
  });

  describe("where the space is", () => {
    const report: SpaceReportStatus = {
      available: true,
      root: "/home/me",
      scannedBytes: 60 * GIB,
      filesystemUsedBytes: 88 * GIB,
      outsideBytes: 28 * GIB,
      unreadableEntries: 2,
      entries: [
        {
          path: "/home/me/.cache",
          bytes: 11 * GIB,
          isDirectory: true,
          children: [
            { path: "/home/me/.cache/uv", bytes: 6 * GIB, isDirectory: true, coveredBy: "uv" },
          ],
        },
        { path: "/home/me/Android", bytes: 15 * GIB, isDirectory: true },
      ],
    };

    it("lists the biggest folders under ~, nested, with what cleanup already covers", async () => {
      setup({ space: report });
      render(<StorageSection />);
      expect(await screen.findByText("Where the space is")).toBeInTheDocument();
      expect(await screen.findByText("~/.cache")).toBeInTheDocument();
      expect(screen.getByText("~/Android")).toBeInTheDocument();
      expect(screen.getByText("15 GiB")).toBeInTheDocument();
      // Nested entries sit inside a details group, with the chip on the covered one.
      const uv = screen.getByText("~/.cache/uv");
      expect(uv.closest("details")).not.toBeNull();
      expect(within(uv).getByText("cleanable: uv")).toBeInTheDocument();
      expect(screen.getByText("~/Android").closest("details")).toBeNull();
    });

    it("says so when the scan stopped early and the figures are lower bounds", async () => {
      setup({ space: { ...report, truncated: true } });
      render(<StorageSection />);
      expect(await screen.findByText(/scan stopped early/)).toBeInTheDocument();
      // What was never scanned lands in "outside", so it is labelled as such.
      expect(screen.getByText(/Outside your home folder, or not scanned/)).toBeInTheDocument();
    });

    it("accounts for the space outside the home folder, noting unreadable folders", async () => {
      setup({ space: report });
      render(<StorageSection />);
      const outside = (await screen.findByText(/Outside your home folder/)).closest(
        ".space-row",
      ) as HTMLElement;
      expect(outside).toHaveTextContent("or not readable (2 folders)");
      expect(outside).toHaveTextContent("28 GiB");
    });

    it("shows how long it has been measuring, and keeps the old figures while it updates", async () => {
      setup();
      vi.spyOn(api, "getSpaceReport").mockResolvedValue({
        state: "measuring",
        measuredAt: null,
        startedAt: startedAgo(30_000),
      });
      const { unmount } = render(<StorageSection />);
      expect(await screen.findByText(/^Measuring… 3\ds$/)).toBeInTheDocument();
      unmount();
      vi.spyOn(api, "getSpaceReport").mockResolvedValue({
        ...report,
        state: "measuring",
        measuredAt: new Date().toISOString(),
        startedAt: startedAgo(5_000),
      });
      render(<StorageSection />);
      expect(await screen.findByText("~/Android")).toBeInTheDocument();
      expect(screen.getByText(/figures below are from the last measurement/)).toBeInTheDocument();
    });

    it("reports a failed or unavailable report instead of measuring forever", async () => {
      setup();
      vi.spyOn(api, "getSpaceReport").mockResolvedValue({
        state: "error",
        measuredAt: null,
        error: "walk failed",
      });
      const { unmount } = render(<StorageSection />);
      expect(await screen.findByText("walk failed")).toBeInTheDocument();
      unmount();
      vi.spyOn(api, "getSpaceReport").mockResolvedValue(
        ready({ ...noSpace, available: false, error: "no home" }),
      );
      render(<StorageSection />);
      expect(await screen.findByText("no home")).toBeInTheDocument();
    });
  });
});
