// #4984 — twelve settings became fixed values. An env file or a stored
// settings blob that still names them must start the app, without a warning.
import { describe, it, expect, afterAll, vi } from "vitest";
import { buildTestApp } from "../helpers/app.js";
import { closeDb } from "../../src/db/client.js";
import { settings as settingsTable } from "../../src/db/schema.js";
import { browserStream } from "../../src/services/browser-attach.js";

const OLD_ENV = {
  GITHUB_POLL_INTERVAL_ACTIVE: "1",
  GITHUB_POLL_INTERVAL_QUIET: "2",
  GITHUB_POLL_INTERVAL_QUIET_WEBHOOK: "3",
  GITHUB_POLL_STALE_THRESHOLD: "4",
  HOST_HEARTBEAT_INTERVAL_SECONDS: "not a number",
  BROWSER_FRAMERATE: "25",
  BROWSER_MAX_INSTANCES: "9",
  DEVICE_DISCOVERY_ENABLED: "not a boolean",
  DEVICE_EMULATOR_HEADLESS: "false",
};

const OLD_BLOB = {
  github: {
    pollActiveSeconds: 5,
    pollQuietSeconds: 5,
    pollQuietWebhookSeconds: 5,
    pollStaleThresholdSeconds: 30,
  },
  hosts: { heartbeatSeconds: 7, staleAfterDays: 12 },
  browser: { framerate: 30, maxInstances: 32 },
  devices: { discoveryEnabled: "off", emulatorHeadless: "off" },
  sessions: { reconcileIntervalSeconds: 5, staleErrorSeconds: 30, staleBusySeconds: 30 },
};

describe("retired setting names", () => {
  afterAll(() => {
    for (const key of Object.keys(OLD_ENV)) delete process.env[key];
    closeDb();
  });

  it("are ignored at start-up and in a PATCH from an older tab", async () => {
    Object.assign(process.env, OLD_ENV);
    const first = await buildTestApp();
    first.db
      .insert(settingsTable)
      .values({ id: 1, data: JSON.stringify(OLD_BLOB) })
      .run();
    await first.close();

    const app = await buildTestApp();
    const warn = vi.spyOn(app.log, "warn");
    await app.ready();

    expect(app.githubActivityTracker?.quietInterval).toBe(60_000);
    expect(browserStream.framerate).toBe(10);
    const patched = await app.inject({ method: "PATCH", url: "/api/settings", payload: OLD_BLOB });
    expect(patched.statusCode).toBe(200);
    const body = patched.json();
    expect(body.hosts.staleAfterDays).toBe(12);
    expect(body).not.toHaveProperty("github");
    for (const [group, values] of Object.entries(OLD_BLOB)) {
      for (const key of Object.keys(values)) {
        if (key !== "staleAfterDays") expect(body[group] ?? {}).not.toHaveProperty(key);
      }
    }
    expect(warn).not.toHaveBeenCalled();
  });
});
