import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
// Mock setup mirrors test/routes/devices-discovery.test.ts's (the `vi.mock`
// calls must come before any import that could load "node-pty" or
// "node:child_process"), including the bonjour-service stub so no real mDNS
// socket ever binds.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import type * as ChildProcess from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildTestAppOnPlatform, warmSqliteBinding } from "../helpers/app.js";
import { closeDb } from "../../src/db/client.js";
import type { DeviceDiscoveryService } from "../../src/services/device-discovery.js";
import { QR_PAIRING_TTL_MS } from "../../src/services/device-qr-pairing.js";
import { getDeviceHost } from "../../src/services/device-host.js";
import { seedHost } from "../helpers/hosts.js";

vi.mock("bonjour-service", () => ({
  default: function BonjourStub() {
    return {
      find: () => ({ on: () => undefined, stop: () => undefined }),
      destroy: () => undefined,
    };
  },
}));

const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

const tmpDb = path.join(os.tmpdir(), `devices-qr-pairing-test-${process.pid}.db`);

type App = Awaited<ReturnType<typeof buildTestAppOnPlatform>>;

describe("QR pairing routes (#3745)", () => {
  let originalPlatform: NodeJS.Platform;
  let app: App | undefined;
  beforeEach(async () => {
    await warmSqliteBinding();
    originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.DEVICE_ENABLED = "true";
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
    closeDb();
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    delete process.env.DEVICE_ENABLED;
    delete process.env.DEVICE_DISCOVERY_ENABLED;
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${tmpDb}${suffix}`, { force: true });
  });

  const build = async () => {
    app = await buildTestAppOnPlatform("linux");
    return app;
  };

  /** A phone advertising a pairing service under `instance`, as one that
   * scanned a QR code does (and, optionally, its connect service). */
  function advertise(
    a: App,
    instance: string,
    opts: { host?: string; ip?: string; connect?: boolean } = {},
  ): void {
    const discovery = a.deviceDiscovery as DeviceDiscoveryService;
    const host = opts.host ?? "Android-7.local";
    const addresses = [opts.ip ?? "192.168.1.50"];
    discovery.__debugHandleServiceForTest("_adb-tls-pairing._tcp", {
      name: instance,
      type: "_adb-tls-pairing._tcp",
      fqdn: `${instance}._adb-tls-pairing._tcp.local`,
      host,
      addresses,
      port: 41234,
    });
    if (opts.connect) advertiseConnect(a, { host, addresses });
  }

  function advertiseConnect(a: App, opts: { host?: string; addresses?: string[] } = {}): void {
    (a.deviceDiscovery as DeviceDiscoveryService).__debugHandleServiceForTest(
      "_adb-tls-connect._tcp",
      {
        name: "adb-35161FDH2002EY-abc123",
        type: "_adb-tls-connect._tcp",
        fqdn: "adb-35161FDH2002EY-abc123._adb-tls-connect._tcp.local",
        host: opts.host ?? "Android-7.local",
        addresses: opts.addresses ?? ["192.168.1.50"],
        port: 37251,
        txt: { model: "Pixel 7a" },
      },
    );
  }

  async function start(a: App, body: Record<string, unknown> = {}) {
    const res = await a.inject({ method: "POST", url: "/api/devices/qr-pairing", payload: body });
    return res;
  }

  function parsePayload(qrPayload: string): { service: string; password: string } {
    const match = /^WIFI:T:ADB;S:([^;]+);P:([^;]+);;$/.exec(qrPayload);
    expect(match).not.toBeNull();
    return { service: match![1], password: match![2] };
  }

  const status = (a: App, id: string) =>
    a.inject({ method: "GET", url: `/api/devices/qr-pairing/${id}` });

  async function waitForState(a: App, id: string, state: string) {
    let last: { state?: string } = {};
    await vi.waitFor(
      async () => {
        last = (await status(a, id)).json();
        expect(last.state).toBe(state);
      },
      { timeout: 4000, interval: 50 },
    );
    return last as Record<string, unknown>;
  }

  it("starts a session: a fresh service name and password in the payload, the code as a matrix", async () => {
    const a = await build();
    const res = await start(a);
    expect(res.statusCode).toBe(201);
    const body = res.json();
    const { service, password } = parsePayload(body.qrPayload);
    expect(service).toMatch(/^mullion-[a-z0-9]{10}$/);
    expect(password).toMatch(/^[A-Za-z0-9]{10}$/);
    expect(body.qrMatrix.length).toBeGreaterThan(20);
    expect(body.qrMatrix.every((row: string) => /^[01]+$/.test(row))).toBe(true);
    expect(Date.parse(body.expiresAt) - Date.now()).toBeGreaterThan(QR_PAIRING_TTL_MS - 5000);
    // Two sessions never share a code.
    const other = parsePayload((await start(a)).json().qrPayload);
    expect(other.service).not.toBe(service);
    expect(other.password).not.toBe(password);
  });

  it("pairs the phone advertising the session's service name with its password, then connects it", async () => {
    const a = await build();
    const pair = vi.spyOn(a.device, "pair").mockResolvedValue(undefined);
    const getOrCreate = vi.spyOn(a.device, "getOrCreate").mockResolvedValue({ id: "0" } as never);
    const { sessionId, qrPayload } = (await start(a)).json();
    const { service, password } = parsePayload(qrPayload);

    advertise(a, service, { connect: true });
    const done = await waitForState(a, sessionId, "connected");

    expect(pair).toHaveBeenCalledTimes(1);
    expect(pair).toHaveBeenCalledWith("192.168.1.50:41234", password);
    expect(getOrCreate).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "physical", serial: "192.168.1.50:37251" }),
    );
    expect(done).toMatchObject({
      deviceName: "Pixel 7a",
      device: { kind: "physical", serial: "192.168.1.50:37251", name: "Pixel 7a" },
    });
    // The password is nowhere in what the session reports.
    expect(JSON.stringify(done)).not.toContain(password);
  });

  it("waits for a connect address the phone advertises only after the pair", async () => {
    const a = await build();
    vi.spyOn(a.device, "pair").mockResolvedValue(undefined);
    const getOrCreate = vi.spyOn(a.device, "getOrCreate").mockResolvedValue({ id: "0" } as never);
    const { sessionId, qrPayload } = (await start(a)).json();
    advertise(a, parsePayload(qrPayload).service);
    await waitForState(a, sessionId, "pairing");
    expect(getOrCreate).not.toHaveBeenCalled();

    advertiseConnect(a);
    await waitForState(a, sessionId, "connected");
    expect(getOrCreate).toHaveBeenCalledTimes(1);
  });

  it("ignores a phone advertising another service name", async () => {
    const a = await build();
    const pair = vi.spyOn(a.device, "pair").mockResolvedValue(undefined);
    const { sessionId } = (await start(a)).json();
    advertise(a, "mullion-someoneelse", { connect: true });
    advertise(a, "adb-pairing-code-screen", { host: "Other.local", ip: "192.168.1.60" });
    for (let i = 0; i < 3; i++) {
      expect((await status(a, sessionId)).json().state).toBe("waiting");
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(pair).not.toHaveBeenCalled();
  });

  it("expires, and an expired session no longer matches", async () => {
    const a = await build();
    const pair = vi.spyOn(a.device, "pair").mockResolvedValue(undefined);
    const { sessionId, qrPayload } = (await start(a)).json();
    const later = Date.now() + QR_PAIRING_TTL_MS + 1000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect((await status(a, sessionId)).json().state).toBe("expired");

    advertise(a, parsePayload(qrPayload).service, { connect: true });
    expect((await status(a, sessionId)).json().state).toBe("expired");
    expect(pair).not.toHaveBeenCalled();
  });

  it("reports a failed pair with the host's message, never the password", async () => {
    const a = await build();
    const { sessionId, qrPayload } = (await start(a)).json();
    const { service, password } = parsePayload(qrPayload);
    vi.spyOn(a.device, "pair").mockRejectedValue(
      new Error(`adb: failed to pair (password ${password} rejected)`),
    );
    advertise(a, service, { connect: true });
    const failed = await waitForState(a, sessionId, "failed");
    expect(failed.error).toContain("failed to pair");
    expect(JSON.stringify(failed)).not.toContain(password);
  });

  it("fails without a row when another active row owns the phone's address", async () => {
    const a = await build();
    vi.spyOn(a.device, "pair").mockResolvedValue(undefined);
    vi.spyOn(a.device, "getOrCreate").mockResolvedValue({ id: "0" } as never);
    const created = await a.inject({
      method: "POST",
      url: "/api/devices/pair-and-connect",
      payload: {
        pairingAddress: "192.168.1.50:41234",
        connectAddress: "192.168.1.50:37251",
        pairingCode: "123456",
      },
    });
    expect(created.statusCode).toBe(201);
    const { sessionId, qrPayload } = (await start(a)).json();
    advertise(a, parsePayload(qrPayload).service, { connect: true });
    const failed = await waitForState(a, sessionId, "failed");
    expect(failed.error).toMatch(/already active/);
    const rows = (await a.inject({ method: "GET", url: "/api/devices" })).json();
    expect(rows).toHaveLength(1);
  });

  it("DELETE cancels a session; it is gone afterwards", async () => {
    const a = await build();
    const pair = vi.spyOn(a.device, "pair").mockResolvedValue(undefined);
    const { sessionId, qrPayload } = (await start(a)).json();
    const del = await a.inject({ method: "DELETE", url: `/api/devices/qr-pairing/${sessionId}` });
    expect(del.statusCode).toBe(204);
    advertise(a, parsePayload(qrPayload).service, { connect: true });
    expect((await status(a, sessionId)).statusCode).toBe(404);
    expect(
      (await a.inject({ method: "DELETE", url: `/api/devices/qr-pairing/${sessionId}` }))
        .statusCode,
    ).toBe(404);
    expect(pair).not.toHaveBeenCalled();
  });

  it("refuses to start when phone discovery is off on the host", async () => {
    process.env.DEVICE_DISCOVERY_ENABLED = "false";
    const a = await build();
    const res = await start(a);
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/phone discovery/);
  });

  it("refuses an unknown host", async () => {
    const a = await build();
    const res = await start(a, { hostId: "no-such-host" });
    expect(res.statusCode).toBe(400);
  });

  it("caps the sessions running at once", async () => {
    const a = await build();
    const codes: number[] = [];
    for (let i = 0; i < 9; i++) codes.push((await start(a)).statusCode);
    expect(codes.slice(0, 8).every((c) => c === 201)).toBe(true);
    expect(codes[8]).toBe(409);
  });

  describe("on an agent host", () => {
    async function agent() {
      const a = await build();
      const host = await seedHost(a, { name: "lab", token: "t" });
      // The agent's device host class, reached through an instance.
      const proto = Object.getPrototypeOf(getDeviceHost(a, host.id)) as Record<string, unknown>;
      return { a, hostId: host.id, proto };
    }

    it("refuses an agent that does not report QR pairing (off, or predates it)", async () => {
      const { a, hostId, proto } = await agent();
      vi.spyOn(proto as never, "kinds" as never).mockResolvedValue({
        deviceKinds: ["physical"],
        platforms: ["android"],
      } as never);
      const res = await start(a, { hostId });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(/cannot pair by QR code/);
    });

    it("answers 503 when the agent does not answer", async () => {
      const { a, hostId } = await agent();
      const res = await start(a, { hostId });
      expect(res.statusCode).toBeGreaterThanOrEqual(500);
    });

    it("pairs through the agent with the session's password, from the agent's snapshot", async () => {
      const { a, hostId, proto } = await agent();
      vi.spyOn(proto as never, "kinds" as never).mockResolvedValue({
        deviceKinds: ["physical"],
        platforms: ["android"],
        qrPairing: true,
      } as never);
      const { sessionId, qrPayload } = (await start(a, { hostId })).json();
      const { service, password } = parsePayload(qrPayload);
      vi.spyOn(proto as never, "discovered" as never).mockResolvedValue([
        {
          id: "Android-9.local",
          name: service,
          host: "10.0.0.9",
          pairingAddress: "10.0.0.9:40001",
          connectAddress: "10.0.0.9:40002",
          pairingServiceName: service,
          model: "Pixel 9",
          discoveredAt: new Date().toISOString(),
        },
      ] as never);
      const pair = vi.spyOn(proto as never, "pair" as never).mockResolvedValue(undefined as never);
      vi.spyOn(proto as never, "getOrCreate" as never).mockResolvedValue({
        info: undefined,
      } as never);
      const done = await waitForState(a, sessionId, "connected");
      expect(pair).toHaveBeenCalledWith("10.0.0.9:40001", password);
      expect(done.device).toMatchObject({ hostId, serial: "10.0.0.9:40002", name: "Pixel 9" });
    });
  });
});
