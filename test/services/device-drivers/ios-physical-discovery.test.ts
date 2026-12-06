import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  listPhysicalIphones,
  parseDevicectlDevices,
} from "../../../src/services/device-drivers/ios-physical-discovery.js";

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

  it("collapses duplicate udids, preferring the reachable entry", () => {
    const doc = {
      result: {
        devices: [
          dev("A", "physical", "iOS", "unavailable"),
          dev("A", "physical", "iOS", "connected"),
        ],
      },
    };
    expect(parseDevicectlDevices(doc).map((p) => [p.udid, p.state])).toEqual([["A", "connected"]]);
  });

  it("reads the newer properties-only layout", () => {
    const doc = {
      result: {
        devices: [
          {
            identifier: "N1",
            properties: {
              hardware: { platform: "iOS", udid: "N1", marketingName: "iPhone 18" },
              device: { name: "New" },
              software: { osVersionNumber: "27.0" },
              connection: { tunnelState: "connected" },
            },
          },
          { identifier: "S", properties: { hardware: { reality: "simulated", platform: "iOS" } } },
        ],
      },
    };
    expect(parseDevicectlDevices(doc)).toEqual([
      { udid: "N1", name: "New", model: "iPhone 18", osVersion: "27.0", state: "connected" },
    ]);
  });

  it("merges hardware fields across the old and new blocks", () => {
    const doc = {
      result: {
        devices: [
          {
            hardwareProperties: { reality: "physical", udid: "U1" },
            properties: {
              hardware: { platform: "iOS", udid: "U1", marketingName: "iPhone 18" },
              connection: { tunnelState: "connected" },
            },
          },
          {
            hardwareProperties: { reality: "physical", platform: "iOS", udid: "U2" },
            properties: {
              hardware: { marketingName: "iPhone 17", productType: "iPhone18,1" },
              connection: { tunnelState: "connected" },
            },
          },
        ],
      },
    };
    expect(parseDevicectlDevices(doc).map((p) => [p.udid, p.model])).toEqual([
      ["U1", "iPhone 18"],
      ["U2", "iPhone 17"],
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
