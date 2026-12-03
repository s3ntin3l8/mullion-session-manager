// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DevicesSidebarView } from "./DevicesSidebarView.js";
import { SidebarPhoneContext } from "./sidebarToolbarSlot.js";
import type { RightSidebarActions } from "./views.js";
import type { Device } from "../api/index.js";
import { FakeWebSocket } from "../test/fakeDeviceSocket.js";
import { jsonResponse } from "../test/jsonResponse.js";
import { mockFetch } from "../test/mockFetch.js";
import { resetStore } from "../test/resetStore.js";
import { useDashboardStore } from "../store/index.js";
import { DEVICE_DRAG_TYPE, showDeviceScreen } from "../devicePanels.js";
import { usePairedDevice } from "./devicesViewActions.js";
import { STORAGE_KEYS } from "../lib/persistedState.js";

// #3748 — the Devices view's screen mode: a device's screen inside the right
// sidebar, streamed by DevicePane's own code (its compact variant). The
// decoder is stubbed as in DevicePane.test.tsx: jsdom has no WebCodecs.
const decoderSizeChanged = vi.hoisted(() => vi.fn());
vi.mock("@yume-chan/scrcpy-decoder-webcodecs", () => {
  class WebCodecsVideoDecoder {
    static isSupported = true;
    writable = {
      getWriter: () => ({ write: () => Promise.resolve(), close: () => Promise.resolve() }),
    };
    sizeChanged(callback: (size: { width: number; height: number }) => void) {
      decoderSizeChanged(callback);
    }
    dispose() {}
  }
  class BitmapVideoFrameRenderer {}
  class WebGLVideoFrameRenderer {
    static isSupported = false;
  }
  return { WebCodecsVideoDecoder, BitmapVideoFrameRenderer, WebGLVideoFrameRenderer };
});

