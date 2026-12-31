// @vitest-environment jsdom
// The worker slots button and panel, through the real store and the whole board:
// the counts must not follow the board's filters, which only a board mount shows.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { UnifiedBoard } from "../UnifiedBoard.js";
import { WORKER_SLOT_WAIT_PREFIX } from "../../../src/shared/constants.js";
import { STORAGE_KEYS } from "../lib/persistedState.js";
import {
  makeAppSettings,
  makeHost,
  makeProject,
  makeTask,
  makeTaskMaster,
  makeTaskMasterEnv,
} from "../test/fixtures.js";
import { expectNameHasVisibleText } from "../test/a11y.js";
import { useDashboardStore } from "../store/index.js";
import { resetStore } from "../test/resetStore.js";
import filterBarCss from "../styles/task-filter-bar.css?raw";

const refreshHosts = vi.fn(async () => {});
const openRightSidebarTask = vi.fn();
const reason = `${WORKER_SLOT_WAIT_PREFIX}mac-mini`;

function mount({
  enabled = true,
  phone = false,
  paused = false,
  onOpenHostSettings,
}: {
  enabled?: boolean;
  phone?: boolean;
  paused?: boolean;
  onOpenHostSettings?: () => void;
} = {}) {
  resetStore({
    projects: [makeProject({ id: 1, name: "one" }), makeProject({ id: 2, name: "two" })],
    hosts: [
      makeHost({ id: "local", name: "box", isLocal: true, health: "online", role: "main" }),
      makeHost({
        id: "h-mac",
        name: "mac-mini",
        health: "offline",
        role: "burst",
        drained: true,
        maxConcurrentTasks: 1,
      }),
    ],
    tasks: [
      makeTask({
        id: 1,
        projectId: 1,
        title: "Alpha",
        status: "in_progress",
        workerHostId: "h-mac",
      }),
      makeTask({
        id: 2,
        projectId: 2,
        title: "Beta",
        status: "in_progress",
        workerHostId: "local",
      }),
      makeTask({
        id: 3,
        projectId: 2,
        title: "Gamma",
        status: "ready",
        queuedAt: "2026-01-01T00:00:00.000Z",
        failureReason: reason,
      }),
    ],
    tasksLoaded: true,
    taskMasterEnabled: enabled,
    taskMasterEnv: makeTaskMasterEnv({ maxConcurrent: 5 }),
    settings: makeAppSettings({ taskMaster: makeTaskMaster({ autoClaimPaused: paused }) }),
    refreshTasks: vi.fn(async () => {}),
    refreshHosts,
    openRightSidebarTask,
  });
  render(
    <UnifiedBoard
      onOpenSession={() => {}}
      onSessionEnded={() => {}}
      phone={phone}
      onOpenHostSettings={onOpenHostSettings}
    />,
  );
}

const button = () => screen.getByRole("button", { name: /^\d+\/\d+ .*slots/ });
const panel = () => screen.getByRole("group", { name: "Worker slots" });
const open = async () => {
  await act(async () => fireEvent.click(button()));
};

beforeEach(() => {
  localStorage.clear();
  refreshHosts.mockClear();
  openRightSidebarTask.mockClear();
});
afterEach(() => vi.useRealTimers());

