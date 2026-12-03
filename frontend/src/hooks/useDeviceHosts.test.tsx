// @vitest-environment jsdom
import { StrictMode, type ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api/index.js";
import type { DeviceHostEntry } from "../api/index.js";
import { DEVICE_HOSTS_REFRESH_MS, useDeviceHosts } from "./useDeviceHosts.js";

const host: DeviceHostEntry = {
  hostId: "local",
  name: "desk",
  status: "ok",
  deviceKinds: ["physical"],
  platforms: ["android"],
};

describe("useDeviceHosts", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("loads the hosts under StrictMode's double effect, with one request", async () => {
    const list = vi.spyOn(api, "listDeviceHosts").mockResolvedValue([host]);
    const wrapper = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>;
    const { result } = renderHook(() => useDeviceHosts(), { wrapper });
    await waitFor(() => expect(result.current).toEqual([host]));
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("settles on [] when the first read fails, and keeps the last good list after", async () => {
    vi.useFakeTimers();
    const list = vi.spyOn(api, "listDeviceHosts").mockRejectedValueOnce(new Error("down"));
    const { result } = renderHook(() => useDeviceHosts());
    expect(result.current).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current).toEqual([]);

    list.mockResolvedValueOnce([host]).mockRejectedValueOnce(new Error("down"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEVICE_HOSTS_REFRESH_MS);
    });
    expect(result.current).toEqual([host]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEVICE_HOSTS_REFRESH_MS);
    });
    expect(result.current).toEqual([host]);
  });
});
