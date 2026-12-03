import { describe, it, expect } from "vitest";
import type { FastifyInstance } from "fastify";
import { LocalAvdHost } from "../../src/services/avd-host.js";
import { DEMO_AVDS } from "../../src/services/demo-fixtures.js";

// The demo keeps the device panel off and has no Android SDK, so its local
// host lists fixed AVD names (#3749); a real host still refuses without one.
describe("LocalAvdHost.listAvds", () => {
  const host = (demo: boolean) =>
    new LocalAvdHost({
      config: { MULLION_DEMO: demo, DEVICE_AVDMANAGER_PATH: "" },
      deviceEmulatorEnabled: false,
      deviceEmulatorUnavailableMessage: "Emulators are off.",
    } as unknown as FastifyInstance);

  it("answers the demo's fixed AVDs without the emulator feature or an SDK", async () => {
    await expect(host(true).listAvds()).resolves.toEqual(DEMO_AVDS);
  });

  it("still refuses outside the demo when emulators are off", async () => {
    await expect(host(false).listAvds()).rejects.toThrow("Emulators are off.");
  });
});
