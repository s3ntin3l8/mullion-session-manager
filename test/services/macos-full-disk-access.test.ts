import { describe, it, expect, vi } from "vitest";
import {
  createFullDiskAccessProbe,
  FULL_DISK_ACCESS_CACHE_MS,
  TCC_DB_PATH,
} from "../../src/services/macos-full-disk-access.js";

const failing = (code: string) => () => {
  throw Object.assign(new Error(code), { code });
};

describe("macOS Full Disk Access probe", () => {
  it("opens the privacy database read-only and closes it at once", () => {
    const open = vi.fn(() => 7);
    const close = vi.fn();
    expect(createFullDiskAccessProbe({ platform: "darwin", open, close })()).toBe("granted");
    expect(open).toHaveBeenCalledWith(TCC_DB_PATH, "r");
    expect(close).toHaveBeenCalledWith(7);
  });

  it.each([
    ["EPERM", "denied"],
    ["EACCES", "denied"],
    ["ENOENT", "unknown"],
  ])("%s means %s", (code, expected) => {
    expect(createFullDiskAccessProbe({ platform: "darwin", open: failing(code) })()).toBe(expected);
  });

  it("does not throw when closing fails", () => {
    const probe = createFullDiskAccessProbe({
      platform: "darwin",
      open: () => 7,
      close: failing("EBADF"),
    });
    expect(probe()).toBe("granted");
  });

  it("keeps an answer for 30 seconds", () => {
    let at = 1_000;
    const open = vi.fn(() => 7);
    const probe = createFullDiskAccessProbe({
      platform: "darwin",
      open,
      close: () => {},
      now: () => at,
    });
    probe();
    at += FULL_DISK_ACCESS_CACHE_MS - 1;
    expect(probe()).toBe("granted");
    expect(open).toHaveBeenCalledTimes(1);
    at += 1;
    probe();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("has no value off macOS and opens nothing", () => {
    const open = vi.fn(() => 7);
    expect(createFullDiskAccessProbe({ platform: "linux", open })()).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });
});
