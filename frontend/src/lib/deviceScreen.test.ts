import { describe, it, expect } from "vitest";
import {
  deviceOpenTarget,
  orientationOf,
  parseDeviceOrientations,
  parseDevicesView,
} from "./deviceScreen.js";

describe("deviceOpenTarget (#3748)", () => {
  it.each([
    ["desktop", "portrait", false, "view"],
    ["desktop", undefined, false, "view"],
    ["tablet", "portrait", false, "view"],
    ["desktop", "landscape", false, "pane"],
    ["tablet", "landscape", false, "pane"],
    // A device that already has a pane keeps it: one stream per device.
    ["desktop", "portrait", true, "pane"],
    // The phone's navigator always shows the screen.
    ["phone", "landscape", false, "view"],
    ["phone", "portrait", true, "pane"],
  ] as const)("%s, %s, in a pane %s → %s", (tier, orientation, inPane, expected) => {
    expect(deviceOpenTarget({ tier, orientation, inPane })).toBe(expected);
  });
});

describe("orientationOf", () => {
  it("is landscape only when wider than tall", () => {
    expect(orientationOf(2400, 1080)).toBe("landscape");
    expect(orientationOf(1080, 2400)).toBe("portrait");
    expect(orientationOf(1000, 1000)).toBe("portrait");
  });
});

describe("parseDevicesView", () => {
  it("restores a device's screen", () => {
    expect(parseDevicesView({ mode: "screen", deviceId: 3 })).toEqual({
      mode: "screen",
      deviceId: 3,
    });
  });

  it.each([
    null,
    "screen",
    { mode: "screen" },
    { mode: "screen", deviceId: "3" },
    { mode: "screen", deviceId: 1.5 },
    { mode: "pair" },
    { mode: "list" },
  ])("falls back to the list for %j", (raw) => {
    expect(parseDevicesView(raw)).toEqual({ mode: "list" });
  });
});

describe("parseDeviceOrientations", () => {
  it("keeps only well-formed entries", () => {
    expect(
      parseDeviceOrientations({ 1: "portrait", 2: "landscape", 3: "sideways", x: "portrait" }),
    ).toEqual({ 1: "portrait", 2: "landscape" });
  });

  it.each([null, [], "portrait", 4])("is empty for %j", (raw) => {
    expect(parseDeviceOrientations(raw)).toEqual({});
  });
});
