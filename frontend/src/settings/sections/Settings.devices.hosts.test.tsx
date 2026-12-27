// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SERVER_INFO_FIXTURE } from "../../test/serverInfoFixture.js";
import { Settings } from "../../Settings.js";
import { useDashboardStore } from "../../store/index.js";
import type { Device, DeviceHostEntry } from "../../api/index.js";
import { jsonResponse } from "../../test/jsonResponse.js";
import { mockFetch } from "../../test/mockFetch.js";
import { makeHost } from "../../test/fixtures.js";
import { resetStore } from "../../test/resetStore.js";
import { dropdownOptions, findDropdownByLabel, pickDropdownOption } from "../../test/dropdown.js";

// Host picker and unreachable state in Settings -> Devices, against a small
// fake backend (the big one lives in Settings.devices.test.tsx, which is at its
// size ceiling).
const AT = "2026-01-01T00:00:00.000Z";
const device = (over: Partial<Device>): Device => ({
  id: 1,
  hostId: "local",
  projectId: null,
  name: "Dev",
  platform: "android",
  kind: "emulator",
  avdName: "pixel_7",
  serial: null,
  status: "active",
  createdAt: AT,
  live: null,
  ...over,
});
const FOUR_HOSTS: DeviceHostEntry[] = [
  {
    hostId: "local",
    name: "Primary",
    status: "ok",
    deviceKinds: ["emulator", "physical"],
    platforms: ["android"],
  },
  {
    hostId: "h-mac",
    name: "Mac mini",
    status: "ok",
    deviceKinds: ["emulator"],
    platforms: ["android"],
  },
  {
    hostId: "h-phone",
    name: "Phone rack",
    status: "ok",
    deviceKinds: ["physical"],
    platforms: ["android"],
  },
  {
    hostId: "h-old",
    name: "Old agent",
    status: "unsupported",
    deviceKinds: [],
    platforms: [],
  },
  {
    hostId: "h-down",
    name: "Down box",
    status: "unreachable",
    deviceKinds: [],
    platforms: [],
  },
];

