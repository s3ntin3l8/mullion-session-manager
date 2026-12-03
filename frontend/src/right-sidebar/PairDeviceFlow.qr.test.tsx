// @vitest-environment jsdom

import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PairDeviceFlow } from "./PairDeviceFlow.js";
import { QR_STATUS_POLL_MS, QrPairingTab } from "./QrPairingTab.js";
import { api, ApiError } from "../api/index.js";
import type { Device, DeviceHostEntry, QrPairingStartResponse } from "../api/index.js";
import type * as ApiModule from "../api/index.js";
import { pickDropdownOption } from "../test/dropdown.js";
import { resetStore } from "../test/resetStore.js";
import { useDashboardStore } from "../store/index.js";

vi.mock("../api/index.js", async (importOriginal) => {
  const original = await importOriginal<typeof ApiModule>();
  return {
    ...original,
    api: {
      ...original.api,
      listDiscoveredDevices: vi.fn(),
      listDeviceHosts: vi.fn(),
      listDevices: vi.fn(),
      startQrPairing: vi.fn(),
      getQrPairing: vi.fn(),
      cancelQrPairing: vi.fn(),
    },
  };
});

const session = (id: string): QrPairingStartResponse => ({
  sessionId: id,
  qrPayload: `WIFI:T:ADB;S:mullion-${id};P:ABCDEFGHIJ;;`,
  qrMatrix: ["1110", "1010", "1110", "0001"],
  expiresAt: new Date(Date.now() + 120_000).toISOString(),
});

const device: Device = {
  id: 7,
  hostId: "local",
  projectId: null,
  name: "Pixel 7a",
  platform: "android",
  kind: "physical",
  avdName: null,
  serial: "192.168.1.50:37251",
  status: "active",
  createdAt: "2026-12-03T00:00:00.000Z",
  live: null,
};

const qrTab = () => screen.getByRole("tab", { name: "QR code" });
const codeTab = () => screen.getByRole("tab", { name: "Pairing code" });

