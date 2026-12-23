// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  BrowserEnabledSetting,
  BrowserFramerateSetting,
  BrowserPoolSizeSetting,
  DeviceDiscoverySetting,
  EmulatorGpuSetting,
  EmulatorWindowSetting,
  GitHubPollingSettings,
  HostHeartbeatSetting,
  HostStaleAfterSetting,
  LogLevelSetting,
} from "./RuntimeSettings.js";
import { useDashboardStore } from "../store/index.js";
import { DEFAULT_SETTINGS } from "../api/index.js";
import type { AppSettings, ServerInfo } from "../api/index.js";
import { jsonResponse } from "../test/jsonResponse.js";
import { SERVER_INFO_FIXTURE } from "../test/serverInfoFixture.js";
import {
  dropdownLabel,
  dropdownOptions,
  getDropdownByLabel,
  pickDropdownOption,
} from "../test/dropdown.js";

function stubFetch(info: ServerInfo = SERVER_INFO_FIXTURE) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/server-info" && method === "GET") {
        return Promise.resolve(jsonResponse(200, info));
      }
      if (url === "/api/settings" && method === "PATCH") {
        return Promise.resolve(jsonResponse(200, useDashboardStore.getState().settings));
      }
      return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
    }),
  );
}

function setSettings(patch: Partial<AppSettings>) {
  useDashboardStore.setState({ settings: { ...DEFAULT_SETTINGS, ...patch }, settingsLoaded: true });
}

function rowFor(label: string): HTMLElement {
  return screen.getByText(label).closest(".settings-row") as HTMLElement;
}

