import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" — see mock-pty.ts's header comment.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import type * as ChildProcess from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildTestAppOnPlatform, warmSqliteBinding } from "../helpers/app.js";
import { closeDb } from "../../src/db/client.js";
import { listAvds } from "../../src/services/avd-manager.js";
import { seedMigratedDb } from "../helpers/migrated-db.js";

const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});
vi.mock("../../src/services/avd-manager.js", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, listAvds: vi.fn() };
});

const tmpDb = path.join(os.tmpdir(), `devices-avd-validation-test-${process.pid}.db`);

describe("POST /api/devices AVD validation (#3968)", () => {
  beforeEach(async () => {
    await warmSqliteBinding();
    seedMigratedDb(tmpDb);
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.DEVICE_ENABLED = "true";
    process.env.DEVICE_AVDMANAGER_PATH = "/opt/sdk/avdmanager";
    vi.mocked(listAvds).mockReset().mockResolvedValue(["dev35"]);
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.DEVICE_ENABLED;
    delete process.env.DEVICE_AVDMANAGER_PATH;
  });

  it("rejects a leading-dash avdName on any host before host lookup", async () => {
    const app = await buildTestAppOnPlatform("linux");
    for (const avdName of ["--platform ios --sim 9C248150", "-foo"]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/devices",
        payload: { avdName, hostId: "nonexistent-host" },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toContain("is not a CLI flag");
      expect(res.json().message).not.toContain("Unknown host");
    }
    expect(vi.mocked(listAvds)).not.toHaveBeenCalled();
  });

  it("on local host rejects an avdName not in local AVD listing", async () => {
    vi.mocked(listAvds).mockResolvedValueOnce(["pixel_7"]);
    const app = await buildTestAppOnPlatform("linux");
    const res = await app.inject({
      method: "POST",
      url: "/api/devices",
      payload: { avdName: "bogus_avd" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toContain('AVD "bogus_avd" was not found on host local');
  });

  it("on local host returns 400 with context when local AVD listing fails", async () => {
    delete process.env.DEVICE_AVDMANAGER_PATH;
    const app = await buildTestAppOnPlatform("linux");
    const res = await app.inject({
      method: "POST",
      url: "/api/devices",
      payload: { avdName: "dev35" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toContain('Cannot check AVD "dev35" on host local');
    expect(res.json().message).toContain("DEVICE_AVDMANAGER_PATH is not configured");
  });
});
