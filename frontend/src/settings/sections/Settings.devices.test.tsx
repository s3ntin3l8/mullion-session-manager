// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { SERVER_INFO_FIXTURE } from "../../test/serverInfoFixture.js";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Settings } from "../../Settings.js";
import { useDashboardStore } from "../../store/index.js";
import { api } from "../../api/index.js";
import type { Device } from "../../api/index.js";
import * as dd from "../../test/dropdown.js";
import { createDevicesBackend } from "../../test/devicesBackend.js";

// The emulator row most tests list (issue #1326's "My Pixel").
const emulatorRow = (over: Partial<Device> = {}): Device => ({
  id: 1,
  hostId: "local",
  projectId: null,
  name: "My Pixel",
  platform: "android",
  kind: "emulator",
  avdName: "pixel_7",
  serial: null,
  status: "active",
  createdAt: "2026-01-01T00:00:00.000Z",
  live: null,
  ...over,
});

describe("Settings -> Devices (issue #1326)", () => {
  const backend = createDevicesBackend();
  backend.install();

  it("says so when Android devices are turned off on this server", async () => {
    vi.spyOn(api, "getServerInfo").mockResolvedValue({
      ...SERVER_INFO_FIXTURE,
      features: { ...SERVER_INFO_FIXTURE.features, devices: false },
    });
    render(<Settings onClose={vi.fn()} initialSection="devices" />);
    expect(
      await screen.findByText(/Android devices are turned off on this server/),
    ).toBeInTheDocument();
  });

  it("hides the emulator controls when the server only runs physical devices (#1854)", async () => {
    vi.spyOn(api, "getServerInfo").mockResolvedValue({
      ...SERVER_INFO_FIXTURE,
      features: { ...SERVER_INFO_FIXTURE.features, deviceKinds: ["physical"] },
    });
    render(<Settings onClose={vi.fn()} initialSection="devices" onPairPhone={vi.fn()} />);
    expect(
      await screen.findByText(/Emulators are not supported on this server/),
    ).toBeInTheDocument();
    expect(screen.queryByText("Create an emulator")).not.toBeInTheDocument();
    expect(screen.getByText("Pair a phone")).toBeInTheDocument();
  });

  it("keeps the emulator controls when the server lists the emulator kind (#1854)", async () => {
    vi.spyOn(api, "getServerInfo").mockResolvedValue({
      ...SERVER_INFO_FIXTURE,
      features: { ...SERVER_INFO_FIXTURE.features, deviceKinds: ["physical", "emulator"] },
    });
    render(<Settings onClose={vi.fn()} initialSection="devices" />);
    expect(await screen.findByText("Create an emulator")).toBeInTheDocument();
  });

  it("shows the empty state when no device exists", async () => {
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    expect(await screen.findByText(/No Android devices yet/)).toBeInTheDocument();
  });

  it("shows a load error instead of the empty state when the list fetch fails", async () => {
    backend.devicesShouldFail = true;
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    expect(await screen.findByText("Couldn't load devices.")).toBeInTheDocument();
    expect(screen.queryByText(/No Android devices yet/)).not.toBeInTheDocument();
  });

  it("lists a streaming device with its name, avd name, and status", async () => {
    backend.devicesDb = [
      {
        id: 1,
        hostId: "local",
        projectId: null,
        name: "My Pixel",
        platform: "android",
        kind: "emulator",
        avdName: "pixel_7",
        serial: null,
        status: "active",
        createdAt: "2026-01-01T00:00:00.000Z",
        live: {
          id: "1",
          kind: "emulator",
          avdName: "pixel_7",
          label: "My Pixel",
          status: "streaming",
          serial: "emulator-5554",
          error: null,
        },
      },
    ];
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    const row = await screen.findByTestId("device-row-1");
    expect(within(row).getByText("My Pixel")).toBeInTheDocument();
    expect(within(row).getByText("pixel_7")).toBeInTheDocument();
    expect(within(row).getByText("streaming")).toBeInTheDocument();
  });

  it("create surfaces the server's DEVICE_ENABLED=false message verbatim", async () => {
    backend.deviceEnabled = false;
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await dd.findDropdownByLabel("pixel_7"); // wait for the AVD picker to load
    await user.click(screen.getByRole("button", { name: "Create" }));

    expect(
      await screen.findByText("Device panel is disabled — set DEVICE_ENABLED=true."),
    ).toBeInTheDocument();
    expect(backend.fetchMock).toHaveBeenCalledWith(
      "/api/devices",
      expect.objectContaining({ method: "POST" }),
    );
  });

  // The regression this plan exists to prevent (BridgesSection's own local-
  // state pattern would NOT do this): creating a device from Settings must
  // update the shared `devices` store slice, not a copy local to this
  // component — that's what lets SidebarDevices.tsx's section appear
  // without depending on Settings ever having been open.
  it("creating a device updates the shared store, not just local component state", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await dd.findDropdownByLabel("pixel_7"); // wait for the AVD picker to load
    await user.click(screen.getByRole("button", { name: "Create" }));

    await screen.findByTestId("device-row-1");
    expect(useDashboardStore.getState().devices).toEqual([
      expect.objectContaining({ id: 1, avdName: "pixel_7", status: "active" }),
    ]);
  });

  it("deleting a device removes its row from the list AND from the shared store", async () => {
    backend.devicesDb = [
      {
        id: 1,
        hostId: "local",
        projectId: null,
        name: "My Pixel",
        platform: "android",
        kind: "emulator",
        avdName: "pixel_7",
        serial: null,
        status: "active",
        createdAt: "2026-01-01T00:00:00.000Z",
        live: {
          id: "1",
          kind: "emulator",
          avdName: "pixel_7",
          label: "My Pixel",
          status: "streaming",
          serial: "emulator-5554",
          error: null,
        },
      },
    ];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    const row = await screen.findByTestId("device-row-1");
    const deleteButton = within(row).getByRole("button", { name: "Delete" });
    await user.click(deleteButton);
    await user.click(deleteButton);

    // The bug this whole change exists for: a deleted device used to stay
    // in the list as an unstoppable "stopped" row with no control left.
    await waitFor(() => {
      expect(screen.queryByTestId("device-row-1")).not.toBeInTheDocument();
    });
    expect(useDashboardStore.getState().devices).toEqual([]);
  });

  it("a stopped row is still listed, dimmed, with Start + Delete (no Stop)", async () => {
    backend.devicesDb = [emulatorRow({ status: "killed" })];
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    const row = await screen.findByTestId("device-row-1");
    expect(within(row).getByText("stopped")).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Start" })).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    // Delete is no longer gated on `status === "active"` — that gate is what
    // stranded stopped rows with no way to clear them.
    expect(within(row).getByRole("button", { name: "Delete" })).toBeInTheDocument();
    expect(row.classList.contains("unavailable")).toBe(true);
  });

  it("Stop on an active row posts /stop and leaves it listed as stopped", async () => {
    backend.devicesDb = [emulatorRow()];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    const row = await screen.findByTestId("device-row-1");
    await user.click(within(row).getByRole("button", { name: "Stop" }));

    await waitFor(() => {
      expect(within(screen.getByTestId("device-row-1")).getByText("stopped")).toBeInTheDocument();
    });
    expect(backend.fetchMock).toHaveBeenCalledWith(
      "/api/devices/1/stop",
      expect.objectContaining({ method: "POST" }),
    );
    expect(useDashboardStore.getState().devices).toEqual([
      expect.objectContaining({ id: 1, status: "killed" }),
    ]);
  });

  it("Start on a stopped row posts /start and flips it back to active", async () => {
    backend.devicesDb = [emulatorRow({ status: "killed" })];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    const row = await screen.findByTestId("device-row-1");
    await user.click(within(row).getByRole("button", { name: "Start" }));

    await waitFor(() => {
      expect(useDashboardStore.getState().devices).toEqual([
        expect.objectContaining({ id: 1, status: "active" }),
      ]);
    });
    expect(backend.fetchMock).toHaveBeenCalledWith(
      "/api/devices/1/start",
      expect.objectContaining({ method: "POST" }),
    );
  });

  // A phone's address rotates while it's DOWN — that's the normal time to
  // edit it — so Edit address must not be gated on `status === "active"`,
  // and the edit must persist without implicitly starting the device.
  it("Edit address is offered on a stopped physical row and persists without starting it", async () => {
    backend.devicesDb = [
      {
        id: 1,
        hostId: "local",
        projectId: null,
        name: "My Pixel",
        platform: "android",
        kind: "physical",
        avdName: null,
        serial: "192.168.1.23:37251",
        status: "killed",
        createdAt: "2026-01-01T00:00:00.000Z",
        live: null,
      },
    ];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    const row = await screen.findByTestId("device-row-1");
    await user.click(within(row).getByRole("button", { name: "Edit address" }));
    const input = screen.getByPlaceholderText("192.168.1.23:37251");
    await user.clear(input);
    await user.type(input, "192.168.1.23:41999");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(useDashboardStore.getState().devices).toEqual([
        expect.objectContaining({
          id: 1,
          serial: "192.168.1.23:41999",
          status: "killed",
        }),
      ]);
    });
    // Persist only — no /start fired as a side effect of the edit.
    expect(backend.fetchMock).not.toHaveBeenCalledWith(
      "/api/devices/1/start",
      expect.objectContaining({ method: "POST" }),
    );
  });

  // Issue #1379 — physical phones are paired from their own flow (now the
  // sidebar's, #3744), not an inline Physical mode of the emulator form.
  it("the emulator form no longer offers a Physical mode", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await dd.findDropdownByLabel("pixel_7");
    expect(screen.queryByRole("button", { name: "Physical" })).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText("192.168.1.23:41234")).not.toBeInTheDocument();
  });

  // #3744 — pairing happens in the right sidebar's Devices view: Settings only
  // hands over, through the callback App.tsx passes down.
  it("Pair a phone hands over to the sidebar through onPairPhone", async () => {
    const onPairPhone = vi.fn();
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" onPairPhone={onPairPhone} />);

    await user.click(await screen.findByRole("button", { name: "Pair a phone" }));
    expect(onPairPhone).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "Pair a phone" })).not.toBeInTheDocument();
  });

  it("AVD picker lists the host's installed AVDs", async () => {
    backend.avdsDb = ["pixel_7", "pixel_6_tablet"];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    const picker = await dd.findDropdownByLabel("pixel_7");
    expect(dd.dropdownOptions(picker).map((o) => o.label)).toContain("pixel_6_tablet");
  });

  it("shows an empty-AVDs message and no picker when the host has no AVDs", async () => {
    backend.avdsDb = [];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    expect(await screen.findByText(/No virtual devices on this machine yet/)).toBeInTheDocument();
    expect(dd.queryDropdownByLabel("pixel_7")).not.toBeInTheDocument();
  });

  // Hermes review (round 1) — a load failure used to leave `avds` empty
  // while `avdsLoaded` was still set true, so the empty-state text ("No
  // virtual devices on this machine yet") rendered ALONGSIDE the actual
  // error, telling the user to "create one below" when the real problem is a
  // misconfigured DEVICE_AVDMANAGER_PATH.
  it("shows only the error, not the empty-AVDs message, when GET /api/avds fails", async () => {
    backend.avdsShouldFail = true;
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    expect(
      await screen.findByText("DEVICE_AVDMANAGER_PATH is not configured."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No virtual devices on this machine yet/)).not.toBeInTheDocument();
  });

  it("+ New AVD reveals the system image and device profile pickers", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));

    expect(await dd.findDropdownByLabel("API 35 — Google APIs (x86_64)")).toBeInTheDocument();
    expect(dd.getDropdownByLabel("pixel_6")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Pixel_8_API_35")).toBeInTheDocument();
  });

  it("creating a new AVD posts to /api/avds, then selects it in the picker and closes the sub-form", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));
    await dd.findDropdownByLabel("pixel_6"); // wait for device profiles to load
    await user.type(screen.getByPlaceholderText("Pixel_8_API_35"), "pixel_9_new");
    await user.click(screen.getByRole("button", { name: "Create AVD" }));

    // Sub-form closes and the picker now shows the freshly created AVD as
    // selected — proving the frontend re-fetched GET /api/avds rather than
    // just optimistically appending a local guess.
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Create AVD" })).not.toBeInTheDocument();
    });
    expect(dd.getDropdownByLabel("pixel_9_new")).toBeInTheDocument();
    expect(backend.avdCreateCalls).toEqual([
      {
        name: "pixel_9_new",
        systemImage: "system-images;android-35;google_apis;x86_64",
        deviceProfile: "pixel_6",
      },
    ]);
  });

  it("creating a new AVD sends optional hardware sizes and omits blank ones", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));
    await dd.findDropdownByLabel("pixel_6");
    await user.type(screen.getByPlaceholderText("Pixel_8_API_35"), "pixel_9_hw");
    await user.type(screen.getByLabelText("SD card size"), "2048M");
    await user.type(screen.getByLabelText("RAM"), "2G");
    await user.click(screen.getByRole("button", { name: "Create AVD" }));

    await waitFor(() => {
      expect(backend.avdCreateCalls).toEqual([
        {
          name: "pixel_9_hw",
          systemImage: "system-images;android-35;google_apis;x86_64",
          deviceProfile: "pixel_6",
          sdcardSize: "2048M",
          ramSize: "2G",
        },
      ]);
    });
  });

  it("refuses a bare SD card number before posting", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));
    await dd.findDropdownByLabel("pixel_6");
    await user.type(screen.getByPlaceholderText("Pixel_8_API_35"), "pixel_9_bad");
    await user.type(screen.getByLabelText("SD card size"), "512");
    await user.click(screen.getByRole("button", { name: "Create AVD" }));

    expect(await screen.findByText(/sdcardSize must be a size/)).toBeInTheDocument();
    expect(backend.avdCreateCalls).toEqual([]);
  });

  it("refuses a RAM size outside 128–16384 before posting", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));
    await dd.findDropdownByLabel("pixel_6");
    await user.type(screen.getByPlaceholderText("Pixel_8_API_35"), "pixel_9_small");
    await user.type(screen.getByLabelText("RAM"), "64");
    await user.click(screen.getByRole("button", { name: "Create AVD" }));

    expect(await screen.findByText(/ramSize must be megabytes/)).toBeInTheDocument();
    expect(backend.avdCreateCalls).toEqual([]);
  });

  it("selects the new AVD and shows a warning when create succeeded but config.ini was not patched", async () => {
    backend.avdCreateWarning =
      "AVD pixel_9_hw was created, but its config directory is outside the AVD home";
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));
    await dd.findDropdownByLabel("pixel_6");
    await user.type(screen.getByPlaceholderText("Pixel_8_API_35"), "pixel_9_hw");
    await user.type(screen.getByLabelText("RAM"), "2048");
    await user.click(screen.getByRole("button", { name: "Create AVD" }));

    expect(await screen.findByText(/outside the AVD home/)).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Create AVD" })).not.toBeInTheDocument();
    });
    expect(dd.getDropdownByLabel("pixel_9_hw")).toBeInTheDocument();
  });

  // Hermes review — a failure of the post-create picker refresh used to be
  // reported as "Could not create this AVD" even though creation itself
  // succeeded, leaving the sub-form open with a stale picker (a retry would
  // then hit a duplicate-name 400 from the server). Creation succeeding
  // must close the sub-form and select the new AVD regardless of whether
  // the refresh that follows succeeds.
  it("still closes the sub-form and selects the new AVD when creation succeeds but the picker refresh fails", async () => {
    backend.avdsRefreshShouldFailAfterCreate = true;
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));
    await dd.findDropdownByLabel("pixel_6");
    await user.type(screen.getByPlaceholderText("Pixel_8_API_35"), "pixel_9_new");
    await user.click(screen.getByRole("button", { name: "Create AVD" }));

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Create AVD" })).not.toBeInTheDocument();
    });
    expect(backend.avdCreateCalls).toEqual([
      {
        name: "pixel_9_new",
        systemImage: "system-images;android-35;google_apis;x86_64",
        deviceProfile: "pixel_6",
      },
    ]);
    // The refresh failure surfaces as avdsError, not createAvdError — the
    // AVD was created; only the picker's own list is stale.
    expect(
      await screen.findByText("DEVICE_AVDMANAGER_PATH is not configured."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Could not create this AVD")).not.toBeInTheDocument();
  });

  // Issue #1347 — the regression this feature exists to prevent: editing a
  // physical device's address must update the SAME shared-store row (same
  // id/name), not delete-and-recreate it.
  it("editing a physical device's address updates the shared store's serial in place, keeping id/name unchanged", async () => {
    backend.devicesDb = [
      {
        id: 1,
        hostId: "local",
        projectId: null,
        name: "My Pixel",
        platform: "android",
        kind: "physical",
        avdName: null,
        serial: "192.168.1.23:37251",
        status: "active",
        createdAt: "2026-01-01T00:00:00.000Z",
        live: null,
      },
    ];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    const row = await screen.findByTestId("device-row-1");
    await user.click(within(row).getByRole("button", { name: "Edit address" }));
    // Pre-filled with the existing address — clear before typing the new one.
    const input = screen.getByPlaceholderText("192.168.1.23:37251");
    await user.clear(input);
    await user.type(input, "192.168.1.23:41999");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(useDashboardStore.getState().devices).toEqual([
        expect.objectContaining({
          id: 1,
          name: "My Pixel",
          kind: "physical",
          serial: "192.168.1.23:41999",
          status: "active",
        }),
      ]);
    });
    expect(backend.fetchMock).toHaveBeenCalledWith(
      "/api/devices/1",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ address: "192.168.1.23:41999" }),
      }),
    );
  });

  // Issue #1380 — mDNS rediscovery of a known phone on a rotated port.
  const physicalRow = (over: Partial<Device> = {}): Device => ({
    id: 1,
    hostId: "local",
    projectId: null,
    name: "My Pixel",
    platform: "android",
    kind: "physical",
    avdName: null,
    serial: "192.168.1.23:37251",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    live: null,
    ...over,
  });

  it("offers an inline reconnect when a known phone is rediscovered on a new port, and PATCHes the row", async () => {
    backend.devicesDb = [physicalRow()];
    backend.discoveredDb = [
      {
        id: "192.168.1.23",
        name: "Pixel 7",
        host: "192.168.1.23",
        connectAddress: "192.168.1.23:40111",
        discoveredAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    const prompt = await screen.findByTestId("reconnect-prompt-1");
    await user.click(within(prompt).getByRole("button", { name: "Reconnect to My Pixel?" }));

    await waitFor(() => {
      expect(useDashboardStore.getState().devices[0]?.serial).toBe("192.168.1.23:40111");
    });
    expect(backend.fetchMock).toHaveBeenCalledWith(
      "/api/devices/1",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ address: "192.168.1.23:40111" }),
      }),
    );
    // Row now matches the advertised address → prompt goes away.
    await waitFor(() => expect(screen.queryByTestId("reconnect-prompt-1")).not.toBeInTheDocument());
  });

  it("shows no reconnect prompt when the stored address is still advertised", async () => {
    backend.devicesDb = [physicalRow()];
    backend.discoveredDb = [
      {
        id: "192.168.1.23",
        name: "Pixel 7",
        host: "192.168.1.23",
        connectAddress: "192.168.1.23:37251",
        discoveredAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    render(<Settings onClose={vi.fn()} initialSection="devices" />);
    await screen.findByTestId("device-row-1");
    await waitFor(() =>
      expect(backend.fetchMock).toHaveBeenCalledWith("/api/devices/discovered", expect.anything()),
    );
    expect(screen.queryByTestId("reconnect-prompt-1")).not.toBeInTheDocument();
  });

  it("asks which phone to reconnect to when several candidates match", async () => {
    backend.devicesDb = [physicalRow()];
    backend.discoveredDb = [
      {
        id: "a",
        name: "Pixel 7",
        host: "192.168.1.23",
        connectAddress: "192.168.1.23:40111",
        discoveredAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "b",
        name: "Pixel 8",
        host: "192.168.1.23",
        connectAddress: "192.168.1.23:40222",
        discoveredAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    const prompt = await screen.findByTestId("reconnect-prompt-1");
    expect(within(prompt).getByText(/pick the phone to reconnect to/)).toBeInTheDocument();
    expect(
      within(prompt).getByRole("button", { name: "Reconnect to Pixel 7 (192.168.1.23:40111)" }),
    ).toBeInTheDocument();
    expect(
      within(prompt).getByRole("button", { name: "Reconnect to Pixel 8 (192.168.1.23:40222)" }),
    ).toBeInTheDocument();
  });

  it("surfaces a failed reconnect inline", async () => {
    backend.devicesDb = [physicalRow()];
    backend.discoveredDb = [
      {
        id: "a",
        name: "Pixel 7",
        host: "192.168.1.23",
        connectAddress: "192.168.1.23:40111",
        discoveredAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    vi.spyOn(api, "updateDeviceAddress").mockRejectedValue(new Error("boom"));
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    const prompt = await screen.findByTestId("reconnect-prompt-1");
    await user.click(within(prompt).getByRole("button", { name: /Reconnect to/ }));
    expect(await screen.findByText("Could not reconnect this device")).toBeInTheDocument();
  });

  it("does not scan for reconnects when discovery is disabled", async () => {
    vi.spyOn(api, "getServerInfo").mockResolvedValue({
      ...SERVER_INFO_FIXTURE,
      features: { ...SERVER_INFO_FIXTURE.features, deviceDiscovery: false },
    });
    backend.devicesDb = [physicalRow()];
    render(<Settings onClose={vi.fn()} initialSection="devices" />);
    await screen.findByTestId("device-row-1");
    expect(backend.fetchMock).not.toHaveBeenCalledWith(
      "/api/devices/discovered",
      expect.anything(),
    );
  });

  it("an emulator device row shows no 'Edit address' button", async () => {
    backend.devicesDb = [
      {
        id: 1,
        hostId: "local",
        projectId: null,
        name: "My Emulator",
        platform: "android",
        kind: "emulator",
        avdName: "pixel_7",
        serial: null,
        status: "active",
        createdAt: "2026-01-01T00:00:00.000Z",
        live: null,
      },
    ];
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    const row = await screen.findByTestId("device-row-1");
    expect(within(row).queryByRole("button", { name: "Edit address" })).not.toBeInTheDocument();
  });

  // The SDK system images section, the AVD-name validation and the license
  // flow are in Settings.devices.sdk.test.tsx (#3699).
});
