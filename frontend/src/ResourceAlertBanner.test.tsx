// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api, type SystemStats } from "./api/index.js";
import { ResourceAlertBanner } from "./ResourceAlertBanner.js";
import { useDashboardStore } from "./store/index.js";

const GIB = 1024 ** 3;

function stats(
  severity: "normal" | "warning" | "critical",
  memorySeverity: "normal" | "warning" | "critical" = "normal",
): SystemStats {
  return {
    sampledAt: new Date().toISOString(),
    cpu: { logicalCores: 4, loadAverage1m: 1 },
    memory: {
      totalBytes: 32 * GIB,
      freeBytes: 1 * GIB,
      availableBytes: memorySeverity === "critical" ? 1.2 * GIB : 2.5 * GIB,
      severity: memorySeverity,
    },
    filesystems: [
      {
        labels: ["Mullion data"],
        paths: ["/data"],
        available: true,
        totalBytes: 100,
        freeBytes: 10,
        freePercent: 10,
        severity,
      },
    ],
  };
}

describe("resource alert banner", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("navigates to Server info and persists warning dismissal", async () => {
    vi.spyOn(api, "getSystemStats").mockResolvedValue(stats("warning"));
    const open = vi.fn();
    render(
      <ResourceAlertBanner
        onOpenStorage={open}
        onOpenServerInfo={vi.fn()}
        onOpenGitHub={vi.fn()}
      />,
    );
    await userEvent.click(await screen.findByText(/Low disk space/));
    expect(open).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByTitle("Dismiss for 24 hours"));
    expect(screen.queryByText(/Low disk space/)).not.toBeInTheDocument();
    expect(localStorage.getItem("mullion:storage-warning-dismissed-at")).not.toBeNull();
  });

  it("critical escalation overrides an existing warning dismissal", async () => {
    localStorage.setItem("mullion:storage-warning-dismissed-at", String(Date.now()));
    vi.spyOn(api, "getSystemStats").mockResolvedValue(stats("critical"));
    render(
      <ResourceAlertBanner
        onOpenStorage={vi.fn()}
        onOpenServerInfo={vi.fn()}
        onOpenGitHub={vi.fn()}
      />,
    );
    expect(await screen.findByText(/Critical disk space/)).toBeInTheDocument();
    expect(screen.queryByTitle("Dismiss for 24 hours")).not.toBeInTheDocument();
  });

  it("shows low memory warning with available and total and dismisses under its own key", async () => {
    vi.spyOn(api, "getSystemStats").mockResolvedValue(stats("normal", "warning"));
    const openStorage = vi.fn();
    const openServerInfo = vi.fn();
    render(
      <ResourceAlertBanner
        onOpenStorage={openStorage}
        onOpenServerInfo={openServerInfo}
        onOpenGitHub={vi.fn()}
      />,
    );
    const bannerText = await screen.findByText(/Low memory: 2\.5 GiB available of 32 GiB/);
    await userEvent.click(bannerText);
    expect(openServerInfo).toHaveBeenCalledOnce();
    expect(openStorage).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTitle("Dismiss for 24 hours"));
    expect(screen.queryByText(/Low memory/)).not.toBeInTheDocument();
    expect(localStorage.getItem("mullion:memory-warning-dismissed-at")).not.toBeNull();
    expect(localStorage.getItem("mullion:storage-warning-dismissed-at")).toBeNull();
  });

  it("critical memory alert overrides an existing memory warning dismissal", async () => {
    localStorage.setItem("mullion:memory-warning-dismissed-at", String(Date.now()));
    vi.spyOn(api, "getSystemStats").mockResolvedValue(stats("normal", "critical"));
    render(
      <ResourceAlertBanner
        onOpenStorage={vi.fn()}
        onOpenServerInfo={vi.fn()}
        onOpenGitHub={vi.fn()}
      />,
    );
    expect(
      await screen.findByText(/Critical memory: 1\.2 GiB available of 32 GiB/),
    ).toBeInTheDocument();
    expect(screen.queryByTitle("Dismiss for 24 hours")).not.toBeInTheDocument();
  });

  it("shows disk and memory alerts together and dismisses them independently", async () => {
    vi.spyOn(api, "getSystemStats").mockResolvedValue(stats("warning", "warning"));
    render(
      <ResourceAlertBanner
        onOpenStorage={vi.fn()}
        onOpenServerInfo={vi.fn()}
        onOpenGitHub={vi.fn()}
      />,
    );
    expect(await screen.findByText(/Low disk space/)).toBeInTheDocument();
    expect(screen.getByText(/Low memory/)).toBeInTheDocument();

    const dismissButtons = screen.getAllByTitle("Dismiss for 24 hours");
    expect(dismissButtons).toHaveLength(2);
    await userEvent.click(dismissButtons[1]);

    expect(screen.getByText(/Low disk space/)).toBeInTheDocument();
    expect(screen.queryByText(/Low memory/)).not.toBeInTheDocument();
  });

  it("polls again after 60 seconds and clears after recovery", async () => {
    vi.useFakeTimers();
    const warning = stats("warning", "warning");
    warning.memory.topSessions = [{ id: 17, name: "Build", projectName: "Aurora", bytes: 3 * GIB }];
    vi.spyOn(api, "getSystemStats")
      .mockResolvedValueOnce(warning)
      .mockResolvedValueOnce(stats("normal"));
    render(
      <ResourceAlertBanner
        onOpenStorage={vi.fn()}
        onOpenServerInfo={vi.fn()}
        onOpenGitHub={vi.fn()}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText(/Low disk space/)).toBeInTheDocument();
    expect(screen.getByText("Top sessions by memory")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.queryByText(/Low disk space/)).not.toBeInTheDocument();
    expect(screen.queryByText("Top sessions by memory")).not.toBeInTheDocument();
  });

  it("opens a listed session and only stops it after confirmation", async () => {
    const warning = stats("normal", "warning");
    warning.memory.topSessions = [
      { id: 17, name: "Build", projectName: "Aurora", bytes: 3 * GIB },
      { id: 18, name: "Runner", projectName: "Beacon", bytes: GIB },
    ];
    const getStats = vi.spyOn(api, "getSystemStats").mockResolvedValue(warning);
    const store = useDashboardStore.getState();
    const open = vi.spyOn(store, "requestOpenSession").mockImplementation(() => {});
    const stop = vi
      .spyOn(store, "deleteSession")
      .mockRejectedValueOnce(new Error("Session is busy"))
      .mockResolvedValueOnce(undefined);
    const user = userEvent.setup();
    render(
      <ResourceAlertBanner
        onOpenStorage={vi.fn()}
        onOpenServerInfo={vi.fn()}
        onOpenGitHub={vi.fn()}
      />,
    );
    await user.click(await screen.findByText("Top sessions by memory"));
    expect(getStats).toHaveBeenCalledWith(false, { sessionMemory: true });

    const [build, runner] = screen.getAllByRole("listitem").map((row) => within(row));
    expect(build.getByText("3.0 GiB")).toBeVisible();
    expect(runner.getByText("1.0 GiB")).toBeVisible();
    await user.click(build.getByRole("button", { name: "Build Aurora" }));
    expect(open).toHaveBeenCalledExactlyOnceWith(17);
    await user.click(build.getByRole("button", { name: "Stop" }));
    expect(stop).not.toHaveBeenCalled();
    expect(runner.getByRole("button", { name: "Stop" })).toBeVisible();
    await user.click(build.getByRole("button", { name: "Confirm" }));
    expect(await build.findByRole("alert")).toHaveTextContent("Session is busy");

    await user.click(build.getByRole("button", { name: "Stop" }));
    await user.click(build.getByRole("button", { name: "Confirm" }));
    expect(stop.mock.calls).toEqual([[17], [17]]);
    expect(screen.queryByRole("button", { name: "Build Aurora" })).not.toBeInTheDocument();
    expect(runner.getByRole("button", { name: "Runner Beacon" })).toBeVisible();
  });

  it("keeps a stopped session out of a poll response that was already in flight", async () => {
    vi.useFakeTimers();
    const warning = stats("normal", "warning");
    warning.memory.topSessions = [
      { id: 17, name: "Build", projectName: "Aurora", bytes: 3 * GIB },
      { id: 18, name: "Runner", projectName: "Beacon", bytes: GIB },
    ];
    let resolvePoll!: (value: SystemStats) => void;
    const pendingPoll = new Promise<SystemStats>((resolve) => {
      resolvePoll = resolve;
    });
    const getStats = vi
      .spyOn(api, "getSystemStats")
      .mockResolvedValueOnce(warning)
      .mockReturnValueOnce(pendingPoll);
    vi.spyOn(useDashboardStore.getState(), "deleteSession").mockResolvedValue(undefined);
    render(
      <ResourceAlertBanner
        onOpenStorage={vi.fn()}
        onOpenServerInfo={vi.fn()}
        onOpenGitHub={vi.fn()}
      />,
    );
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(getStats).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByText("Top sessions by memory"));
    fireEvent.click(screen.getByTitle("Stop Build"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    });
    expect(screen.queryByRole("button", { name: "Build Aurora" })).not.toBeInTheDocument();

    await act(async () => resolvePoll(warning));
    expect(screen.queryByRole("button", { name: "Build Aurora" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Runner Beacon" })).toBeVisible();
  });

  describe("GitHub unreachable", () => {
    const NOW = new Date(2026, 9, 1, 9, 0).getTime();
    const outage = (ageMs: number | null, memory: "normal" | "warning" = "normal") => ({
      ...stats("normal", memory),
      github: { unreachableSince: ageMs === null ? null : NOW - ageMs },
    });
    const message =
      "GitHub unreachable since 08:58. Pull requests, reviews and issue sync are delayed and will be retried.";

    async function renderAt(...polls: SystemStats[]) {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const getStats = vi.spyOn(api, "getSystemStats");
      for (const poll of polls) getStats.mockResolvedValueOnce(poll);
      const onOpenGitHub = vi.fn();
      render(
        <ResourceAlertBanner
          onOpenStorage={vi.fn()}
          onOpenServerInfo={vi.fn()}
          onOpenGitHub={onOpenGitHub}
        />,
      );
      await act(async () => vi.advanceTimersByTimeAsync(0));
      return onOpenGitHub;
    }
    const nextPoll = () => act(async () => vi.advanceTimersByTimeAsync(60_000));

    it("stays hidden under 2 minutes and shows after", async () => {
      // Same start time, judged 1 minute and then 2 minutes into the outage.
      const since = NOW - 60_000;
      const poll = { ...stats("normal"), github: { unreachableSince: since } };
      await renderAt(poll, poll);
      expect(screen.queryByText(/GitHub unreachable/)).not.toBeInTheDocument();
      await nextPoll();
      expect(screen.getByText(/GitHub unreachable since 08:59/)).toBeInTheDocument();
    });

    it("opens GitHub settings, cannot be dismissed, and clears on recovery", async () => {
      const onOpenGitHub = await renderAt(outage(120_000), outage(null));
      fireEvent.click(screen.getByRole("button", { name: new RegExp(message) }));
      expect(onOpenGitHub).toHaveBeenCalledOnce();
      expect(screen.queryByTitle("Dismiss for 24 hours")).not.toBeInTheDocument();
      await nextPoll();
      expect(screen.queryByText(/GitHub unreachable/)).not.toBeInTheDocument();
    });

    it("shows together with the memory warning", async () => {
      await renderAt(outage(120_000, "warning"));
      expect(screen.getByText(message)).toBeInTheDocument();
      expect(screen.getByText(/Low memory/)).toBeInTheDocument();
    });
  });

  describe("GitHub request limit", () => {
    const NOW = new Date(2026, 9, 1, 9, 0).getTime();
    const limit = "GitHub request limit reached. Mullion resumes at 09:15.";

    async function renderWith(github: NonNullable<SystemStats["github"]>) {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      vi.spyOn(api, "getSystemStats").mockResolvedValue({ ...stats("normal"), github });
      render(
        <ResourceAlertBanner
          onOpenStorage={vi.fn()}
          onOpenServerInfo={vi.fn()}
          onOpenGitHub={vi.fn()}
        />,
      );
      await act(async () => vi.advanceTimersByTimeAsync(0));
    }
    const limited = { limitedUntil: NOW + 15 * 60_000, backgroundPausedUntil: null };

    it("says when Mullion resumes", async () => {
      await renderWith({ unreachableSince: null, rateLimit: limited });
      expect(screen.getByText(limit)).toBeInTheDocument();
    });

    it("shows nothing when only background requests are paused", async () => {
      await renderWith({
        unreachableSince: null,
        rateLimit: { limitedUntil: null, backgroundPausedUntil: NOW + 60_000 },
      });
      expect(screen.queryByText(/GitHub/)).not.toBeInTheDocument();
    });

    it("shows only the unreachable text when both apply", async () => {
      await renderWith({ unreachableSince: NOW - 120_000, rateLimit: limited });
      expect(screen.getByText(/GitHub unreachable since 08:58/)).toBeInTheDocument();
      expect(screen.queryByText(limit)).not.toBeInTheDocument();
    });
  });
});
