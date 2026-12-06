import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { listPhysicalIphones } from "../../../src/services/device-drivers/ios-physical-discovery.js";

const dev = (udid: string, reality: string, platform: string, tunnel: string) => ({
  identifier: `id-${udid}`,
  hardwareProperties: { reality, platform, udid, marketingName: "iPhone 17 Pro" },
  deviceProperties: { name: `Phone ${udid}`, osVersionNumber: "26.1" },
  connectionProperties: { tunnelState: tunnel },
});

describe("listPhysicalIphones", () => {
  it("keeps physical iOS phones with their states and drops simulators", async () => {
    const doc = {
      result: {
        devices: [
          dev("A", "physical", "iOS", "connected"),
          dev("B", "physical", "iOS", "unavailable"),
          dev("SIM", "virtual", "iOS", "connected"),
          dev("WATCH", "physical", "watchOS", "connected"),
        ],
      },
    };
    let args: string[] = [];
    const phones = await listPhysicalIphones(async (a) => {
      args = a;
      await writeFile(a[a.indexOf("--json-output") + 1], JSON.stringify(doc));
    });
    expect(args.slice(0, 3)).toEqual(["devicectl", "list", "devices"]);
    expect(phones).toEqual([
      { udid: "A", name: "Phone A", model: "iPhone 17 Pro", osVersion: "26.1", state: "connected" },
      {
        udid: "B",
        name: "Phone B",
        model: "iPhone 17 Pro",
        osVersion: "26.1",
        state: "unavailable",
      },
    ]);
  });

  it("returns nothing for an empty document and propagates runner failure", async () => {
    expect(await listPhysicalIphones(async (a) => writeFile(a[a.length - 1], "{}"))).toEqual([]);
    await expect(
      listPhysicalIphones(async () => {
        throw new Error("xcrun missing");
      }),
    ).rejects.toThrow("xcrun missing");
  });
});
