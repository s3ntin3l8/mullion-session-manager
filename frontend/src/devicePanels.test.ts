// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { DockviewApi } from "dockview-react";
import type { Device } from "./api/index.js";
import { resetStore } from "./test/resetStore.js";
import { useDashboardStore } from "./store/index.js";
import {
  deviceHasPane,
  dropDeviceOnGrid,
  leaveDeviceScreen,
  openDevicePaneIds,
  showDeviceScreen,
  useLeaveStaleDeviceScreen,
} from "./devicePanels.js";

const device = (over: Partial<Device> = {}): Device =>
  ({
    id: 4,
    hostId: "local",
    projectId: null,
    name: "Pixel",
    platform: "android",
    kind: "emulator",
    avdName: "pixel_7",
    serial: null,
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    live: null,
    ...over,
  }) as Device;

function mockApi(existing: string[] = []) {
  const setActive = vi.fn();
  const api = {
    getPanel: vi.fn((id: string) => (existing.includes(id) ? { api: { setActive } } : undefined)),
    addPanel: vi.fn(),
  };
  return { api: api as unknown as DockviewApi, addPanel: api.addPanel, setActive };
}

describe("devicePanels (#3748)", () => {
  const startDevice = vi.fn(() => Promise.resolve(device()));
  beforeEach(() => {
    startDevice.mockClear();
    resetStore({ devices: [device()], startDevice });
  });

  it("openDevicePaneIds reads `device-<id>` panels only", () => {
    expect([
      ...openDevicePaneIds([
        { id: "device-4" },
        { id: "device-12" },
        { id: "session-4" },
        { id: "device-x" },
      ]),
    ]).toEqual([4, 12]);
  });

  it("deviceHasPane asks dockview for the device's panel", () => {
    expect(deviceHasPane(mockApi(["device-4"]).api, 4)).toBe(true);
    expect(deviceHasPane(mockApi().api, 4)).toBe(false);
    expect(deviceHasPane(null, 4)).toBe(false);
  });

  it("showDeviceScreen opens the Devices view on the device, starting it when stopped", () => {
    showDeviceScreen(device({ status: "killed" }));
    const s = useDashboardStore.getState();
    expect(s.rightSidebarOpen).toBe(true);
    expect(s.rightSidebarView).toBe("devices");
    expect(s.devicesView).toEqual({ mode: "screen", deviceId: 4 });
    expect(startDevice).toHaveBeenCalledWith(4);
  });

  it("leaveDeviceScreen returns to the list only from that device's screen", () => {
    resetStore({ devicesView: { mode: "screen", deviceId: 9 } });
    leaveDeviceScreen(4);
    expect(useDashboardStore.getState().devicesView).toEqual({ mode: "screen", deviceId: 9 });
    leaveDeviceScreen(9);
    expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
  });

  it("dropDeviceOnGrid opens the pane where it was dropped and leaves the view's screen", () => {
    resetStore({
      devices: [device({ status: "killed" })],
      devicesView: { mode: "screen", deviceId: 4 },
      startDevice,
    });
    const { api, addPanel } = mockApi();
    dropDeviceOnGrid(api, "4", null);
    expect(addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "device-4",
        component: "device",
        params: { deviceId: 4, platform: "android" },
      }),
    );
    expect(startDevice).toHaveBeenCalledWith(4);
    expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
  });

  it("dropDeviceOnGrid focuses an open pane rather than adding a second", () => {
    const { api, addPanel, setActive } = mockApi(["device-4"]);
    dropDeviceOnGrid(api, "4", null);
    expect(addPanel).not.toHaveBeenCalled();
    expect(setActive).toHaveBeenCalled();
  });

  it.each(["x", "99"])("dropDeviceOnGrid ignores %s, which names no device", (raw) => {
    const { api, addPanel } = mockApi();
    dropDeviceOnGrid(api, raw, null);
    expect(addPanel).not.toHaveBeenCalled();
  });

  it("useLeaveStaleDeviceScreen drops the screen for good once its device has a pane", () => {
    resetStore({
      devices: [device()],
      devicesLoaded: true,
      devicesView: { mode: "screen", deviceId: 4 },
    });
    const { rerender } = renderHook(
      ({ ids }: { ids: ReadonlySet<number> | null }) => useLeaveStaleDeviceScreen(ids),
      { initialProps: { ids: null as ReadonlySet<number> | null } },
    );
    // Not known yet, or another device's pane: the screen stays.
    rerender({ ids: new Set([7]) });
    expect(useDashboardStore.getState().devicesView).toEqual({ mode: "screen", deviceId: 4 });
    rerender({ ids: new Set([4, 7]) });
    expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
    // The pane closing later does not bring the stream back.
    rerender({ ids: new Set() });
    expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
  });

  it("useLeaveStaleDeviceScreen drops the screen of a device gone from a loaded list", () => {
    resetStore({ devices: [], devicesLoaded: false, devicesView: { mode: "screen", deviceId: 4 } });
    renderHook(() => useLeaveStaleDeviceScreen(new Set()));
    // Not loaded yet: nothing is known, the screen stays.
    expect(useDashboardStore.getState().devicesView).toEqual({ mode: "screen", deviceId: 4 });
    act(() => useDashboardStore.setState({ devicesLoaded: true }));
    expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
  });

  it("deleteDevice prunes the device's orientation and its screen", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))),
    );
    resetStore({
      deviceOrientations: { 4: "portrait", 5: "landscape" },
      devicesView: { mode: "screen", deviceId: 4 },
    });
    await useDashboardStore.getState().deleteDevice(4);
    const s = useDashboardStore.getState();
    expect(s.deviceOrientations).toEqual({ 5: "landscape" });
    expect(s.devicesView).toEqual({ mode: "list" });
    expect(localStorage.getItem("crs.deviceOrientations")).toBe('{"5":"landscape"}');
    vi.unstubAllGlobals();
  });
});
