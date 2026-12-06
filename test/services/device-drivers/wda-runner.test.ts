import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeviceActionError } from "../../../src/services/device-drivers/types.js";
import { WdaRunner, type WdaProcess } from "../../../src/services/device-drivers/wda-runner.js";

class FakeProc extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn((_s?: NodeJS.Signals) => {
    this.emit("exit", null, "SIGTERM");
  });
}

describe("WdaRunner", () => {
  let stub: http.Server;
  let stubPort: number;
  let statusAnswers = true;
  const connect = vi.fn(async (_udid: string, _port: number) => net.connect(stubPort, "127.0.0.1"));
  let proc: FakeProc;
  const spawner = vi.fn((_c: string, _a: string[]) => proc as unknown as WdaProcess);

  const runner = (extra: Partial<ConstructorParameters<typeof WdaRunner>[0]> = {}) =>
    new WdaRunner({
      xctestrun: "/x/WDA.xctestrun",
      spawner,
      connect,
      pollIntervalMs: 10,
      startTimeoutMs: 2000,
      ...extra,
    });

  beforeEach(async () => {
    statusAnswers = true;
    proc = new FakeProc();
    spawner.mockClear();
    connect.mockReset();
    connect.mockImplementation(async () => net.connect(stubPort, "127.0.0.1"));
    stub = http.createServer((req, res) => {
      if (req.url === "/status" && statusAnswers) {
        res.setHeader("content-type", "application/json");
        res.end('{"value":{"ready":true}}');
      } else {
        req.socket.destroy();
      }
    });
    await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
    stubPort = (stub.address() as net.AddressInfo).port;
  });

  afterEach(async () => {
    stub.closeAllConnections();
    await new Promise<void>((r) => stub.close(() => r()));
  });

  it("spawns xcodebuild with an argv array and resolves once /status answers", async () => {
    const r = runner();
    const p = r.start("UDID-1");
    proc.stdout.write("Test Suite 'All tests' started\nServerURLHere->http://x:8100<-\n");
    const url = await p;
    expect(spawner).toHaveBeenCalledWith("xcodebuild", [
      "test-without-building",
      "-xctestrun",
      "/x/WDA.xctestrun",
      "-destination",
      "id=UDID-1",
    ]);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(connect).toHaveBeenCalledWith("UDID-1", 8100);
    await r.stop();
  });

  it("stop kills the process and closes the listener", async () => {
    const r = runner();
    const url = await r.start("U");
    const port = Number(new URL(url).port);
    await r.stop();
    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
    await expect(
      new Promise((res, rej) => {
        const s = net.connect(port, "127.0.0.1", () => res(true));
        s.on("error", rej);
      }),
    ).rejects.toThrow();
  });

  it("ignores the late exit of a previous run after a restart", async () => {
    const first = new FakeProc();
    first.kill = vi.fn(() => {
      setTimeout(() => first.emit("exit", null, "SIGTERM"), 120);
    });
    proc = first;
    const r = runner({ stopGraceMs: 20 });
    const onExit = vi.fn();
    r.onExit(onExit);
    await r.start("U");
    await r.stop();
    const second = new FakeProc();
    proc = second;
    const url = await r.start("U");
    await new Promise((res) => setTimeout(res, 200));
    expect(onExit).not.toHaveBeenCalled();
    expect(second.kill).not.toHaveBeenCalled();
    expect(r.baseUrl).toBe(url);
    await r.stop();
  });

  it("stop escalates to SIGKILL when SIGTERM is ignored", async () => {
    proc.kill = vi.fn((s?: NodeJS.Signals) => {
      if (s === "SIGKILL") proc.emit("exit", null, "SIGKILL");
    });
    const r = runner({ stopGraceMs: 20 });
    await r.start("U");
    await r.stop();
    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
    expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("includes the last tunnel error in the timeout message", async () => {
    statusAnswers = false;
    const r = runner({ startTimeoutMs: 100 });
    connect.mockRejectedValue(new Error("usbmuxd has no USB device matching udid U"));
    const err = (await r.start("U").catch((e: unknown) => e)) as DeviceActionError;
    expect(err.message).toMatch(/last tunnel error: usbmuxd has no USB device/);
  });

  it("reports an unexpected xcodebuild exit to onExit listeners", async () => {
    const r = runner();
    await r.start("U");
    const seen = vi.fn();
    r.onExit(seen);
    proc.emit("exit", 65, null);
    expect(seen).toHaveBeenCalledWith(expect.stringContaining("code 65"));
    await r.stop();
  });

  it("does not call onExit for an explicit stop", async () => {
    const r = runner();
    await r.start("U");
    const seen = vi.fn();
    r.onExit(seen);
    await r.stop();
    expect(seen).not.toHaveBeenCalled();
  });

  const cases: [string, string, RegExp][] = [
    ["untrusted profile", "error: invalid code signature, inode...", /VPN & Device Management/],
    [
      "untrusted profile (trust)",
      "profile has not been explicitly trusted by the user",
      /trust the profile/,
    ],
    ["Developer Mode", "Developer Mode is disabled on 'iPhone'", /Developer Mode/],
    [
      "UI Automation",
      "UI Automation is disabled on this device",
      /Settings → Developer → Enable UI Automation/,
    ],
    ["locked", "The device is locked.", /locked/],
  ];
  it.each(cases)("rejects a human-needed failure: %s", async (_n, line, step) => {
    statusAnswers = false;
    const r = runner();
    const p = r.start("U");
    const caught = p.catch((e: unknown) => e);
    proc.stderr.write(`${line}\n`);
    const err = (await caught) as DeviceActionError;
    expect(err).toBeInstanceOf(DeviceActionError);
    expect(err.statusCode).toBe(409);
    expect(err.message).toMatch(step);
    expect(proc.kill).toHaveBeenCalled();
  });

  it("rejects at the bound when /status never answers", async () => {
    statusAnswers = false;
    const r = runner({ startTimeoutMs: 150 });
    const err = (await r.start("U").catch((e: unknown) => e)) as DeviceActionError;
    expect(err).toBeInstanceOf(DeviceActionError);
    expect(err.message).toMatch(/did not answer \/status/);
    expect(proc.kill).toHaveBeenCalled();
  });

  it("rejects when xcodebuild exits before /status answers", async () => {
    statusAnswers = false;
    const r = runner();
    const caught = r.start("U").catch((e: unknown) => e);
    proc.stdout.write("something odd\n");
    proc.emit("exit", 70, null);
    const err = (await caught) as DeviceActionError;
    expect(err.message).toMatch(/xcodebuild exited.*something odd/s);
  });

  it("rejects without spawning when no xctestrun is configured", async () => {
    const r = runner({ xctestrun: "" });
    await expect(r.start("U")).rejects.toMatchObject({ statusCode: 409 });
    expect(spawner).not.toHaveBeenCalled();
  });
});
