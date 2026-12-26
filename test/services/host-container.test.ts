import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as HostContainerModule from "../../src/services/host-container.js";

// test/setup.ts pins this off for every other suite.
vi.unmock("../../src/services/host-container.js");

describe("inLinuxContainer", () => {
  const platform = process.platform;
  const setPlatform = (value: NodeJS.Platform) =>
    Object.defineProperty(process, "platform", { value, configurable: true });

  afterEach(() => {
    setPlatform(platform);
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function load(marker: string | null): Promise<typeof HostContainerModule> {
    vi.resetModules();
    vi.spyOn(fs, "existsSync").mockImplementation((path) => path === marker);
    return import("../../src/services/host-container.js");
  }

  it.each(["/run/systemd/container", "/.dockerenv"])("recognises %s on Linux", async (marker) => {
    const { inLinuxContainer } = await load(marker);
    setPlatform("linux");
    expect(inLinuxContainer()).toBe(true);
    setPlatform("darwin");
    expect(inLinuxContainer()).toBe(false);
  });

  it("is false on Linux without a marker", async () => {
    const { inLinuxContainer } = await load(null);
    setPlatform("linux");
    expect(inLinuxContainer()).toBe(false);
  });
});
