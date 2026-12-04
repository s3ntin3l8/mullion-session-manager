// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DevicesSidebarView } from "./DevicesSidebarView.js";
import type { RightSidebarActions } from "./views.js";
import type { Device, DeviceHostEntry } from "../api/index.js";
import { jsonResponse } from "../test/jsonResponse.js";
import { mockFetch } from "../test/mockFetch.js";
import { resetStore } from "../test/resetStore.js";
import { useDashboardStore } from "../store/index.js";
import { OWN_PHONE_HINT } from "./PairDeviceFlow.js";
import { showDeviceScreen, useLeaveStaleDeviceScreen } from "../devicePanels.js";

const device = (over: Partial<Device>): Device =>
  ({
    id: 1,
    name: "Pixel",
    avdName: null,
    serial: "emulator-5554",
    status: "active",
    live: { status: "streaming", error: null },
    ...over,
  }) as Device;

describe("DevicesSidebarView (#3012)", () => {
  let db: Device[];
  let failStart = false;
  // QR pairing (#3745): off by default (the flow falls back to the code tab);
  // a test turns it on to pair through the QR tab.
  let qrOn = false;
  let hostsDb: DeviceHostEntry[] = [];
  const onOpenDevice = vi.fn();
  const onOpenSettings = vi.fn();
  const actions = { onOpenDevice, onOpenSettings } as unknown as RightSidebarActions;
  const paired = device({ id: 7, name: "Pixel 7a", serial: "192.168.1.23:37251" });

  beforeEach(() => {
    onOpenDevice.mockClear();
    onOpenSettings.mockClear();
    failStart = false;
    qrOn = false;
    hostsDb = [];
    db = [
      device({ id: 1, name: "Pixel" }),
      device({ id: 2, name: "Tablet", status: "killed", live: null }),
    ];
    const { fetchMock } = mockFetch({
      "GET /api/devices": () => jsonResponse(200, db),
      "GET /api/devices/hosts": () => jsonResponse(200, hostsDb),
      // No phone discovery here: the flow falls back from the QR tab to the
      // pairing code (#3745), which these tests drive.
      "POST /api/devices/qr-pairing": () =>
        qrOn
          ? jsonResponse(201, {
              sessionId: "qr-1",
              qrPayload: "WIFI:T:ADB;S:mullion-abcdefghij;P:ABCDEFGHIJ;;",
              qrMatrix: ["101", "010", "101"],
              expiresAt: new Date(Date.now() + 120_000).toISOString(),
            })
          : jsonResponse(400, { message: "QR pairing needs phone discovery on this host" }),
      // The phone scanned the code: the session paired and connected it.
      "GET /api/devices/qr-pairing/:id": () => {
        if (!db.some((d) => d.id === paired.id)) db = [...db, paired];
        return jsonResponse(200, {
          sessionId: "qr-1",
          state: "connected",
          deviceName: "Pixel 7a",
          device: paired,
          expiresAt: new Date().toISOString(),
        });
      },
      "DELETE /api/devices/qr-pairing/:id": () => jsonResponse(204),
      "GET /api/devices/discovered": () =>
        jsonResponse(200, [
          {
            id: "192.168.1.23",
            name: "Pixel 7a",
            host: "192.168.1.23",
            pairingAddress: "192.168.1.23:41234",
            connectAddress: "192.168.1.23:37251",
            discoveredAt: "2026-01-01T00:00:00.000Z",
          },
        ]),
      "POST /api/devices/pair-and-connect": () => {
        db = [...db, paired];
        return jsonResponse(201, paired);
      },
      "POST /api/devices/:id/stop": ({ params }) => {
        db = db.map((d) =>
          d.id === Number(params.id) ? { ...d, status: "killed", live: null } : d,
        );
        return jsonResponse(204);
      },
      "POST /api/devices/:id/start": ({ params }) => {
        if (failStart) return jsonResponse(500, { message: "adb refused the connection" });
        db = db.map((d) => (d.id === Number(params.id) ? { ...d, status: "active" } : d));
        return jsonResponse(
          200,
          db.find((d) => d.id === Number(params.id)),
        );
      },
    });
    vi.stubGlobal("fetch", fetchMock);
    resetStore({ devices: db });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const renderView = () => render(<DevicesSidebarView actions={actions} />);

  it("lists devices without the left sidebar's section header", async () => {
    renderView();
    expect(await screen.findByTestId("device-row-1")).toBeInTheDocument();
    expect(screen.getByTestId("device-row-2")).toBeInTheDocument();
    expect(document.querySelector(".sidebar-section-header")).toBeNull();
  });

  it("opens a device's screen through actions.onOpenDevice", async () => {
    renderView();
    await userEvent.click(await screen.findByTestId("device-row-1"));
    expect(onOpenDevice).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }));
  });

  it("stops a running device and starts a stopped one without opening it", async () => {
    renderView();
    await userEvent.click(await screen.findByTestId("device-stop-1"));
    await waitFor(() => expect(db[0].status).toBe("killed"));
    await userEvent.click(await screen.findByTestId("device-start-2"));
    await waitFor(() => expect(db[1].status).toBe("active"));
    expect(onOpenDevice).not.toHaveBeenCalled();
  });

  it("shows a failed start inline on its row", async () => {
    failStart = true;
    renderView();
    await userEvent.click(await screen.findByTestId("device-start-2"));
    const row = await screen.findByTestId("device-row-2");
    expect(row).toHaveTextContent("adb refused the connection");
    // The note is visible text, not a live region. The toast announces it,
    // and this view does not mount ToastHost (#3357).
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows an empty state, not a blank view, with no devices", async () => {
    db = [];
    resetStore({ devices: [] });
    renderView();
    expect(
      await screen.findByText(
        "No devices yet. Pair your phone or create an emulator to see its screen here.",
      ),
    ).toBeInTheDocument();
  });

  describe("adding a device (#3744)", () => {
    const flow = () => screen.queryByRole("region", { name: "Pair a phone" });
    const openAddMenu = async () => {
      await userEvent.click(await screen.findByRole("button", { name: "Add a device" }));
      return screen.findByRole("menu");
    };
    const pairThroughFlow = async () => {
      await screen.findByRole("radio", { name: /Pixel 7a/ });
      fireEvent.change(screen.getByPlaceholderText("123456"), { target: { value: "123456" } });
      await userEvent.click(screen.getByRole("button", { name: "Pair & Connect" }));
    };

    it("the ＋ menu's Pair a phone switches to the flow, and ← returns to the list", async () => {
      renderView();
      const menu = await openAddMenu();
      await userEvent.click(within(menu).getByRole("menuitem", { name: "Pair a phone" }));
      expect(flow()).toBeInTheDocument();
      expect(useDashboardStore.getState().devicesView).toEqual({ mode: "pair" });
      expect(screen.queryByTestId("device-row-1")).toBeNull();
      // No ＋ while pairing: the flow is the add.
      expect(screen.queryByRole("button", { name: "Add a device" })).toBeNull();

      await userEvent.click(screen.getByRole("button", { name: "Back" }));
      expect(flow()).toBeNull();
      expect(await screen.findByTestId("device-row-1")).toBeInTheDocument();
      // Focus goes back to the ＋ that opened the flow, not to <body>.
      expect(screen.getByRole("button", { name: "Add a device" })).toHaveFocus();
    });

    it("closing the sidebar drops the pairing; a rail switch keeps it", () => {
      const store = useDashboardStore.getState();
      store.openRightSidebarView("devices");
      store.setDevicesView({ mode: "pair" });
      store.openRightSidebarView("files");
      expect(useDashboardStore.getState().devicesView).toEqual({ mode: "pair" });
      useDashboardStore.getState().closeRightSidebar();
      expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
    });

    it("Cancel in the flow returns to the list", async () => {
      useDashboardStore.getState().setDevicesView({ mode: "pair" });
      renderView();
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
    });

    it("the empty state's Pair a phone switches to the flow", async () => {
      db = [];
      resetStore({ devices: [] });
      renderView();
      await userEvent.click(await screen.findByRole("button", { name: "Pair a phone" }));
      expect(flow()).toBeInTheDocument();
    });

    it("the empty state's Create an emulator switches to the emulator form", async () => {
      db = [];
      resetStore({ devices: [] });
      renderView();
      await userEvent.click(await screen.findByRole("button", { name: "Create an emulator" }));
      expect(useDashboardStore.getState().devicesView).toEqual({ mode: "emulator" });
      expect(onOpenSettings).not.toHaveBeenCalled();
    });

    it("the ＋ menu's iOS entry opens Settings → Devices", async () => {
      renderView();
      await userEvent.click(
        within(await openAddMenu()).getByRole("menuitem", { name: "Add an iOS simulator" }),
      );
      expect(onOpenSettings).toHaveBeenCalledWith("devices");
    });

    it("the ＋ menu's entries say why when no host can pair or run an emulator", async () => {
      const NOT_SET_UP = "Android devices are not configured (set DEVICE_ADB_PATH).";
      hostsDb = [
        {
          hostId: "local",
          name: "macbook",
          status: "ok",
          deviceKinds: [],
          platforms: [],
          unavailable: { android: NOT_SET_UP, androidShort: "Android not set up" },
        },
      ];
      renderView();
      const menu = await openAddMenu();
      const pair = await within(menu).findByRole("menuitem", { name: "Pair a phone" });
      await waitFor(() => expect(pair).toHaveAttribute("aria-disabled", "true"));
      expect(pair).toHaveAttribute("title", NOT_SET_UP);
      const emulator = within(menu).getByRole("menuitem", { name: "Create an emulator" });
      expect(emulator).toHaveAttribute("title", NOT_SET_UP);
    });

    it("the empty state says a shared reason once, for both buttons", async () => {
      const WINDOWS = "Android devices are not supported on Windows hosts yet.";
      hostsDb = [
        {
          hostId: "local",
          name: "desktop",
          status: "ok",
          deviceKinds: [],
          platforms: [],
          unavailable: { android: WINDOWS },
        },
      ];
      db = [];
      resetStore({ devices: [] });
      renderView();
      const pair = await screen.findByRole("button", { name: "Pair a phone" });
      await waitFor(() => expect(pair).toHaveAttribute("aria-disabled", "true"));
      expect(pair).toHaveAccessibleDescription(WINDOWS);
      expect(
        screen.getByRole("button", { name: "Create an emulator" }),
      ).toHaveAccessibleDescription(WINDOWS);
      expect(screen.getAllByText(WINDOWS)).toHaveLength(1);
      await userEvent.click(pair);
      expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
    });

    describe("creating an emulator (#3749)", () => {
      const form = () => screen.queryByRole("region", { name: "Create an emulator" });
      const created = device({ id: 9, name: "Pixel_6a_API_34", avdName: "Pixel_6a_API_34" });
      let serverKinds: string[] | undefined;
      beforeEach(() => {
        serverKinds = undefined;
        const { fetchMock } = mockFetch({
          "GET /api/devices": () => jsonResponse(200, db),
          "GET /api/devices/hosts": () => jsonResponse(200, []),
          "GET /api/devices/discovered": () => jsonResponse(200, []),
          "GET /api/server-info": () =>
            jsonResponse(200, { features: { deviceKinds: serverKinds } }),
          "GET /api/avds": () => jsonResponse(200, { avds: ["Pixel_6a_API_34"] }),
          "POST /api/devices": () => {
            db = [...db, created];
            return jsonResponse(201, created);
          },
        });
        vi.stubGlobal("fetch", fetchMock);
      });

      it("the ＋ menu's Create an emulator switches to the form, and ← returns to the list", async () => {
        renderView();
        await userEvent.click(
          within(await openAddMenu()).getByRole("menuitem", { name: "Create an emulator" }),
        );
        expect(useDashboardStore.getState().devicesView).toEqual({ mode: "emulator" });
        expect(form()).toBeInTheDocument();
        // The ＋ that opened it is gone: focus comes to the form, not <body>.
        await waitFor(() => expect(form()).toHaveFocus());
        expect(screen.getByText("Create an emulator")).toBeInTheDocument();
        expect(screen.queryByTestId("device-row-1")).toBeNull();
        expect(onOpenSettings).not.toHaveBeenCalled();

        await userEvent.click(screen.getByRole("button", { name: "Back" }));
        expect(form()).toBeNull();
        expect(await screen.findByTestId("device-row-1")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Add a device" })).toHaveFocus();
      });

      // The real routing (onOpenDevice → the view's screen mode, #3748) beside
      // the real stale-screen rule, with the follow-up list read still in
      // flight: the new device must not look deleted and drop the view back to
      // the list. The same holds for a pairing, which opens its device the same way.
      it.each([
        ["an emulator", "emulator"],
        ["a pairing", "pair"],
      ] as const)("%s lands on its screen before the list is re-read", async (_label, mode) => {
        resetStore({ devices: db, devicesLoaded: true });
        const { fetchMock } = mockFetch({
          "GET /api/devices": () => new Promise<Response>(() => {}),
          "GET /api/devices/hosts": () => jsonResponse(200, []),
          "GET /api/devices/discovered": () =>
            jsonResponse(200, [
              {
                id: "192.168.1.23",
                name: "Pixel 7a",
                host: "192.168.1.23",
                pairingAddress: "192.168.1.23:41234",
                connectAddress: "192.168.1.23:37251",
                discoveredAt: "2026-01-01T00:00:00.000Z",
              },
            ]),
          "GET /api/avds": () => jsonResponse(200, { avds: ["Pixel_6a_API_34"] }),
          "POST /api/devices": () => jsonResponse(201, created),
          "POST /api/devices/pair-and-connect": () => jsonResponse(201, paired),
        });
        vi.stubGlobal("fetch", fetchMock);
        const routed = {
          ...actions,
          onOpenDevice: (d: Device) => showDeviceScreen(d),
        } as RightSidebarActions;
        function StaleRule() {
          useLeaveStaleDeviceScreen(new Set());
          return null;
        }
        useDashboardStore.getState().setDevicesView({ mode });
        render(
          <>
            <StaleRule />
            <DevicesSidebarView actions={routed} paneDeviceIds={new Set()} />
          </>,
        );
        if (mode === "emulator") {
          await screen.findByRole("combobox", { name: "Virtual device" });
          await userEvent.click(screen.getByRole("button", { name: "Create" }));
        } else {
          await pairThroughFlow();
        }
        const id = mode === "emulator" ? created.id : paired.id;
        await waitFor(() =>
          expect(useDashboardStore.getState().devicesView).toEqual({
            mode: "screen",
            deviceId: id,
          }),
        );
        // And it stays there: nothing later takes it for a deleted device.
        await new Promise((r) => setTimeout(r, 50));
        expect(useDashboardStore.getState().devicesView).toEqual({ mode: "screen", deviceId: id });
      });

      it("creating returns to the list, highlights the row and opens its screen", async () => {
        useDashboardStore.getState().setDevicesView({ mode: "emulator" });
        renderView();
        await screen.findByRole("combobox", { name: "Virtual device" });
        await userEvent.click(screen.getByRole("button", { name: "Create" }));
        await waitFor(() =>
          expect(onOpenDevice).toHaveBeenCalledWith(expect.objectContaining({ id: 9 })),
        );
        expect(onOpenDevice).toHaveBeenCalledTimes(1);
        expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
        expect(await screen.findByTestId("device-row-9")).toHaveClass("is-new");
      });

      it("closing the sidebar ends the form; a rail switch keeps it", () => {
        const store = useDashboardStore.getState();
        store.openRightSidebarView("devices");
        store.setDevicesView({ mode: "emulator" });
        store.openRightSidebarView("files");
        expect(useDashboardStore.getState().devicesView).toEqual({ mode: "emulator" });
        useDashboardStore.getState().closeRightSidebar();
        expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
      });

      it("Cancel returns to the list, and Settings is a link away", async () => {
        useDashboardStore.getState().setDevicesView({ mode: "emulator" });
        renderView();
        await userEvent.click(screen.getByRole("button", { name: "Settings" }));
        expect(onOpenSettings).toHaveBeenCalledWith("devices");
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
      });

      it("is disabled, and says why, when the server runs no emulators", async () => {
        serverKinds = ["physical"];
        renderView();
        const menu = await openAddMenu();
        const item = await within(menu).findByRole("menuitem", { name: "Create an emulator" });
        // aria-disabled, not `disabled` (KebabMenu, #1106), so its title still shows.
        await waitFor(() => expect(item).toHaveAttribute("aria-disabled", "true"));
        expect(item).toHaveAttribute("title", "Emulators are off on this host");
        await userEvent.click(item);
        expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
      });

      it("the empty state's button stays focusable and says why it is off", async () => {
        serverKinds = ["physical"];
        db = [];
        resetStore({ devices: [] });
        renderView();
        const button = await screen.findByRole("button", { name: "Create an emulator" });
        await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "true"));
        expect(button).not.toBeDisabled();
        expect(button).toHaveAccessibleDescription("Emulators are off on this host.");
        await userEvent.click(button);
        expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
      });
    });

    it("Manage devices… opens Settings → Devices", async () => {
      renderView();
      await userEvent.click(await screen.findByRole("button", { name: "More actions" }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Manage devices…" }));
      expect(onOpenSettings).toHaveBeenCalledWith("devices");
    });

    it("a successful pair returns to the list, highlights the row and opens the new device", async () => {
      useDashboardStore.getState().setDevicesView({ mode: "pair" });
      renderView();
      expect(screen.queryByText(OWN_PHONE_HINT)).toBeNull();
      await pairThroughFlow();
      await waitFor(() =>
        expect(onOpenDevice).toHaveBeenCalledWith(expect.objectContaining({ id: 7 })),
      );
      expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
      expect(await screen.findByTestId("device-row-7")).toHaveClass("is-new");
    });

    it("a QR pair opens the new device through actions.onOpenDevice, like a code pair", async () => {
      qrOn = true;
      useDashboardStore.getState().setDevicesView({ mode: "pair" });
      renderView();
      await waitFor(
        () => expect(onOpenDevice).toHaveBeenCalledWith(expect.objectContaining({ id: 7 })),
        { timeout: 4000 },
      );
      expect(onOpenDevice).toHaveBeenCalledTimes(1);
      expect(await screen.findByTestId("device-row-7")).toHaveClass("is-new");
    });

    it("a QR pair of the phone that shows the dashboard does not open its screen", async () => {
      qrOn = true;
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
        "Mozilla/5.0 (Linux; Android 15; Pixel 7a) AppleWebKit/537.36 Mobile",
      );
      useDashboardStore.setState((s) => ({ settings: { ...s.settings, layoutMode: "phone" } }));
      useDashboardStore.getState().setDevicesView({ mode: "pair" });
      renderView();
      // The own phone opens on the code tab; the user switches to QR anyway.
      await userEvent.click(screen.getByRole("tab", { name: "QR code" }));
      expect(await screen.findByTestId("device-row-7", {}, { timeout: 4000 })).toBeInTheDocument();
      await waitFor(() =>
        expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" }),
      );
      expect(onOpenDevice).not.toHaveBeenCalled();
    });

    it("does not open the screen of the phone that shows the dashboard", async () => {
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
        "Mozilla/5.0 (Linux; Android 15; Pixel 7a) AppleWebKit/537.36 Mobile",
      );
      useDashboardStore.setState((s) => ({ settings: { ...s.settings, layoutMode: "phone" } }));
      useDashboardStore.getState().setDevicesView({ mode: "pair" });
      renderView();
      expect(screen.getByText(OWN_PHONE_HINT)).toBeInTheDocument();
      await pairThroughFlow();
      await waitFor(() =>
        expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" }),
      );
      expect(await screen.findByTestId("device-row-7")).toBeInTheDocument();
      expect(onOpenDevice).not.toHaveBeenCalled();
    });
  });

  it("does not claim there are no devices before the first fetch lands", () => {
    db = [];
    resetStore({ devices: [], devicesLoaded: false });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    renderView();
    expect(screen.queryByText(/No devices yet/)).toBeNull();
  });

  it("says the list could not be loaded when the first fetch fails", async () => {
    resetStore({ devices: [], devicesLoaded: false });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse(500, { message: "boom" }))),
    );
    renderView();
    expect(await screen.findByText("Couldn't load devices.")).toBeInTheDocument();
    // Not the false empty state: nothing has been loaded, so nothing is known.
    expect(screen.queryByText(/No devices yet/)).toBeNull();
  });

  it("keeps the failed-load note off once a fetch has succeeded", async () => {
    db = [];
    resetStore({ devices: [], devicesLoaded: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse(500, { message: "boom" }))),
    );
    renderView();
    expect(await screen.findByText(/No devices yet/)).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load devices.")).toBeNull();
  });
});
