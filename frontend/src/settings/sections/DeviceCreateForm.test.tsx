// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DeviceCreateForm } from "./DeviceCreateForm.js";
import type { Device, DeviceHostEntry, SystemImage } from "../../api/index.js";
import { jsonResponse } from "../../test/jsonResponse.js";
import { mockFetch } from "../../test/mockFetch.js";
import { resetStore } from "../../test/resetStore.js";
import { pickDropdownOption } from "../../test/dropdown.js";

// The compact layout the sidebar's Devices view uses (#3749). Settings' full
// layout is covered by Settings.devices.test.tsx.
describe("DeviceCreateForm, compact", () => {
  let avds: string[];
  let systemImages: SystemImage[];
  let avdPosts: Array<Record<string, string>>;
  let devicePosts: Array<Record<string, string>>;
  let failDevice: boolean;
  let failAvd: boolean;
  const onCreated = vi.fn();
  const onShowScreen = vi.fn();
  const onCancel = vi.fn();
  const onOpenSettings = vi.fn();
  const created = (avdName: string) =>
    ({ id: 5, name: avdName, avdName, status: "active", live: null }) as unknown as Device;

  beforeEach(() => {
    vi.clearAllMocks();
    avds = ["Pixel_8_API_35", "Pixel_6a_API_34"];
    systemImages = [
      {
        packagePath: "system-images;android-35;google_apis;x86_64",
        apiLevel: "35",
        tagDisplay: "Google APIs",
        abi: "x86_64",
      } as SystemImage,
    ];
    avdPosts = [];
    devicePosts = [];
    failDevice = false;
    failAvd = false;
    const { fetchMock } = mockFetch({
      "GET /api/avds": () => jsonResponse(200, { avds }),
      "GET /api/system-images": () => jsonResponse(200, { systemImages }),
      "GET /api/device-profiles": () => jsonResponse(200, { deviceProfiles: ["pixel_8"] }),
      "POST /api/avds": ({ init }) => {
        if (failAvd) return jsonResponse(400, { message: "avdmanager refused" });
        const body = JSON.parse(init?.body as string) as Record<string, string>;
        avdPosts.push(body);
        avds = [...avds, body.name];
        return jsonResponse(201, { name: body.name });
      },
      "POST /api/devices": ({ init }) => {
        const body = JSON.parse(init?.body as string) as Record<string, string>;
        devicePosts.push(body);
        if (failDevice) return jsonResponse(500, { message: "the emulator did not boot" });
        return jsonResponse(201, created(body.avdName));
      },
    });
    vi.stubGlobal("fetch", fetchMock);
    resetStore({ devices: [] });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const renderForm = (deviceHosts: DeviceHostEntry[] = []) =>
    render(
      <DeviceCreateForm
        compact
        platform="android"
        deviceHosts={deviceHosts}
        devices={[]}
        installStatus=""
        onCreated={onCreated}
        onSimulatorsLoaded={() => {}}
        onShowScreen={onShowScreen}
        onCancel={onCancel}
        onOpenSettings={onOpenSettings}
      />,
    );
  // By the field's own name: the dropdown helpers' label lookup is by the
  // option shown, not by what the field is called.
  const findField = (name: string) => screen.findByRole("combobox", { name });
  const create = () => userEvent.click(screen.getByRole("button", { name: "Create" }));
  const pickNewAvd = async () => {
    pickDropdownOption(await findField("Virtual device"), "＋ New virtual device…");
  };

  it("creates from the existing AVD and shows its screen with the box ticked", async () => {
    renderForm();
    await findField("Virtual device");
    await create();
    await waitFor(() => expect(onShowScreen).toHaveBeenCalledWith(created("Pixel_8_API_35")));
    expect(onCreated).toHaveBeenCalledWith(created("Pixel_8_API_35"));
    expect(devicePosts).toEqual([{ avdName: "Pixel_8_API_35" }]);
    expect(avdPosts).toEqual([]);
  });

  it("does not show the screen with the box unticked", async () => {
    renderForm();
    await findField("Virtual device");
    await userEvent.click(screen.getByRole("checkbox", { name: "Show its screen here" }));
    await create();
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(onShowScreen).not.toHaveBeenCalled();
  });

  it("shows a failed create inline", async () => {
    failDevice = true;
    renderForm();
    await findField("Virtual device");
    await create();
    expect(await screen.findByText("the emulator did not boot")).toBeInTheDocument();
    expect(onCreated).not.toHaveBeenCalled();
  });

  it("hides SD card, RAM and data partition until More options is opened", async () => {
    renderForm();
    await pickNewAvd();
    expect(await findField("System image")).toBeInTheDocument();
    expect(await findField("Device profile")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "RAM" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "SD card size" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Data partition" })).toBeNull();
    await userEvent.click(screen.getByText("More options"));
    expect(screen.getByRole("textbox", { name: "RAM" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "SD card size" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Data partition" })).toBeInTheDocument();
  });

  it("one Create makes the new AVD, then the device from it", async () => {
    renderForm();
    await pickNewAvd();
    await findField("System image");
    await userEvent.type(
      screen.getByRole("textbox", { name: "New virtual device name" }),
      "Tablet_API_35",
    );
    await userEvent.click(screen.getByText("More options"));
    await userEvent.type(screen.getByRole("textbox", { name: "RAM" }), "4096");
    await create();
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(created("Tablet_API_35")));
    expect(avdPosts).toEqual([
      {
        name: "Tablet_API_35",
        systemImage: "system-images;android-35;google_apis;x86_64",
        deviceProfile: "pixel_8",
        ramSize: "4096",
      },
    ]);
    expect(devicePosts).toEqual([{ avdName: "Tablet_API_35" }]);
  });

  it("makes the AVD on the host that can run it, and says why the other cannot", async () => {
    const NO_EMULATOR = "Android emulators are not configured — set DEVICE_EMULATOR_PATH.";
    const urls: string[] = [];
    const fetchMock = vi.mocked(fetch);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => {
      urls.push(String(input));
      return base(input, init);
    });
    renderForm([
      {
        hostId: "local",
        name: "Primary",
        status: "ok",
        deviceKinds: ["physical", "emulator"],
        platforms: ["android"],
        unavailable: { androidEmulator: NO_EMULATOR },
      },
      { hostId: "h-pc", name: "pc", status: "ok", deviceKinds: ["emulator"], platforms: [] },
    ]);
    const host = await findField("Host");
    expect(host).toHaveTextContent("pc");
    expect(await screen.findByText("An Android virtual device (AVD) on pc.")).toBeInTheDocument();
    await pickNewAvd();
    await findField("System image");
    await userEvent.type(
      screen.getByRole("textbox", { name: "New virtual device name" }),
      "Tablet_API_35",
    );
    await create();
    await waitFor(() => expect(avdPosts).toHaveLength(1));
    expect(avdPosts[0]).toMatchObject({ name: "Tablet_API_35", hostId: "h-pc" });
    expect(urls).toContain("/api/avds?hostId=h-pc");
    expect(urls).toContain("/api/system-images?hostId=h-pc");
    // The host in use can run emulators: the primary's reason is not shown.
    expect(screen.queryByText(NO_EMULATOR)).toBeNull();
  });

  it("shows the only host's reason when it cannot run an emulator", async () => {
    renderForm([
      {
        hostId: "local",
        name: "Primary",
        status: "ok",
        deviceKinds: ["physical", "emulator"],
        platforms: ["android"],
        unavailable: { androidEmulator: "Set DEVICE_EMULATOR_PATH." },
      },
    ]);
    expect(await screen.findByRole("note")).toHaveTextContent("Set DEVICE_EMULATOR_PATH.");
  });

  it("retries only the device when it fails after the AVD was made", async () => {
    failDevice = true;
    renderForm();
    await pickNewAvd();
    await findField("System image");
    await userEvent.type(
      screen.getByRole("textbox", { name: "New virtual device name" }),
      "Tablet_API_35",
    );
    await create();
    expect(await screen.findByText("the emulator did not boot")).toBeInTheDocument();
    failDevice = false;
    await create();
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(avdPosts).toHaveLength(1);
    expect(devicePosts.map((b) => b.avdName)).toEqual(["Tablet_API_35", "Tablet_API_35"]);
  });

  it("does not create a device when the new AVD fails", async () => {
    failAvd = true;
    renderForm();
    await pickNewAvd();
    await findField("System image");
    await userEvent.type(
      screen.getByRole("textbox", { name: "New virtual device name" }),
      "Tablet_API_35",
    );
    await create();
    expect(await screen.findByText("avdmanager refused")).toBeInTheDocument();
    expect(devicePosts).toEqual([]);
  });

  it("with no system image installed, says so and links to Settings", async () => {
    systemImages = [];
    renderForm();
    await pickNewAvd();
    expect(await screen.findByText(/No system images installed/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Install one in Settings" }));
    expect(onOpenSettings).toHaveBeenCalled();
  });

  it("with no AVD yet, opens on a new one", async () => {
    avds = [];
    renderForm();
    expect(
      await screen.findByRole("textbox", { name: "New virtual device name" }),
    ).toBeInTheDocument();
  });

  it("picking an existing AVD again leaves the new-AVD fields", async () => {
    renderForm();
    await pickNewAvd();
    await screen.findByRole("textbox", { name: "New virtual device name" });
    pickDropdownOption(await findField("Virtual device"), "Pixel_6a_API_34");
    expect(screen.queryByRole("textbox", { name: "New virtual device name" })).toBeNull();
    await create();
    await waitFor(() => expect(devicePosts).toEqual([{ avdName: "Pixel_6a_API_34" }]));
  });

  it("Cancel calls onCancel", async () => {
    renderForm();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalled();
  });
});
