import { describe, it, expect, afterEach, vi } from "vitest";
import {
  BOOT_ID_PATH,
  readHostBootId,
  resetHostBootIdForTest,
} from "../../src/services/host-boot-id.js";
import fs from "node:fs";

describe("readHostBootId", () => {
  afterEach(() => resetHostBootIdForTest(undefined));

  it("reads the kernel's boot id on Linux, and the same value again", () => {
    if (!fs.existsSync(BOOT_ID_PATH)) return;
    const first = readHostBootId();
    expect(first).toBe(fs.readFileSync(BOOT_ID_PATH, "utf8").trim());
    expect(readHostBootId()).toBe(first);
  });

  const UUID = "EEEF1A6B-228F-4CB6-8F22-4084022DA947";

  it("asks sysctl by absolute path, with a short timeout, on macOS", () => {
    const run = vi.fn(() => `${UUID}\n`);
    expect(readHostBootId({ platform: "darwin", run })).toBe(UUID);
    expect(run).toHaveBeenCalledWith("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], 2000);
  });

  it.each<[string, NodeJS.Platform, () => string]>([
    ["sysctl prints something that is no UUID", "darwin", () => "{ sec = 1, usec = 2 }"],
    ["sysctl prints nothing", "darwin", () => ""],
    [
      "sysctl fails",
      "darwin",
      () => {
        throw new Error("unknown oid");
      },
    ],
    [
      "sysctl times out",
      "darwin",
      () => {
        throw Object.assign(new Error("spawnSync sysctl ETIMEDOUT"), { code: "ETIMEDOUT" });
      },
    ],
    ["the platform is unknown", "win32", () => UUID],
  ])("is null, and stays null, when %s", (_title, platform, run) => {
    expect(readHostBootId({ platform, run })).toBeNull();
    expect(readHostBootId({ platform: "darwin", run: () => UUID })).toBeNull();
  });

  it.runIf(process.platform === "darwin")("reads a real Mac's boot session UUID", () => {
    const first = readHostBootId();
    expect(first).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
    resetHostBootIdForTest(undefined);
    expect(readHostBootId()).toBe(first);
  });

  it("honours a pinned value, including a pinned null (unknown)", () => {
    resetHostBootIdForTest("pinned");
    expect(readHostBootId()).toBe("pinned");
    resetHostBootIdForTest(null);
    expect(readHostBootId()).toBeNull();
  });
});
