// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  BrowserEnabledSetting,
  EmulatorGpuSetting,
  HostStaleAfterSetting,
  LogLevelSetting,
} from "./RuntimeSettings.js";
import { ServerDefaultNumberRow } from "./ServerDefaultNumberRow.js";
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
    stubFetch();
    setSettings({});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // No section uses this row at the moment; the Task Master values will.
  const numberRow = (value: number, onChange = vi.fn()) => {
    render(
      <ServerDefaultNumberRow
        label="Wait"
        desc="How long."
        value={value}
        serverDefault={45}
        setting="terminal.fontSize"
        suffix="seconds"
        onChange={onChange}
      />,
    );
    return { row: rowFor("Wait"), input: screen.getByRole("spinbutton"), onChange };
  };

  it("saves nothing when a field showing the server default is only focused", async () => {
    const user = userEvent.setup();
    const { row, input, onChange } = numberRow(-1);
    expect(input).toHaveValue(45);
    expect(within(row).getByText(/Server default: 45 seconds/)).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: "Use server default" })).toBeNull();
    await user.click(input);
    await user.tab();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("commits an override on blur, clamped, and reverts a cleared field", async () => {
    const user = userEvent.setup();
    const { input, onChange } = numberRow(15);
    await user.clear(input);
    await user.tab();
    expect(onChange).not.toHaveBeenCalled();
    await user.clear(input);
    await user.type(input, "99");
    await user.tab();
    expect(onChange).toHaveBeenLastCalledWith(20);
  });

  it("returns an overridden value to the server default", async () => {
    const user = userEvent.setup();
    const { row, onChange } = numberRow(15);
    await user.click(within(row).getByRole("button", { name: "Use server default" }));
    expect(onChange).toHaveBeenCalledWith(-1);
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

  it("says so only when the browser pane is off on this server", async () => {
    const { unmount } = render(<BrowserEnabledSetting />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByText(/browser pane is turned off/)).toBeNull();
    unmount();

    stubFetch({
      ...SERVER_INFO_FIXTURE,
      features: { ...SERVER_INFO_FIXTURE.features, browser: false },
    });
    render(<BrowserEnabledSetting />);
    expect(await screen.findByText(/browser pane is turned off/)).toBeInTheDocument();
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

  it("stores an emulator GPU override for the next launch", async () => {
    render(<EmulatorGpuSetting />);
    const select = await screen.findByLabelText("Emulator GPU");
    expect(dropdownLabel(select)).toMatch(/swiftshader_indirect/);

    pickDropdownOption(select, "host");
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