describe("Settings -> Devices host picker", () => {
  let devicesDb: Device[];
  let hostsDb: DeviceHostEntry[];
  let createBodies: Array<Record<string, unknown>>;
  let unexpectedCalls: string[];

  beforeEach(() => {
    devicesDb = [];
    hostsDb = [FOUR_HOSTS[0]!];
    createBodies = [];
    const { fetchMock, unexpectedCalls: unexpected } = mockFetch({
      "GET /api/server-info": () => jsonResponse(200, SERVER_INFO_FIXTURE),
      "GET /api/hosts": () => jsonResponse(200, []),
      "GET /api/projects": () => jsonResponse(200, []),
      "GET /api/sessions": () => jsonResponse(200, []),
      "GET /api/devices": () => jsonResponse(200, devicesDb),
      "GET /api/devices/hosts": () => jsonResponse(200, hostsDb),
      "GET /api/devices/discovered": () => jsonResponse(200, []),
      "GET /api/avds": () => jsonResponse(200, { avds: ["pixel_7"] }),
      "POST /api/devices": ({ init }) => {
        const body = JSON.parse(init?.body as string) as Record<string, unknown>;
        createBodies.push(body);
        return jsonResponse(201, device({ id: 9 }));
      },
    });
    unexpectedCalls = unexpected;
    vi.stubGlobal("fetch", fetchMock);
    resetStore({ devices: [], settingsLoaded: true });
  });

  afterEach(() => {
    expect(unexpectedCalls).toEqual([]);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const openForm = async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);
    await user.click(await screen.findByText("Create an emulator"));
    await findDropdownByLabel("pixel_7"); // wait for the AVD picker to load
    return user;
  };

  it("shows no picker with only the primary registered, and sends no hostId", async () => {
    const user = await openForm();
    expect(screen.queryByRole("combobox", { name: "Host" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(createBodies).toHaveLength(1));
    expect(createBodies[0]).not.toHaveProperty("hostId");
  });

  it("filters hosts by kind and disables unusable ones with the reason", async () => {
    hostsDb = FOUR_HOSTS;
    await openForm();
    const picker = await screen.findByRole("combobox", { name: "Host" });
    expect(dropdownOptions(picker).map((o) => [o.label, o.disabled])).toEqual([
      ["Primary", false],
      ["Mac mini", false],
      ["Phone rack — cannot run emulators", true],
      ["Old agent — unsupported (agent needs an update)", true],
      ["Down box — unreachable", true],
    ]);
  });

  it("lists AVDs from the chosen host, and says why a host cannot run emulators", async () => {
    const NO_EMULATOR =
      "Android emulators are not configured — set DEVICE_EMULATOR_PATH to the Android SDK's emulator binary.";
    const avdUrls: string[] = [];
    const fetchMock = vi.mocked(fetch);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => {
      if (String(input).startsWith("/api/avds")) avdUrls.push(String(input));
      return base(input, init);
    });
    hostsDb = [
      { ...FOUR_HOSTS[0]!, unavailable: { androidEmulator: NO_EMULATOR } },
      FOUR_HOSTS[1]!,
      {
        hostId: "h-desktop",
        name: "desktop",
        status: "ok",
        deviceKinds: [],
        platforms: [],
        unavailable: {
          android: "Android devices are not supported on Windows hosts yet.",
          androidShort: "not supported on Windows",
        },
      },
    ];
    await openForm();
    const picker = await screen.findByRole("combobox", { name: "Host" });
    // The primary cannot run one, so the first host that can is picked.
    expect(dropdownOptions(picker).map((o) => [o.label, o.disabled])).toEqual([
      ["Primary — cannot run emulators", true],
      ["Mac mini", false],
      ["desktop — not supported on Windows", true],
    ]);
    await waitFor(() => expect(avdUrls).toContain("/api/avds?hostId=h-mac"));
    expect(screen.getByText("An Android virtual device (AVD) on Mac mini.")).toBeInTheDocument();
    expect(screen.queryByText(/not supported yet/)).toBeNull();
    // No reason shows for the host in use, which can run emulators.
    expect(screen.queryByText(NO_EMULATOR)).toBeNull();
  });

  it("shows the only host's reason when it cannot run emulators", async () => {
    const NO_EMULATOR = "set DEVICE_EMULATOR_PATH, please.";
    hostsDb = [{ ...FOUR_HOSTS[0]!, unavailable: { androidEmulator: NO_EMULATOR } }];
    await openForm();
    expect(screen.getByRole("note")).toHaveTextContent(NO_EMULATOR);
  });

  it("sends the chosen hostId", async () => {
    hostsDb = FOUR_HOSTS;
    const user = await openForm();
    pickDropdownOption(await screen.findByRole("combobox", { name: "Host" }), "h-mac");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(createBodies).toHaveLength(1));
    expect(createBodies[0]).toMatchObject({ avdName: "pixel_7", hostId: "h-mac" });
  });

  it("names a non-primary host on its device row", async () => {
    devicesDb = [device({ id: 1, hostId: "h-mac" }), device({ id: 2, avdName: "pixel_8" })];
    useDashboardStore.setState({
      hosts: [makeHost({ id: "h-mac", name: "Mac mini", isLocal: false })],
    });
    render(<Settings onClose={vi.fn()} initialSection="devices" />);
    expect(within(await screen.findByTestId("device-row-1")).getByText(/Mac mini/)).toBeVisible();
    expect(within(screen.getByTestId("device-row-2")).queryByText(/Mac mini/)).toBeNull();
  });

  describe("why a Mac offers no iOS Simulator (#3510)", () => {
    const IOS_OFF = "iOS Simulator is off — set DEVICE_IOS_ENABLED=true.";
    const macbook: DeviceHostEntry = {
      hostId: "h-macbook",
      name: "Macbook",
      status: "ok",
      deviceKinds: [],
      platforms: [],
      unavailable: { ios: IOS_OFF },
    };

    it("shows the iOS section with the Mac's reason, and no Add button", async () => {
      hostsDb = [FOUR_HOSTS[0]!, macbook];
      render(<Settings onClose={vi.fn()} initialSection="devices" />);
      const ios = await screen.findByRole("region", { name: "iOS Simulator" });
      const hints = within(ios).getByTestId("devices-ios-unavailable");
      expect(hints).toHaveTextContent(`Mac (Macbook): ${IOS_OFF}`);
      expect(within(ios).queryByText("Add a simulator")).toBeNull();
      expect(within(ios).queryByText(/No simulators added yet/)).toBeNull();
      expect(within(ios).queryByText(/No host can run simulators right now/)).toBeNull();
    });

    it("names only the host that reports a reason, not a Linux host beside it", async () => {
      hostsDb = [{ ...FOUR_HOSTS[0]!, name: "Linux box" }, macbook];
      render(<Settings onClose={vi.fn()} initialSection="devices" />);
      const hints = await screen.findByTestId("devices-ios-unavailable");
      expect(within(hints).getAllByRole("listitem")).toHaveLength(1);
      expect(hints).not.toHaveTextContent("Linux box");
    });

    it("lists a Mac's reason beside another Mac that can run iOS, keeping Add", async () => {
      hostsDb = [{ ...macbook, hostId: "h-mini", name: "Mac mini", platforms: ["ios"] }, macbook];
      render(<Settings onClose={vi.fn()} initialSection="devices" />);
      const ios = await screen.findByRole("region", { name: "iOS Simulator" });
      expect(await within(ios).findByText("Add a simulator")).toBeInTheDocument();
      const hints = within(ios).getByTestId("devices-ios-unavailable");
      expect(within(hints).getAllByRole("listitem")).toHaveLength(1);
      expect(hints).toHaveTextContent(`Mac (Macbook): ${IOS_OFF}`);
      expect(within(ios).getByText(/No simulators added yet/)).toBeInTheDocument();
    });

    it("shows no reason when the host can run iOS", async () => {
      hostsDb = [{ ...macbook, platforms: ["ios"] }];
      render(<Settings onClose={vi.fn()} initialSection="devices" />);
      const ios = await screen.findByRole("region", { name: "iOS Simulator" });
      expect(within(ios).getByText("Add a simulator")).toBeInTheDocument();
      expect(screen.queryByTestId("devices-ios-unavailable")).toBeNull();
    });
  });

  it("renders a device on an unreachable host as unavailable and disables Start", async () => {
    devicesDb = [device({ hostId: "h-mac", status: "killed", hostUnreachable: true })];
    render(<Settings onClose={vi.fn()} initialSection="devices" />);
    const row = await screen.findByTestId("device-row-1");
    expect(within(row).getByText("unavailable — host unreachable")).toBeInTheDocument();
    expect(within(row).queryByText("stopped")).not.toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Start" })).toBeDisabled();
  });
});
