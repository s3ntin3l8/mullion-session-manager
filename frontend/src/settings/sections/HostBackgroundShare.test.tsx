// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HostBackgroundShare } from "./HostBackgroundShare.js";
import { makeHost } from "../../test/fixtures.js";
import type { Host } from "../../api/index.js";

describe("Settings → Hosts: background share (#4205)", () => {
  const onSave = vi.fn();

  beforeEach(() => {
    onSave.mockReset().mockResolvedValue(undefined);
  });

  const show = (overrides: Partial<Host> = {}) =>
    render(
      <HostBackgroundShare
        host={makeHost({
          name: "box",
          platform: "linux",
          capacity: {
            platform: "linux",
            logicalCores: 28,
            loadAverage1m: 0,
            memory: { totalBytes: 1, freeBytes: 1 },
            sessions: { tracked: 0, alive: 0 },
            sampledAt: "2026-01-01T00:00:00.000Z",
          },
          ...overrides,
        })}
        onSave={onSave}
      />,
    );

  const cpu = () => screen.getByLabelText("Guaranteed for tasks for box") as HTMLInputElement;
  const borrow = () => screen.getByLabelText("May borrow up to for box") as HTMLInputElement;
  const memory = () => screen.getByLabelText("Background memory for box") as HTMLInputElement;

  it("shows the default as placeholder and the resulting cores", async () => {
    const user = userEvent.setup();
    show();
    expect(cpu().value).toBe("");
    expect(cpu().placeholder).toBe("70");
    expect(memory().placeholder).toBe("70");
    expect(borrow().placeholder).toBe("90");
    expect(
      screen.getByText(/19 of 28 cores guaranteed, up to 25 when the rest is idle/),
    ).toBeTruthy();
    expect(screen.getByText(/same value in both turns borrowing off/)).toBeTruthy();
    await user.type(cpu(), "50");
    expect(screen.getByText(/14 of 28 cores guaranteed, up to 25/)).toBeTruthy();
  });

  it("says when nothing may be borrowed", () => {
    show({ backgroundCpuPercent: 95 });
    expect(screen.getByText(/26 of 28 cores guaranteed, no borrowing/)).toBeTruthy();
  });

  it("saves the borrowing value", async () => {
    const user = userEvent.setup();
    show();
    await user.type(borrow(), "80{Enter}");
    expect(onSave).toHaveBeenCalledWith({ backgroundCpuBorrowPercent: 80 });
  });

  it("omits the core count when the host's cores are unknown", () => {
    show({ capacity: null });
    expect(screen.queryByText(/cores/)).toBeNull();
  });

  it("saves each field on its own", async () => {
    const user = userEvent.setup();
    show();
    await user.type(cpu(), "40{Enter}");
    expect(onSave).toHaveBeenLastCalledWith({ backgroundCpuPercent: 40 });
    await user.type(memory(), "90");
    await user.tab();
    expect(onSave).toHaveBeenLastCalledWith({ backgroundMemoryPercent: 90 });
  });

  it("clears to the default when emptied", async () => {
    const user = userEvent.setup();
    show({ backgroundCpuPercent: 30 });
    expect(cpu().value).toBe("30");
    await user.clear(cpu());
    await user.tab();
    expect(onSave).toHaveBeenCalledWith({ backgroundCpuPercent: null });
  });

  it("shows an error and does not save a value out of range", async () => {
    const user = userEvent.setup();
    show();
    await user.type(cpu(), "5{Enter}");
    expect(screen.getByRole("alert").textContent).toContain("from 10 to 100");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("shows the server's error when the save fails", async () => {
    onSave.mockRejectedValue(new Error("nope"));
    const user = userEvent.setup();
    show();
    await user.type(memory(), "50{Enter}");
    expect((await screen.findByRole("alert")).textContent).toBe("nope");
  });

  it.each(["darwin", "win32"])("offers only the guaranteed value on %s", (platform) => {
    show({ platform });
    expect(cpu()).toBeTruthy();
    expect(screen.queryByLabelText("May borrow up to for box")).toBeNull();
    expect(screen.queryByLabelText("Background memory for box")).toBeNull();
    expect(screen.getByText(/only sets the number of test workers/)).toBeTruthy();
    expect(cpu().closest("label")?.title).toMatch(/only sets the number of test workers/);
  });

  it("offers borrowing but no memory on a Windows host that limits background sessions", async () => {
    const user = userEvent.setup();
    show({
      platform: "win32",
      capacity: {
        platform: "win32",
        logicalCores: 16,
        loadAverage1m: 0,
        memory: { totalBytes: 1, freeBytes: 1 },
        sessions: { tracked: 0, alive: 0 },
        backgroundCpuLimit: true,
        sampledAt: "2026-01-01T00:00:00.000Z",
      },
    });
    expect(cpu()).toBeTruthy();
    expect(screen.getByText(/11 of 16 cores guaranteed, up to 14/)).toBeTruthy();
    expect(screen.queryByLabelText("Background memory for box")).toBeNull();
    expect(screen.queryByText(/only sets the number of test workers/)).toBeNull();
    await user.type(borrow(), "80{Enter}");
    expect(onSave).toHaveBeenCalledWith({ backgroundCpuBorrowPercent: 80 });
  });
});
