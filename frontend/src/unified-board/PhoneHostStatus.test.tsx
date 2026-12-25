// @vitest-environment jsdom
// The host status button of the phone's Tasks row (#4386), and its refresh.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { UnifiedBoard } from "../UnifiedBoard.js";
import type { Host } from "../api/index.js";
import { makeAppSettings, makeHost, makeTaskMaster, makeTaskMasterEnv } from "../test/fixtures.js";
import { resetStore } from "../test/resetStore.js";
import { expectNameHasVisibleText } from "../test/a11y.js";

const refreshHosts = vi.fn(async () => {});

const local = makeHost({ id: "local", name: "box", isLocal: true, health: "online" });
const laptop = makeHost({ id: "h", name: "macbook", health: "offline" });

function mount({
  hosts = [local],
  enabled = true,
  covered = false,
}: { hosts?: Host[]; enabled?: boolean; covered?: boolean } = {}) {
  resetStore({
    hosts,
    tasksLoaded: true,
    taskMasterEnabled: enabled,
    taskMasterEnv: makeTaskMasterEnv({ maxConcurrent: 10 }),
    settings: makeAppSettings({ taskMaster: makeTaskMaster() }),
    refreshTasks: vi.fn(async () => {}),
    refreshHosts,
  });
  const props = { onOpenSession: () => {}, onSessionEnded: () => {}, phone: true };
  const view = render(<UnifiedBoard {...props} covered={covered} />);
  return {
    ...view,
    cover: (next: boolean) => view.rerender(<UnifiedBoard {...props} covered={next} />),
  };
}

const row = (container: HTMLElement) =>
  container.querySelector<HTMLElement>(".tasks-panel-toolbar--phone")!;
const advance = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
const visibility = (value: "visible" | "hidden") =>
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(value);

beforeEach(() => {
  localStorage.clear();
  refreshHosts.mockReset();
  refreshHosts.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("phone host status button", () => {
  it("shows only the dots and the slots while all is well", () => {
    const { container } = mount();
    const button = screen.getByRole("button", { name: "0/10 slots" });
    expect(button.textContent).toBe("0/10 slots");
    expectNameHasVisibleText(button);
    expect(button.querySelectorAll(".task-host-dot--green")).toHaveLength(1);
    expect(button.querySelector(".task-slots-bar")).toBeTruthy();
    expect(row(container).querySelector(".tasks-phone-toolbar-row")!.firstElementChild).toBe(
      button,
    );
  });

  it("replaces the word and the bar with what is wrong, and names the host", () => {
    mount({ hosts: [local, laptop] });
    const button = screen.getByRole("button", { name: "0/10 macbook offline, slots" });
    expect(button.textContent).toBe("0/10 macbook offline");
    expectNameHasVisibleText(button);
    expect(button.querySelector(".task-slots-bar")).toBeNull();
    expect(button.querySelector(".task-host-dot--grey")).toBeTruthy();
  });

  it("counts the dots it has no room for", () => {
    const hosts = Array.from({ length: 7 }, (_, i) => makeHost({ id: `h${i}`, health: "online" }));
    mount({ hosts });
    const button = screen.getByRole("button", { name: /slots/ });
    expect(button.querySelectorAll(".task-host-dot")).toHaveLength(5);
    expect(button.querySelector(".task-host-dots")!.getAttribute("data-more")).toBe("+2");
    expectNameHasVisibleText(button);
  });

  it("is only the dots and 'Hosts', not a button, while Task Master is off", () => {
    mount({ hosts: [local, laptop], enabled: false });
    const status = screen.getByRole("img", { name: "Hosts, macbook offline" });
    expect(status.textContent).toBe("Hosts");
    expect(status.querySelectorAll(".task-host-dot")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /slots|Hosts/ })).toBeNull();
  });

  it("refreshes on appearing and every 60 s, and leaves the sheet its own 15 s", async () => {
    vi.useFakeTimers();
    mount();
    expect(refreshHosts).toHaveBeenCalledTimes(1);
    await advance(120_000);
    expect(refreshHosts).toHaveBeenCalledTimes(3);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /slots/ })));
    expect(screen.getByRole("dialog", { name: "Worker slots" })).toBeTruthy();
    expect(refreshHosts).toHaveBeenCalledTimes(4);
    // 4 ticks of the sheet's, none of the button's.
    await advance(60_000);
    expect(refreshHosts).toHaveBeenCalledTimes(8);
  });

  it("stops refreshing when the board goes away, as on a switch to Workspace", async () => {
    vi.useFakeTimers();
    const view = mount();
    refreshHosts.mockClear();
    view.unmount();
    await advance(180_000);
    expect(refreshHosts).not.toHaveBeenCalled();
  });

  it("does not refresh in a hidden page", async () => {
    vi.useFakeTimers();
    visibility("hidden");
    mount();
    await advance(180_000);
    expect(refreshHosts).not.toHaveBeenCalled();
    visibility("visible");
    await advance(60_000);
    expect(refreshHosts).toHaveBeenCalledTimes(1);
  });

  it("ages the last reading when a refresh fails", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T09:00:00Z"));
    refreshHosts.mockRejectedValue(new Error("offline"));
    mount({
      hosts: [
        {
          ...local,
          capacity: {
            platform: "linux",
            logicalCores: 8,
            loadAverage1m: 1,
            memory: { totalBytes: 2, freeBytes: 1 },
            sessions: { tracked: 0, alive: 0 },
            sampledAt: "2026-10-01T09:00:00Z",
          },
        },
      ],
    });
    expect(screen.getByRole("button", { name: "0/10 slots" })).toBeTruthy();
    await advance(180_000);
    expect(
      screen.getByRole("button", { name: "0/10 slots, This machine stale reading" }),
    ).toBeTruthy();
  });

  it("is inert, and polls nothing, while a view covers the board", async () => {
    vi.useFakeTimers();
    const view = mount();
    expect(row(view.container).hasAttribute("inert")).toBe(false);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /slots/ })));
    refreshHosts.mockClear();
    view.cover(true);
    expect(row(view.container).hasAttribute("inert")).toBe(true);
    expect(screen.queryByRole("dialog", { name: "Worker slots" })).toBeNull();
    await advance(180_000);
    expect(refreshHosts).not.toHaveBeenCalled();
    view.cover(false);
    expect(refreshHosts).toHaveBeenCalledTimes(1);
  });
});
