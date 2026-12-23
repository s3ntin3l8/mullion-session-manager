import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import type * as ChildProcess from "node:child_process";
import type * as RemoteHostClientModule from "../../src/services/remote-host-client.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildTestAppOnPlatform, warmSqliteBinding } from "../helpers/app.js";
import { closeDb } from "../../src/db/client.js";
import { createPairedHost } from "../../src/services/host-registry.js";
import {
  DEVICE_HOSTS_CACHE_MS,
  DEVICE_HOSTS_TIMEOUT_MS,
  type DeviceHostEntry,
} from "../../src/routes/devices.js";
import { localDevicePlatforms } from "../../src/services/device-kinds.js";
import { HostRequestError } from "../../src/services/remote-host-errors.js";
import { seedMigratedDb } from "../helpers/migrated-db.js";

// GET /api/devices/hosts (#3270): which hosts could hold a device, and of what
// kind. Mocks the agent client, so no real systemd-run or network fires.
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

const kindsByHost = new Map<string, () => Promise<unknown>>();
const kindsCalls: string[] = [];
vi.mock("../../src/services/remote-host-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof RemoteHostClientModule>();
  return {
    ...actual,
    getRemoteHostClient: vi.fn((_app: unknown, hostId: string) => ({
      devices: {
        kinds: () => {
          kindsCalls.push(hostId);
          return kindsByHost.get(hostId)!();
        },
      },
    })),
  };
});

const tmpDb = path.join(os.tmpdir(), `devices-hosts-test-${process.pid}.db`);

