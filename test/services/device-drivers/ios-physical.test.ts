import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IosPhysicalDriver } from "../../../src/services/device-drivers/ios-physical.js";
import type { IosSyslog } from "../../../src/services/device-drivers/ios-syslog.js";
import { DeviceActionError } from "../../../src/services/device-drivers/types.js";
import { WdaClient } from "../../../src/services/device-drivers/wda-client.js";
import type { WdaRunner } from "../../../src/services/device-drivers/wda-runner.js";

function pngOf(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

describe("IosPhysicalDriver", () => {
  let server: http.Server;
  let calls: { method: string; url: string; body: unknown }[];
  let client: WdaClient;
  let sessionFails = false;
  let windowWidth = 390;
  let pngWidth = 1170;
  let exitCb: ((reason: string) => void) | undefined;
  let runner: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; onExit: unknown };
  let syslog: {
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    tail: ReturnType<typeof vi.fn>;
  };

  const make = (withSyslog: boolean) =>
    new IosPhysicalDriver({
      id: "d1",
      udid: "UDID-1",
      label: "My iPhone",
      runner: runner as unknown as WdaRunner,
      client,
      syslog: withSyslog ? (syslog as unknown as IosSyslog) : undefined,
    });

  beforeEach(async () => {
    calls = [];
    sessionFails = false;
    windowWidth = 390;
    pngWidth = 1170;
    exitCb = undefined;
    runner = {
      start: vi.fn(async () => "http://127.0.0.1:1"),
      stop: vi.fn(async () => undefined),
      onExit: (cb: (reason: string) => void) => {
        exitCb = cb;
      },
    };
    syslog = { start: vi.fn(), stop: vi.fn(), tail: vi.fn(() => "line1\nline2") };
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString();
        calls.push({
          method: req.method ?? "",
          url: req.url ?? "",
          body: raw ? JSON.parse(raw) : undefined,
        });
        res.setHeader("content-type", "application/json");
        if (req.url === "/session" && sessionFails) {
          res.statusCode = 500;
          res.end(
            JSON.stringify({ value: { error: "unknown error", message: "device is locked" } }),
          );
        } else if (req.url === "/session") {
          res.end(JSON.stringify({ value: { sessionId: "s1" } }));
        } else if (req.url === "/screenshot") {
          res.end(JSON.stringify({ value: pngOf(pngWidth, 2532).toString("base64") }));
        } else if (req.url?.endsWith("/window/size")) {
          res.end(JSON.stringify({ value: { width: windowWidth, height: 844 } }));
        } else {
          res.end(JSON.stringify({ value: null }));
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    client = new WdaClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const wdaCalls = () => calls.filter((c) => c.method === "POST" && c.url !== "/session");

  it("returns screenshot bytes with the right dimensions", async () => {
    const png = await make(false).screenshot();
    expect(Buffer.from(png).readUInt32BE(16)).toBe(1170);
    expect(Buffer.from(png).readUInt32BE(20)).toBe(2532);
  });

  it("still returns the screenshot when no WDA session can be created", async () => {
    sessionFails = true;
    const png = await make(false).screenshot();
    expect(Buffer.from(png).readUInt32BE(16)).toBe(1170);
  });

  it("refuses to tap when the scale cannot be measured", async () => {
    windowWidth = 0;
    const err = await make(false)
      .tap(300, 600)
      .catch((e: unknown) => e);
    expect((err as DeviceActionError).statusCode).toBe(502);
    expect(wdaCalls()).toEqual([]);
  });

  it("names why the scale could not be measured", async () => {
    sessionFails = true;
    const err = await make(false)
      .tap(300, 600)
      .catch((e: unknown) => e);
    expect((err as DeviceActionError).message).toContain("device is locked");
  });

  it("re-measures the scale when the screenshot width changes", async () => {
    const d = make(false);
    await d.tap(390, 390);
    pngWidth = 2532;
    windowWidth = 844;
    await d.screenshot();
    await d.tap(844, 844);
    expect(wdaCalls().map((c) => c.body)).toEqual([
      { x: 130, y: 130 },
      { x: 281.3333333333333, y: 281.3333333333333 },
    ]);
  });

  it("sends a tap at screenshot pixels as points, measuring the scale itself", async () => {
    const d = make(false);
    await d.tap(300, 600);
    expect(wdaCalls()).toEqual([
      expect.objectContaining({ url: "/session/s1/wda/tap/0", body: { x: 100, y: 200 } }),
    ]);
  });

  it("sends swipe points and a duration in seconds", async () => {
    const d = make(false);
    await d.swipe(300, 600, 30, 60, 500);
    expect(wdaCalls()[0].body).toEqual({
      fromX: 100,
      fromY: 200,
      toX: 10,
      toY: 20,
      duration: 0.5,
    });
    await d.swipe(3, 6, 30, 60);
    expect(wdaCalls()[1].body).toMatchObject({ duration: 0.3 });
  });

  it("types text", async () => {
    await make(false).text("hi");
    expect(wdaCalls()[0]).toMatchObject({
      url: "/session/s1/wda/keys",
      body: { value: ["h", "i"] },
    });
  });

  it("maps home, lock and side, and refuses siri", async () => {
    const d = make(false);
    await d.button("home");
    await d.button("lock");
    await d.button("side");
    expect(wdaCalls().map((c) => c.url)).toEqual([
      "/session/s1/wda/pressButton",
      "/session/s1/wda/lock",
      "/session/s1/wda/lock",
    ]);
    expect(wdaCalls()[0].body).toEqual({ name: "home" });
    const err = await d.button("siri").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeviceActionError);
    expect((err as DeviceActionError).statusCode).toBe(400);
  });

  it("opens http(s) urls and refuses anything else before calling WDA", async () => {
    const d = make(false);
    await d.openUrl("https://example.com/");
    expect(wdaCalls()[0]).toMatchObject({
      url: "/session/s1/url",
      body: { url: "https://example.com/" },
    });
    const n = calls.length;
    await expect(d.openUrl("javascript:alert(1)")).rejects.toBeInstanceOf(DeviceActionError);
    expect(calls.length).toBe(n);
  });

  it("supports exactly the documented actions, logcat only with a syslog", () => {
    const base = ["screenshot", "tap", "swipe", "text", "button", "openurl"];
    const all = [
      "screenshot",
      "tap",
      "swipe",
      "text",
      "key",
      "button",
      "logcat",
      "clipboard",
      "openurl",
    ] as const;
    expect(all.filter((a) => make(false).supports(a))).toEqual(base);
    expect(all.filter((a) => make(true).supports(a))).toEqual(
      [...base, "logcat"].sort((a, b) => all.indexOf(a as never) - all.indexOf(b as never)),
    );
  });

  it("reads logs from the syslog, and refuses without one", async () => {
    expect(await make(true).logs({ lines: 2, filter: "x" })).toBe("line1\nline2");
    expect(syslog.tail).toHaveBeenCalledWith({ lines: 2, filter: "x" });
    await expect(make(false).logs({})).rejects.toBeInstanceOf(DeviceActionError);
  });

  it("rejects key and clipboard", async () => {
    const d = make(false);
    await expect(d.key(4)).rejects.toBeInstanceOf(DeviceActionError);
    expect(() => d.clipboard.get()).toThrow(DeviceActionError);
    await expect(d.clipboard.set("x", false)).rejects.toBeInstanceOf(DeviceActionError);
  });

  it("starts the runner then the syslog, and stops both", async () => {
    const d = make(true);
    expect(d.hasLiveControl).toBe(false);
    await d.start();
    expect(runner.start).toHaveBeenCalledWith("UDID-1");
    expect(syslog.start).toHaveBeenCalledWith("UDID-1");
    expect(runner.start.mock.invocationCallOrder[0]).toBeLessThan(
      syslog.start.mock.invocationCallOrder[0],
    );
    expect(d.isAlive).toBe(true);
    expect(d.hasLiveControl).toBe(true);
    expect(d.toInfo()).toMatchObject({ kind: "physical", serial: "UDID-1", status: "streaming" });
    await d.stop();
    expect(runner.stop).toHaveBeenCalled();
    expect(syslog.stop).toHaveBeenCalled();
    expect(d.isAlive).toBe(false);
  });

  it("stop() does not fire onExit listeners", async () => {
    const d = make(true);
    await d.start();
    const a = vi.fn();
    d.onExit(a);
    await d.stop();
    expect(a).not.toHaveBeenCalled();
  });

  it("a stop() landing during start() is not undone", async () => {
    let release: () => void = () => undefined;
    runner.start.mockImplementationOnce(
      () => new Promise<string>((r) => (release = () => r("http://127.0.0.1:1"))),
    );
    const d = make(true);
    const starting = d.start();
    await d.stop();
    release();
    await starting;
    expect(d.isAlive).toBe(false);
    expect(d.hasLiveControl).toBe(false);
    expect(d.toInfo().status).toBe("exited");
    expect(syslog.start).not.toHaveBeenCalled();
  });

  it("a start() that fails because stop() killed it stays exited", async () => {
    let fail: (e: Error) => void = () => undefined;
    runner.start.mockImplementationOnce(() => new Promise<string>((_, rej) => (fail = rej)));
    const d = make(false);
    const starting = d.start();
    await d.stop();
    fail(new Error("xcodebuild exited (signal SIGTERM)"));
    await starting;
    expect(d.toInfo()).toMatchObject({ status: "exited", error: null });
  });

  it("rejects non-finite tap/swipe numbers and a bad duration with 400", async () => {
    const d = make(false);
    for (const p of [
      d.tap(Infinity, 0),
      d.swipe(0, 0, NaN, 1),
      d.swipe(0, 0, 1, 1, "500" as unknown as number),
      d.swipe(0, 0, 1, 1, -1),
    ]) {
      const err = await p.catch((e: unknown) => e);
      expect((err as DeviceActionError).statusCode).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it("records a failed start as an error", async () => {
    runner.start.mockRejectedValueOnce(new DeviceActionError(409, "trust the profile"));
    const d = make(false);
    await expect(d.start()).rejects.toThrow("trust the profile");
    expect(d.toInfo()).toMatchObject({ status: "error", error: "trust the profile" });
  });

  it("a runner exit flips isAlive and fires each onExit listener once", async () => {
    const d = make(true);
    await d.start();
    const a = vi.fn();
    const b = vi.fn();
    d.onExit(a);
    const off = d.onExit(b);
    off();
    exitCb?.("xcodebuild exited");
    exitCb?.("again");
    expect(d.isAlive).toBe(false);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
  });

  it("has inert video and live-input surfaces", async () => {
    const d = make(false);
    expect(d.onVideoPacket(() => undefined)).toBeTypeOf("function");
    expect(d.onClipboard(() => undefined)).toBeTypeOf("function");
    await d.requestKeyframe();
    await d.input({ type: "back" });
  });
});