describe("runtime settings controls", () => {
  beforeEach(() => {
    stubFetch({
      ...SERVER_INFO_FIXTURE,
      runtimeEnv: { ...SERVER_INFO_FIXTURE.runtimeEnv, githubPollQuietSeconds: 45 },
    });
    setSettings({});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows the server default while inheriting, with no reset link", async () => {
    render(<GitHubPollingSettings />);
    const row = rowFor("Quiet repositories");
    await waitFor(() => expect(within(row).getByRole("spinbutton")).toHaveValue(45));
    expect(within(row).getByText(/Server default: 45 seconds/)).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: "Use server default" })).toBeNull();
  });

  it("commits an override on blur, clamped to the allowed range", async () => {
    const user = userEvent.setup();
    render(<GitHubPollingSettings />);
    const input = within(rowFor("Active repositories")).getByRole("spinbutton");
    await user.clear(input);
    await user.type(input, "2");
    await user.tab();
    expect(useDashboardStore.getState().settings.github.pollActiveSeconds).toBe(5);
  });

  it("edits the interval for quiet repositories that send webhooks", async () => {
    const user = userEvent.setup();
    render(<GitHubPollingSettings />);
    const input = within(rowFor("Quiet, with webhooks")).getByRole("spinbutton");
    expect(input).toHaveValue(300);
    await user.clear(input);
    await user.type(input, "9999");
    await user.tab();
    expect(useDashboardStore.getState().settings.github.pollQuietWebhookSeconds).toBe(3600);
  });

  it("does not save the server default when a field is only focused and left", async () => {
    const user = userEvent.setup();
    render(<GitHubPollingSettings />);
    const input = within(rowFor("Quiet repositories")).getByRole("spinbutton");
    await waitFor(() => expect(input).toHaveValue(45));
    await user.click(input);
    await user.tab();
    expect(useDashboardStore.getState().settings.github.pollQuietSeconds).toBe(-1);
  });

  it("reverts instead of saving 0 when the field is cleared and left", async () => {
    const user = userEvent.setup();
    setSettings({
      hosts: { heartbeatSeconds: 90, staleAfterDays: 30, publicUrl: "", agentUrl: "" },
    });
    render(<HostHeartbeatSetting />);
    const input = within(rowFor("Health check interval")).getByRole("spinbutton");
    await user.clear(input);
    await user.tab();
    expect(useDashboardStore.getState().settings.hosts.heartbeatSeconds).toBe(90);
    expect(input).toHaveValue(90);
  });

  it("returns an overridden value to the server default", async () => {
    const user = userEvent.setup();
    setSettings({
      hosts: { heartbeatSeconds: 90, staleAfterDays: 30, publicUrl: "", agentUrl: "" },
    });
    render(<HostHeartbeatSetting />);
    const row = rowFor("Health check interval");
    expect(within(row).getByRole("spinbutton")).toHaveValue(90);

    await user.click(within(row).getByRole("button", { name: "Use server default" }));
    expect(useDashboardStore.getState().settings.hosts.heartbeatSeconds).toBe(-1);
  });

  it("edits stale-host days and supports zero to disable flagging", async () => {
    const user = userEvent.setup();
    render(<HostStaleAfterSetting />);
    const input = screen.getByRole("spinbutton", { name: "Flag offline hosts after" });
    expect(input).toHaveValue(30);
    await user.clear(input);
    await user.type(input, "45.9");
    await user.tab();
    expect(useDashboardStore.getState().settings.hosts.staleAfterDays).toBe(45);
    await user.clear(input);
    await user.tab();
    expect(useDashboardStore.getState().settings.hosts.staleAfterDays).toBe(0);
  });

  it("offers the server default as the first log level and saves a chosen level", async () => {
    render(<LogLevelSetting />);
    const select = within(rowFor("Log level")).getByRole("combobox");
    expect(dropdownOptions(select)[0]?.label).toBe("Server default (Info)");

    pickDropdownOption(select, "debug");
    expect(useDashboardStore.getState().settings.server.logLevel).toBe("debug");
  });

  it("explains when the browser pane is off on this server", async () => {
    stubFetch({
      ...SERVER_INFO_FIXTURE,
      features: { ...SERVER_INFO_FIXTURE.features, browser: false },
    });
    render(<BrowserFramerateSetting />);
    expect(
      await screen.findByText(/browser pane is turned off on this server/),
    ).toBeInTheDocument();
    expect(screen.getByText(/Server default: 10 fps/)).toBeInTheDocument();
  });

  it("shows no notice when the browser pane is on", async () => {
    render(<BrowserFramerateSetting />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByText(/turned off on this server/)).toBeNull();
  });

  it("hints that a restart is needed only when the saved pool size differs from the running one", async () => {
    setSettings({ browser: { ...DEFAULT_SETTINGS.browser, maxInstances: 8 } });
    const { unmount } = render(<BrowserPoolSizeSetting />);
    expect(await screen.findByText(/Restart required/)).toBeInTheDocument();
    unmount();

    setSettings({ browser: { ...DEFAULT_SETTINGS.browser, maxInstances: 4 } });
    render(<BrowserPoolSizeSetting />);
    await waitFor(() => expect(screen.getByText(/Server default: 4 browsers/)).toBeInTheDocument());
    expect(screen.queryByText(/Restart required/)).toBeNull();
  });

  it("hints that a restart is needed only when the effective browser switch differs from the running one", async () => {
    setSettings({ browser: { ...DEFAULT_SETTINGS.browser, enabled: "on" } });
    const { unmount } = render(<BrowserEnabledSetting />);
    expect(await screen.findByText(/Restart required/)).toBeInTheDocument();
    unmount();

    setSettings({ browser: { ...DEFAULT_SETTINGS.browser, enabled: "inherit" } });
    render(<BrowserEnabledSetting />);
    await waitFor(() => expect(screen.getByText("Enable browser")).toBeInTheDocument());
    expect(getDropdownByLabel("Server default (Off)")).toBeInTheDocument();
    expect(screen.queryByText(/Restart required/)).toBeNull();
  });

  it("hints for device discovery when the saved choice differs from what booted", async () => {
    setSettings({ devices: { ...DEFAULT_SETTINGS.devices, discoveryEnabled: "off" } });
    render(<DeviceDiscoverySetting />);
    expect(await screen.findByText(/Restart required/)).toBeInTheDocument();
  });

  it("shows no restart hint while device discovery inherits the running value", async () => {
    render(<DeviceDiscoverySetting />);
    await waitFor(() => expect(screen.getByText("Find phones on the network")).toBeInTheDocument());
    expect(screen.queryByText(/Restart required/)).toBeNull();
  });

  it("stores an emulator window and GPU override for the next launch", async () => {
    render(
      <>
        <EmulatorWindowSetting />
        <EmulatorGpuSetting />
      </>,
    );
    expect(dropdownLabel(await screen.findByLabelText("Emulator window"))).toMatch(/Headless/);
    expect(dropdownLabel(screen.getByLabelText("Emulator GPU"))).toMatch(/swiftshader_indirect/);

    pickDropdownOption(screen.getByLabelText("Emulator window"), "off");
    pickDropdownOption(screen.getByLabelText("Emulator GPU"), "host");

    expect(useDashboardStore.getState().settings.devices.emulatorHeadless).toBe("off");
    expect(useDashboardStore.getState().settings.devices.emulatorGpu).toBe("host");
  });

  it("sends null when the GPU override returns to the server default", async () => {
    setSettings({ devices: { ...DEFAULT_SETTINGS.devices, emulatorGpu: "host" } });
    render(<EmulatorGpuSetting />);
    pickDropdownOption(await screen.findByLabelText("Emulator GPU"), "inherit");
    expect(useDashboardStore.getState().settings.devices.emulatorGpu).toBeNull();
    await waitFor(() => {
      const patch = vi
        .mocked(fetch)
        .mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH");
      expect(patch).toBeTruthy();
      const body = JSON.parse(String((patch![1] as RequestInit).body)) as {
        devices: { emulatorGpu: string | null };
      };
      expect(body.devices.emulatorGpu).toBeNull();
    });
  });
});