describe("GET /api/devices/hosts", () => {
  let originalPlatform: NodeJS.Platform;
  beforeEach(async () => {
    await warmSqliteBinding();
    originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    seedMigratedDb(tmpDb);
    process.env.DATABASE_URL = `file:${tmpDb}`;
    kindsByHost.clear();
    kindsCalls.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.DEVICE_ENABLED;
    delete process.env.DEVICE_EMULATOR_PATH;
  });

  async function build() {
    process.env.DEVICE_ENABLED = "true";
    // A fully configured Linux primary, which has no reason of its own to give.
    process.env.DEVICE_EMULATOR_PATH = "/opt/android-sdk/emulator/emulator";
    return buildTestAppOnPlatform("linux");
  }
  const get = (app: Awaited<ReturnType<typeof build>>) =>
    app.inject({ method: "GET", url: "/api/devices/hosts" });

  it("lists only the primary when no agent is registered", async () => {
    const app = await build();
    const res = await get(app);
    expect(res.statusCode).toBe(200);
    const body: DeviceHostEntry[] = res.json();
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({ hostId: "local", status: "ok" });
    expect(body[0].deviceKinds).toEqual(app.deviceKinds);
    expect(body[0].platforms).toEqual(await localDevicePlatforms(app));
    expect(kindsCalls).toEqual([]);
  });

  it("adds an agent that reports its kinds and platforms", async () => {
    const app = await build();
    const host = {
      id: createPairedHost(app, {
        hostname: "Mac mini",
        name: "Mac mini",
      }).hostId,
    };
    kindsByHost.set(host.id, async () => ({
      deviceKinds: ["physical"],
      platforms: ["android", "ios"],
    }));
    const body: DeviceHostEntry[] = (await get(app)).json();
    expect(body[1]).toEqual({
      hostId: host.id,
      name: "Mac mini",
      status: "ok",
      deviceKinds: ["physical"],
      platforms: ["android", "ios"],
    });
  });

  it("copies empty platforms when an agent reports no supported platforms", async () => {
    const app = await build();
    const host = {
      id: createPairedHost(app, {
        hostname: "Headless agent",
        name: "Headless agent",
      }).hostId,
    };
    kindsByHost.set(host.id, async () => ({ deviceKinds: [], platforms: [] }));
    const body: DeviceHostEntry[] = (await get(app)).json();
    expect(body[1]).toEqual({
      hostId: host.id,
      name: "Headless agent",
      status: "ok",
      deviceKinds: [],
      platforms: [],
    });
  });

  it("passes a remote Mac's reason for offering no iOS through (#3510)", async () => {
    const app = await build();
    const host = {
      id: createPairedHost(app, { hostname: "Macbook", name: "Macbook" }).hostId,
    };
    kindsByHost.set(host.id, async () => ({
      deviceKinds: [],
      platforms: [],
      unavailable: { ios: "Device panel is disabled — set DEVICE_ENABLED=true." },
    }));
    const body: DeviceHostEntry[] = (await get(app)).json();
    expect(body[1]).toEqual({
      hostId: host.id,
      name: "Macbook",
      status: "ok",
      deviceKinds: [],
      platforms: [],
      unavailable: { ios: "Device panel is disabled — set DEVICE_ENABLED=true." },
    });
  });

  it("passes a remote host's reason for offering no Android through", async () => {
    const app = await build();
    const host = {
      id: createPairedHost(app, { hostname: "desktop", name: "desktop" }).hostId,
    };
    const unavailable = {
      android: "Android devices are not supported on Windows hosts yet.",
      androidShort: "not supported on Windows",
    };
    kindsByHost.set(host.id, async () => ({ deviceKinds: [], platforms: [], unavailable }));
    const body: DeviceHostEntry[] = (await get(app)).json();
    expect(body[1]).toEqual({
      hostId: host.id,
      name: "desktop",
      status: "ok",
      deviceKinds: [],
      platforms: [],
      unavailable,
    });
  });

  it("sends no reason for an older agent that reports none, nor for a Linux primary", async () => {
    const app = await build();
    const host = {
      id: createPairedHost(app, { hostname: "Old Mac", name: "Old Mac" }).hostId,
    };
    kindsByHost.set(host.id, async () => ({ deviceKinds: ["physical"], platforms: ["android"] }));
    const body: DeviceHostEntry[] = (await get(app)).json();
    expect(body[0]).not.toHaveProperty("unavailable");
    expect(body[1]).not.toHaveProperty("unavailable");
  });

  it("marks an agent that predates the route (404) unsupported", async () => {
    const app = await build();
    const host = {
      id: createPairedHost(app, { hostname: "Old", name: "Old" }).hostId,
    };
    kindsByHost.set(host.id, async () => null);
    const body: DeviceHostEntry[] = (await get(app)).json();
    expect(body[1]).toMatchObject({
      hostId: host.id,
      status: "unsupported",
      deviceKinds: [],
      platforms: [],
    });
  });

  it("marks a down agent unreachable and still answers 200", async () => {
    const app = await build();
    const down = {
      id: createPairedHost(app, { hostname: "Down", name: "Down" }).hostId,
    };
    const up = {
      id: createPairedHost(app, { hostname: "Up", name: "Up" }).hostId,
    };
    kindsByHost.set(down.id, async () => {
      throw new HostRequestError("down", 503, "");
    });
    kindsByHost.set(up.id, async () => ({ deviceKinds: ["emulator"], platforms: ["android"] }));
    const res = await get(app);
    expect(res.statusCode).toBe(200);
    const byId = Object.fromEntries((res.json() as DeviceHostEntry[]).map((e) => [e.hostId, e]));
    expect(byId[down.id]).toMatchObject({ status: "unreachable", deviceKinds: [] });
    expect(byId[up.id]).toMatchObject({ status: "ok", deviceKinds: ["emulator"] });
  });

  it("gives up on a hung agent after 5 s", async () => {
    const app = await build();
    const host = {
      id: createPairedHost(app, { hostname: "Slow", name: "Slow" }).hostId,
    };
    kindsByHost.set(host.id, () => new Promise(() => {}));
    vi.useFakeTimers();
    const pending = get(app);
    await vi.advanceTimersByTimeAsync(DEVICE_HOSTS_TIMEOUT_MS);
    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(res.json()[1]).toMatchObject({ status: "unreachable" });
  });

  it("serves a second call within 10 s from the cache, then asks again", async () => {
    const app = await build();
    const host = {
      id: createPairedHost(app, { hostname: "Agent", name: "Agent" }).hostId,
    };
    kindsByHost.set(host.id, async () => ({ deviceKinds: ["emulator"], platforms: ["android"] }));
    vi.useFakeTimers();
    await get(app);
    await vi.advanceTimersByTimeAsync(DEVICE_HOSTS_CACHE_MS - 1_000);
    await get(app);
    expect(kindsCalls).toEqual([host.id]);
    await vi.advanceTimersByTimeAsync(1_500);
    await get(app);
    expect(kindsCalls).toEqual([host.id, host.id]);
  });
});