describe("worker slots button", () => {
  it("is hidden while Task Master is off", () => {
    mount({ enabled: false });
    expect(screen.queryByRole("button", { name: /slots/ })).toBeNull();
  });

  // jsdom applies no width queries, so take out what the narrow rules hide.
  it("is named by its visible words at both widths", () => {
    mount({ paused: true });
    expectNameHasVisibleText(button());
    const narrow = [...filterBarCss.matchAll(/([^{}]*\.task-slots-word[^{}]*)\{\s*display: none/g)];
    const hidden = narrow.flatMap(([, selectors]) => [
      ...button().querySelectorAll(selectors.trim()),
    ]);
    expect(hidden.length).toBeGreaterThan(0);
    for (const el of hidden) el.remove();
    expect(button().textContent).toContain("2/5");
    expectNameHasVisibleText(button());
  });

  it("counts every project's tasks, whatever the board is filtered to", async () => {
    localStorage.setItem(STORAGE_KEYS.taskProjectFilter, JSON.stringify([1]));
    mount({ paused: true });
    // The filter is on: project two's card is not on the board.
    expect(screen.queryByText("Beta")).toBeNull();
    expect(button().getAttribute("aria-label")).toBe(
      "2/5 slots paused, a task is waiting for a host slot",
    );
    await open();
    expect(within(panel()).getByText("Beta")).toBeTruthy();
    expect(within(panel()).getByText("Auto-claim paused")).toBeTruthy();
  });

  it("shows each host's slots, limit and state, and why a task waits", async () => {
    mount();
    await open();
    const [local, mac] = within(within(panel()).getByRole("list", { name: "Hosts" }))
      .getAllByRole("listitem")
      .filter((li) => li.classList.contains("task-slots-host"));
    expect(local.textContent).toContain("This machine");
    expect(local.textContent).toContain("1 used, no own limit");
    expect(mac.textContent).toContain("1/1 slots");
    for (const word of ["unreachable", "parked", "burst", "unknown"])
      expect(mac.textContent).toContain(word);
    expect(
      within(mac).getByRole("meter", { name: "Slots on mac-mini" }).getAttribute("aria-valuetext"),
    ).toBe("1 of 1 used");
    const waiting = within(panel()).getByRole("region", { name: "Waiting" });
    expect(waiting.textContent).toContain("Gamma");
    expect(waiting.textContent).toContain(reason);
  });

  it("shows CPU and, for a host with a load average, the load per core (#4563)", async () => {
    mount();
    const sampledAt = new Date().toISOString();
    const capacity = {
      platform: "linux",
      logicalCores: 8,
      loadAverage1m: 10.4,
      busyCores1m: 4.72,
      loadSource: "loadavg" as const,
      memory: { totalBytes: 2, freeBytes: 1 },
      sessions: { tracked: 0, alive: 0 },
      sampledAt,
    };
    act(() => {
      useDashboardStore.setState((s) => ({
        hosts: s.hosts.map((h) => (h.isLocal ? { ...h, capacity } : h)),
      }));
    });
    await open();
    const view = within(panel());
    expect(view.getByRole("meter", { name: "CPU on This machine" })).toHaveAttribute(
      "aria-valuetext",
      "59%",
    );
    const load = view.getByText("1.3 per core").closest("[title]")!;
    expect(load.getAttribute("title")).toContain("waiting for the CPU or the disk");
    expect(view.queryByRole("meter", { name: "Load on This machine" })).toBeNull();
  });

  it("shows the cores for tasks, running parts and an idle orchestrator once (#4349)", async () => {
    const onOpenHostSettings = vi.fn();
    mount({ onOpenHostSettings });
    act(() => {
      useDashboardStore.setState((s) => ({
        tasks: s.tasks.map((t) => {
          if (t.title === "Beta") return { ...t, sessionId: 7 };
          if (t.title !== "Alpha") return t;
          const running = (key: string) => ({
            sessionId: key.charCodeAt(0),
            key,
            title: `Part ${key}`,
            hostId: "local",
          });
          const part = (key: string, state: "working" | "review") => ({
            key,
            state,
            title: `Part ${key}`,
            issueNumber: null,
            sessionId: null,
            prNumber: null,
            prUrl: null,
            model: null,
          });
          return {
            ...t,
            workerHostId: "local",
            sessionId: 8,
            featureMode: true,
            featureWorkerIdle: true,
            featureParts: [part("a", "working"), part("b", "working"), part("c", "review")],
            workingParts: [running("b"), running("c"), running("d")],
          };
        }),
        hosts: s.hosts.map((h) =>
          h.isLocal
            ? {
                ...h,
                capacity: {
                  platform: "linux",
                  logicalCores: 32,
                  loadAverage1m: 1,
                  memory: { totalBytes: 2, freeBytes: 1 },
                  sessions: { tracked: 2, alive: 2 },
                  sampledAt: new Date().toISOString(),
                  resources: {
                    coresForAll: 25,
                    guaranteedCores: 19,
                    borrowCores: 28,
                    otherBusyCores: 1,
                    sessions: {
                      "7": { busyCores: 9.8, share: 16, workers: 16, working: true },
                      "8": { busyCores: 0, share: 9, workers: 9, working: false },
                    },
                  },
                },
              }
            : h,
        ),
      }));
    });
    await open();
    const view = within(panel());
    expect(view.getByText("Tasks use 9.8 of 25 cores (19 guaranteed, 6 borrowed)")).toBeTruthy();
    expect(view.getByText("9.8 of 16 cores · 16 test workers")).toBeTruthy();
    expect(view.getByText("Running now")).toBeTruthy();
    const parts = view.getByRole("list", { name: "Working parts of Alpha" });
    expect([...parts.children].map((li) => li.textContent)).toEqual([
      "Part b · being built",
      "Part c · in review",
      "Part d",
    ]);
    expect(view.getByText("Orchestrator waiting, no slot")).toBeTruthy();
    expect(view.queryByText("waiting", { exact: true })).toBeNull();
    const about = view.getByRole("button", { name: "About cores for tasks on This machine" });
    expect(about).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(about);
    expect(about).toHaveAttribute("aria-expanded", "true");
    expect(panel().textContent).toContain("Borrowed cores are idle ones");
    fireEvent.click(view.getByRole("button", { name: "Settings → Hosts" }));
    expect(onOpenHostSettings).toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Worker slots" })).toBeNull();
  });

  it("sets the host filter from a host and closes", async () => {
    mount();
    await open();
    fireEvent.click(within(panel()).getByRole("button", { name: /^mac-mini/ }));
    expect(screen.queryByRole("group", { name: "Worker slots" })).toBeNull();
    expect(screen.getByRole("button", { name: "Remove host filter mac-mini" })).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.taskHostFilter) ?? "")).toEqual(["h-mac"]);
  });

  it("opens a task the way its card does", async () => {
    mount();
    await open();
    fireEvent.click(within(panel()).getByRole("button", { name: "Alpha" }));
    expect(openRightSidebarTask).toHaveBeenCalledWith(1);
  });

  it("closes on Escape and returns focus to the button", async () => {
    mount();
    await open();
    fireEvent.keyDown(panel(), { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Worker slots" })).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it("refreshes the hosts on open and every 15 s, and stops on close", async () => {
    vi.useFakeTimers();
    mount();
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(refreshHosts).not.toHaveBeenCalled();
    await open();
    expect(refreshHosts).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(refreshHosts).toHaveBeenCalledTimes(3);
    await open(); // the same button closes it
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(refreshHosts).toHaveBeenCalledTimes(3);
  });

  it("opens the same content in a bottom sheet on the phone", async () => {
    mount({ phone: true });
    await open();
    const sheet = screen.getByRole("dialog", { name: "Worker slots" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Beta" }));
    expect(openRightSidebarTask).toHaveBeenCalledWith(2);
    expect(screen.queryByRole("dialog", { name: "Worker slots" })).toBeNull();
  });
});