const device = (over: Partial<Device>): Device =>
  ({
    id: 1,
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

describe("DevicesSidebarView — a device's screen (#3748)", () => {
  const onOpenDevice = vi.fn();
  const onPopOutDevice = vi.fn();
  const actions = {
    onOpenDevice,
    onPopOutDevice,
    onOpenSettings: vi.fn(),
  } as unknown as RightSidebarActions;
  let db: Device[];

  beforeEach(() => {
    onOpenDevice.mockClear();
    onPopOutDevice.mockClear();
    decoderSizeChanged.mockClear();
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    db = [device({ id: 1, name: "Pixel" }), device({ id: 2, name: "Tablet" })];
    const { fetchMock } = mockFetch({ "GET /api/devices": () => jsonResponse(200, db) });
    vi.stubGlobal("fetch", fetchMock);
    resetStore({ devices: db, devicesLoaded: true, devicesView: { mode: "screen", deviceId: 1 } });
  });
  afterEach(() => vi.unstubAllGlobals());

  const renderView = (props: { paneDeviceIds?: ReadonlySet<number>; phone?: boolean } = {}) =>
    render(
      <SidebarPhoneContext.Provider value={props.phone ?? false}>
        <DevicesSidebarView actions={actions} paneDeviceIds={props.paneDeviceIds} />
      </SidebarPhoneContext.Provider>,
    );

  it("streams the device's screen, with its name and the compact toolbar", () => {
    renderView();
    expect(FakeWebSocket.instances.map((s) => s.url)).toEqual([
      expect.stringMatching(/\/ws\/device\/1$/),
    ]);
    expect(screen.getByText("Pixel")).toBeInTheDocument();
    const toolbar = screen.getByRole("toolbar", { name: "Android device controls" });
    expect(toolbar).toHaveClass("compact");
    for (const name of ["Rotate device", "Home", "Back", "Type on the device"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
    expect(screen.getByRole("button", { name: "Download screenshot" })).toBeInTheDocument();
    // The pane's other controls stay in the pane.
    expect(screen.queryByRole("button", { name: "Recent apps" })).toBeNull();
    expect(screen.queryByTestId("device-row-1")).toBeNull();
  });

  it("goes back to the list with ←, closing the stream", async () => {
    renderView();
    const socket = FakeWebSocket.instances[0];
    await userEvent.click(screen.getByRole("button", { name: "Back to devices" }));
    expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
    expect(await screen.findByTestId("device-row-1")).toBeInTheDocument();
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
    expect(localStorage.getItem(STORAGE_KEYS.devicesView)).toBe('{"mode":"list"}');
  });

  it("closes the stream when the view unmounts (another rail view)", () => {
    const { unmount } = renderView();
    const socket = FakeWebSocket.instances[0];
    unmount();
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
  });

  it("pops out through actions.onPopOutDevice", async () => {
    renderView();
    await userEvent.click(screen.getByRole("button", { name: "Pop out to a pane" }));
    expect(onPopOutDevice).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }));
  });

  it("records the decoded orientation and, turned landscape, offers the pane", async () => {
    renderView();
    const report = (width: number, height: number) =>
      act(() => decoderSizeChanged.mock.calls.at(-1)?.[0]({ width, height }));
    report(1080, 2400);
    expect(useDashboardStore.getState().deviceOrientations[1]).toBe("portrait");
    expect(screen.queryByText(/Landscape is small/)).toBeNull();

    report(2400, 1080);
    expect(useDashboardStore.getState().deviceOrientations[1]).toBe("landscape");
    expect(localStorage.getItem(STORAGE_KEYS.deviceOrientations)).toBe('{"1":"landscape"}');
    const hint = screen.getByText(/Landscape is small at this width/);
    await userEvent.click(within(hint).getByRole("button", { name: "Pop out to a pane" }));
    expect(onPopOutDevice).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }));
  });

  it("puts keyboard focus on the screen, so typing reaches the device", () => {
    renderView();
    const socket = FakeWebSocket.instances[0];
    act(() => socket.open());
    fireEvent.click(screen.getByRole("button", { name: "Type on the device" }));
    const canvas = document.querySelector("canvas")!;
    expect(document.activeElement).toBe(canvas);
    fireEvent.keyDown(canvas, { key: "a" });
    expect(socket.sent.map((m) => JSON.parse(m))).toContainEqual({ type: "text", text: "a" });
  });

  it("falls back to the list for a persisted device that was deleted", () => {
    resetStore({ devices: db, devicesLoaded: true, devicesView: { mode: "screen", deviceId: 9 } });
    renderView();
    expect(screen.getByTestId("device-row-1")).toBeInTheDocument();
    expect(FakeWebSocket.instances).toEqual([]);
  });

  it("keeps the screen while the list is still loading", () => {
    resetStore({ devices: [], devicesLoaded: false, devicesView: { mode: "screen", deviceId: 9 } });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    renderView();
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("shows the list, not a stream, until the first layout restore says whether a pane has it", () => {
    render(<DevicesSidebarView actions={actions} paneDeviceIds={null} />);
    expect(FakeWebSocket.instances).toEqual([]);
    expect(screen.getByTestId("device-row-1")).toBeInTheDocument();
  });

  it("has no device frame in the narrow column, whatever the pane's setting", () => {
    localStorage.setItem(STORAGE_KEYS.deviceFrame, "on");
    renderView();
    expect(document.querySelector(".device-frame")).not.toHaveClass("visible");
  });

  it("shows the list, not a second stream, for a device that has a grid pane", () => {
    renderView({ paneDeviceIds: new Set([1]) });
    expect(FakeWebSocket.instances).toEqual([]);
    expect(screen.getByTestId("device-in-pane-1")).toHaveTextContent("in pane");
    expect(screen.queryByTestId("device-in-pane-2")).toBeNull();
    expect(screen.getByRole("button", { name: /Open device Pixel \(in a pane\)/ })).toBeTruthy();
  });

  it("has no pop-out on the phone, and its rows are not draggable", () => {
    renderView({ phone: true });
    expect(screen.queryByRole("button", { name: "Pop out to a pane" })).toBeNull();
    act(() => useDashboardStore.getState().setDevicesView({ mode: "list" }));
    expect(screen.getByTestId("device-row-1")).not.toHaveAttribute("draggable");
  });

  it("leaves the screen for the list on the phone's back gesture", () => {
    renderView({ phone: true });
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
  });

  it("stores only a screen: a pairing is stored as the list", () => {
    useDashboardStore.getState().setDevicesView({ mode: "pair" });
    expect(localStorage.getItem(STORAGE_KEYS.devicesView)).toBe('{"mode":"list"}');
    useDashboardStore.getState().setDevicesView({ mode: "screen", deviceId: 2 });
    expect(localStorage.getItem(STORAGE_KEYS.devicesView)).toBe('{"mode":"screen","deviceId":2}');
  });

  it("closing the sidebar keeps the device on screen, unlike a pairing", () => {
    const store = useDashboardStore.getState();
    store.openRightSidebarView("devices");
    store.closeRightSidebar();
    expect(useDashboardStore.getState().devicesView).toEqual({ mode: "screen", deviceId: 1 });
  });

  it("← puts focus back on the ＋ that adds a device", async () => {
    renderView();
    await userEvent.click(screen.getByRole("button", { name: "Back to devices" }));
    expect(await screen.findByRole("button", { name: "Add a device" })).toHaveFocus();
  });

  it("a successful pairing opens the new phone's screen here (#3744 → #3748)", () => {
    resetStore({ devices: db, devicesLoaded: true, devicesView: { mode: "pair" } });
    // What usePanelOpener's onOpenDevice does for a device never seen before
    // on a desktop tier (usePanelOpener.test.ts pins that rule).
    const routed = {
      ...actions,
      onOpenDevice: (d: Device) => showDeviceScreen(d),
    } as unknown as RightSidebarActions;
    const { result } = renderHook(() => usePairedDevice(routed));
    act(() => result.current.onDone(device({ id: 2, name: "Tablet" })));
    expect(useDashboardStore.getState().devicesView).toEqual({ mode: "screen", deviceId: 2 });
  });

  it("drags a list row as a device, for the grid to open", () => {
    resetStore({ devices: db, devicesLoaded: true, devicesView: { mode: "list" } });
    renderView();
    const row = screen.getByTestId("device-row-2");
    expect(row).toHaveAttribute("draggable", "true");
    const setData = vi.fn();
    fireEvent.dragStart(row, { dataTransfer: { setData, effectAllowed: "" } });
    expect(setData).toHaveBeenCalledWith(DEVICE_DRAG_TYPE, "2");
  });
});
