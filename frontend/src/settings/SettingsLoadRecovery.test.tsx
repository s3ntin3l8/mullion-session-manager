// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Settings } from "../Settings.js";
import { useHydrateSettings } from "../hooks/useHydrateSettings.js";
import { useDashboardStore } from "../store/index.js";
import { __flushPendingSettingsPatchForTests } from "../store/slices/ui.js";
import { DEFAULT_SETTINGS } from "../api/index.js";
import { jsonResponse } from "../test/jsonResponse.js";

const stored = { ...DEFAULT_SETTINGS, externalReadRoots: ["/stored"] };
const failure = () => jsonResponse(500, { error: "boom" });

describe("settings load and save failures (#4424)", () => {
  let gets: () => Response;
  let patch: () => Promise<Response>;
  let patches: string[];
  let getCount: number;

  beforeEach(() => {
    gets = () => jsonResponse(200, stored);
    patch = () => Promise.resolve(jsonResponse(200, stored));
    patches = [];
    getCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        // Context & tools also mounts the bundle panel, which reads a status object.
        if (String(input) !== "/api/settings") {
          const url = String(input);
          return Promise.resolve(jsonResponse(200, url.includes("bundle") ? { clis: [] } : []));
        }
        if (init?.method === "PATCH") {
          patches.push(String(init.body));
          return patch();
        }
        getCount++;
        return Promise.resolve(gets());
      }),
    );
    useDashboardStore.setState({
      settings: DEFAULT_SETTINGS,
      settingsLoaded: false,
      settingsLoadFailed: false,
      settingsLoadNonce: 0,
      toasts: [],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  it("retries a failed first load without a reload", async () => {
    vi.useFakeTimers();
    let first = true;
    gets = () => {
      if (!first) return jsonResponse(200, stored);
      first = false;
      return failure();
    };
    renderHook(() => useHydrateSettings());
    await advance(0);
    expect(useDashboardStore.getState().settingsLoaded).toBe(false);
    await advance(500);
    expect(useDashboardStore.getState().settings.externalReadRoots).toEqual(["/stored"]);
  });

  it("starts a new round when the browser comes online, after giving up", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    gets = failure;
    renderHook(() => useHydrateSettings());
    await advance(10_000);
    expect(useDashboardStore.getState().settingsLoadFailed).toBe(true);
    gets = () => jsonResponse(200, stored);
    window.dispatchEvent(new Event("online"));
    await advance(0);
    expect(useDashboardStore.getState().settingsLoaded).toBe(true);
  });

  it("stops retrying once something else has loaded the settings", async () => {
    vi.useFakeTimers();
    gets = failure;
    renderHook(() => useHydrateSettings());
    await advance(0);
    useDashboardStore.setState({ settingsLoaded: true });
    await advance(10_000);
    expect(getCount).toBe(1);
  });

  it("offers no MCP server controls until the settings are loaded", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={() => {}} initialSection="mcp-servers" />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading settings");
    expect(screen.queryByRole("button", { name: "Add MCP server" })).toBeNull();

    act(() => useDashboardStore.setState({ settingsLoadFailed: true }));
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(useDashboardStore.getState().settingsLoadNonce).toBe(1);

    act(() => useDashboardStore.setState({ settingsLoaded: true }));
    expect(screen.getByRole("button", { name: "Add MCP server" })).toBeInTheDocument();
  });

  it("does not send a patch made before the settings were loaded", () => {
    useDashboardStore.getState().updateSettings({ externalReadRoots: ["/new"] });
    __flushPendingSettingsPatchForTests();
    expect(patches).toEqual([]);
  });

  it("reports a rejected PATCH and restores the server's value, keeping a newer edit", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    useDashboardStore.setState({ settings: stored, settingsLoaded: true });
    let reject!: (r: Response) => void;
    patch = () => new Promise((resolve) => (reject = resolve));

    useDashboardStore.getState().updateSettings({ externalReadRoots: ["/unsaved"] });
    __flushPendingSettingsPatchForTests();
    useDashboardStore.getState().updateSettings({ theme: "light" });
    reject(failure());
    await advance(0);

    const { settings, toasts } = useDashboardStore.getState();
    expect(toasts[0]?.message).toContain("Could not save settings.");
    expect(settings.externalReadRoots).toEqual(["/stored"]);
    expect(settings.theme).toBe("light");
  });
});
