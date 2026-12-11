import { describe, it, expect, afterEach } from "vitest";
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

  it("honours a pinned value, including a pinned null (unknown)", () => {
    resetHostBootIdForTest("pinned");
    expect(readHostBootId()).toBe("pinned");
    resetHostBootIdForTest(null);
    expect(readHostBootId()).toBeNull();
  });
});
