import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DeviceActionError } from "../../../src/services/device-drivers/types.js";
import { WdaClient } from "../../../src/services/device-drivers/wda-client.js";

interface Call {
  method: string;
  url: string;
  body: unknown;
}

describe("WdaClient", () => {
  let server: http.Server;
  let client: WdaClient;
  let calls: Call[];
  let sessionCounter: number;
  let invalidSessions: Set<string>;
  let malformedSize = false;
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

  beforeEach(async () => {
    calls = [];
    sessionCounter = 0;
    invalidSessions = new Set();
    malformedSize = false;
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString();
        const body = raw ? JSON.parse(raw) : undefined;
        calls.push({ method: req.method ?? "", url: req.url ?? "", body });
        res.setHeader("content-type", "application/json");
        const send = (status: number, json: unknown) => {
          res.statusCode = status;
          res.end(JSON.stringify(json));
        };
        if (req.method === "POST" && req.url === "/session") {
          return send(200, { value: { sessionId: `s${++sessionCounter}`, capabilities: {} } });
        }
        if (req.url === "/screenshot") return send(200, { value: png.toString("base64") });
        const m = /^\/session\/([^/]+)\//.exec(req.url ?? "");
        if (m && invalidSessions.has(m[1])) {
          return send(404, { value: { error: "invalid session id", message: "gone" } });
        }
        if (req.url?.endsWith("/window/size"))
          return send(200, {
            value: malformedSize ? { width: "390" } : { width: 390, height: 844 },
          });
        send(200, { value: null });
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    client = new WdaClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("createSession POSTs /session", async () => {
    expect(await client.createSession()).toBe("s1");
    expect(calls).toEqual([{ method: "POST", url: "/session", body: { capabilities: {} } }]);
  });

  it("screenshot GETs /screenshot and decodes base64", async () => {
    const bytes = await client.screenshot();
    expect(Buffer.from(bytes)).toEqual(png);
    expect(calls).toEqual([{ method: "GET", url: "/screenshot", body: undefined }]);
  });

  it("uses the current runner URL and reports when the tunnel is down", async () => {
    let url: string | undefined;
    const client = new WdaClient(() => url);
    await expect(client.screenshot()).rejects.toMatchObject({ statusCode: 409 });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect(Buffer.from(await client.screenshot())).toEqual(png);
    url = undefined;
    await expect(client.screenshot()).rejects.toMatchObject({ statusCode: 409 });
  });

  it("windowSize GETs the session window size", async () => {
    expect(await client.windowSize()).toEqual({ width: 390, height: 844 });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["POST", "/session"],
      ["GET", "/session/s1/window/size"],
    ]);
  });

  it("tap, drag, typeText, pressButton and openUrl hit the right routes", async () => {
    await client.tap(10, 20);
    await client.drag(1, 2, 3, 4, 0.5);
    await client.typeText("hi");
    await client.pressButton("volumeUp");
    await client.openUrl("https://example.com");
    await client.lock();
    expect(calls.slice(1)).toEqual([
      { method: "POST", url: "/session/s1/wda/tap/0", body: { x: 10, y: 20 } },
      {
        method: "POST",
        url: "/session/s1/wda/dragfromtoforduration",
        body: { fromX: 1, fromY: 2, toX: 3, toY: 4, duration: 0.5 },
      },
      { method: "POST", url: "/session/s1/wda/keys", body: { value: ["h", "i"] } },
      { method: "POST", url: "/session/s1/wda/pressButton", body: { name: "volumeUp" } },
      { method: "POST", url: "/session/s1/url", body: { url: "https://example.com" } },
      { method: "POST", url: "/session/s1/wda/lock", body: {} },
    ]);
    expect(sessionCounter).toBe(1);
  });

  it("recreates the session once on 'invalid session id'", async () => {
    await client.tap(1, 1);
    invalidSessions.add("s1");
    await client.tap(2, 2);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /session",
      "POST /session/s1/wda/tap/0",
      "POST /session/s1/wda/tap/0",
      "POST /session",
      "POST /session/s2/wda/tap/0",
    ]);
  });

  it("gives up after one recreation", async () => {
    invalidSessions.add("s1").add("s2");
    await expect(client.tap(1, 1)).rejects.toBeInstanceOf(DeviceActionError);
    expect(sessionCounter).toBe(2);
  });

  it("describes a 2xx response with an unexpected body", async () => {
    malformedSize = true;
    await expect(client.windowSize()).rejects.toThrow(/unexpected response body \(http 200\)/);
  });

  it("maps an unreachable WDA to a DeviceActionError", async () => {
    const dead = new WdaClient("http://127.0.0.1:1");
    await expect(dead.screenshot()).rejects.toMatchObject({ statusCode: 502 });
  });
});