describe("PairDeviceFlow — QR code tab (#3745)", () => {
  beforeEach(() => {
    resetStore({ devices: [] });
    vi.mocked(api.listDiscoveredDevices).mockResolvedValue([]);
    vi.mocked(api.listDeviceHosts).mockResolvedValue([]);
    vi.mocked(api.listDevices).mockResolvedValue([]);
    vi.mocked(api.startQrPairing).mockResolvedValue(session("s1"));
    vi.mocked(api.getQrPairing).mockImplementation(async (id) => ({
      sessionId: id,
      state: "waiting",
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    }));
    vi.mocked(api.cancelQrPairing).mockResolvedValue(undefined);
  });
  afterEach(() => {
    // Unmount first: an unmount cancels its session through the mocked api.
    cleanup();
    vi.useRealTimers();
    // Reset, not clear: an unused mockResolvedValueOnce must not leak.
    vi.resetAllMocks();
  });

  it("opens on the QR tab and draws the session's code as SVG, with a countdown", async () => {
    render(<PairDeviceFlow onCancel={vi.fn()} onDone={vi.fn()} />);
    expect(qrTab()).toHaveAttribute("aria-selected", "true");
    const code = await screen.findByRole("img", { name: /QR code/ });
    expect(code.tagName.toLowerCase()).toBe("svg");
    // A quiet zone of 4 modules around the 4×4 matrix.
    expect(code.getAttribute("viewBox")).toBe("0 0 12 12");
    expect(code.querySelector("path")?.getAttribute("d")).toContain("M4 4h1v1h-1z");
    expect(screen.getByText(/Pair device with QR code → scan\./)).toBeInTheDocument();
    expect(screen.getByText(/Waiting for the phone/)).toHaveTextContent(/\d:\d\d/);
    // Step 4 follows the tab; the QR tab's footer has only Cancel.
    expect(screen.getByText("Pair device with QR code → scan the code above.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pair & Connect" })).not.toBeInTheDocument();
    // The code tab's scan does not run behind the QR tab.
    expect(api.listDiscoveredDevices).not.toHaveBeenCalled();
  });

  it("shows an expired code blurred with New code, which starts a new session", async () => {
    vi.mocked(api.getQrPairing).mockResolvedValueOnce({
      sessionId: "s1",
      state: "expired",
      expiresAt: new Date().toISOString(),
    });
    vi.mocked(api.startQrPairing)
      .mockResolvedValueOnce(session("s1"))
      .mockResolvedValueOnce(session("s2"));
    render(<PairDeviceFlow onCancel={vi.fn()} onDone={vi.fn()} />);
    expect(await screen.findByText("The code expired.", {}, { timeout: 3000 })).toBeInTheDocument();
    expect(document.querySelector(".qr-pairing-frame.blur")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "New code" }));
    await waitFor(() => expect(api.startQrPairing).toHaveBeenCalledTimes(2));
    expect(api.cancelQrPairing).toHaveBeenCalledWith("s1");
  });

  it("offers Use pairing code after a failed pairing", async () => {
    vi.mocked(api.getQrPairing).mockResolvedValue({
      sessionId: "s1",
      state: "failed",
      error: "adb: failed to pair",
      expiresAt: new Date().toISOString(),
    });
    render(<PairDeviceFlow onCancel={vi.fn()} onDone={vi.fn()} />);
    expect(
      await screen.findByText("adb: failed to pair", {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use pairing code" }));
    expect(codeTab()).toHaveAttribute("aria-selected", "true");
  });

  it("falls back to the code tab when the session cannot start", async () => {
    vi.mocked(api.startQrPairing).mockRejectedValue(
      new ApiError("QR pairing needs phone discovery on this host", 400),
    );
    render(<PairDeviceFlow onCancel={vi.fn()} onDone={vi.fn()} />);
    await waitFor(() => expect(codeTab()).toHaveAttribute("aria-selected", "true"));
    expect(screen.getByText(/QR pairing needs phone discovery/)).toBeInTheDocument();
    expect(qrTab()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Pair & Connect" })).toBeInTheDocument();
  });

  it("keeps the QR tab open after a start failure that may pass (not a 400)", async () => {
    vi.mocked(api.startQrPairing)
      .mockRejectedValueOnce(new ApiError("Too many QR pairing sessions are running", 409))
      .mockResolvedValueOnce(session("retry"));
    render(<PairDeviceFlow onCancel={vi.fn()} onDone={vi.fn()} />);
    await waitFor(() => expect(codeTab()).toHaveAttribute("aria-selected", "true"));
    expect(screen.getByText(/Too many QR pairing sessions/)).toBeInTheDocument();
    expect(qrTab()).toBeEnabled();
    fireEvent.click(qrTab());
    expect(await screen.findByRole("img", { name: /QR code/ })).toBeInTheDocument();
  });

  it("opens on the code tab when the dashboard is the phone, and starts no session", () => {
    render(<PairDeviceFlow ownPhone onCancel={vi.fn()} onDone={vi.fn()} />);
    expect(codeTab()).toHaveAttribute("aria-selected", "true");
    expect(api.startQrPairing).not.toHaveBeenCalled();
  });

  it("hands a connected phone to onDone once, and refreshes the device list", async () => {
    vi.mocked(api.getQrPairing)
      .mockResolvedValueOnce({
        sessionId: "s1",
        state: "pairing",
        deviceName: "Pixel 7a",
        expiresAt: new Date().toISOString(),
      })
      .mockResolvedValue({
        sessionId: "s1",
        state: "connected",
        deviceName: "Pixel 7a",
        device,
        expiresAt: new Date().toISOString(),
      });
    const notePhonePaired = vi.spyOn(useDashboardStore.getState(), "notePhonePaired");
    useDashboardStore.setState({ notePhonePaired });
    const onDone = vi.fn();
    render(<PairDeviceFlow onCancel={vi.fn()} onDone={onDone} />);
    expect(await screen.findByText("Pairing Pixel 7a…", {}, { timeout: 3000 })).toBeInTheDocument();
    await waitFor(() => expect(onDone).toHaveBeenCalledWith(device), { timeout: 3000 });
    await act(() => new Promise((r) => setTimeout(r, QR_STATUS_POLL_MS + 200)));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(notePhonePaired).toHaveBeenCalledTimes(1);
  });

  it("keeps one live session under StrictMode and cancels the orphan", async () => {
    // The tab alone, its host already known: StrictMode runs the start effect,
    // cleans it up and runs it again before the first start has answered.
    vi.mocked(api.startQrPairing)
      .mockResolvedValueOnce(session("orphan"))
      .mockResolvedValueOnce(session("live"));
    render(
      <StrictMode>
        <QrPairingTab
          hostId="local"
          ready
          onConnected={vi.fn()}
          onStartFailed={vi.fn()}
          onUseCode={vi.fn()}
        />
      </StrictMode>,
    );
    await screen.findByRole("img", { name: /QR code/ });
    expect(api.startQrPairing).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(api.cancelQrPairing).toHaveBeenCalledWith("orphan"));
    expect(api.cancelQrPairing).not.toHaveBeenCalledWith("live");
  });

  it("cancels the session on unmount and on a switch to the code tab", async () => {
    const { unmount } = render(<PairDeviceFlow onCancel={vi.fn()} onDone={vi.fn()} />);
    await screen.findByRole("img", { name: /QR code/ });
    fireEvent.click(codeTab());
    await waitFor(() => expect(api.cancelQrPairing).toHaveBeenCalledWith("s1"));
    vi.mocked(api.startQrPairing).mockResolvedValueOnce(session("s2"));
    fireEvent.click(qrTab());
    await screen.findByRole("img", { name: /QR code/ });
    unmount();
    await waitFor(() => expect(api.cancelQrPairing).toHaveBeenCalledWith("s2"));
  });

  it("starts the session on the chosen host, and a new one when the host changes", async () => {
    const hosts: DeviceHostEntry[] = [
      { hostId: "local", name: "desk", status: "ok", deviceKinds: ["physical"], platforms: [] },
      { hostId: "h-pi", name: "Pi", status: "ok", deviceKinds: ["physical"], platforms: [] },
    ];
    vi.mocked(api.listDeviceHosts).mockResolvedValue(hosts);
    vi.mocked(api.startQrPairing)
      .mockResolvedValueOnce(session("on-local"))
      .mockResolvedValueOnce(session("on-pi"));
    render(<PairDeviceFlow onCancel={vi.fn()} onDone={vi.fn()} />);
    await waitFor(() => expect(api.startQrPairing).toHaveBeenCalledWith("local"));
    pickDropdownOption(await screen.findByRole("combobox", { name: "Host" }), "h-pi");
    await waitFor(() => expect(api.startQrPairing).toHaveBeenCalledWith("h-pi"));
    await waitFor(() => expect(api.cancelQrPairing).toHaveBeenCalledWith("on-local"));
  });
});
