import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  connectToDevicePort,
  decodePlist,
  encodePlist,
  listUsbDevices,
} from "../../../src/services/device-drivers/usbmux.js";

function reply(msg: Record<string, unknown>, tag: number): Buffer {
  const payload = Buffer.from(encodePlist(msg as never), "utf8");
  const h = Buffer.alloc(16);
  h.writeUInt32LE(16 + payload.length, 0);
  h.writeUInt32LE(1, 4);
  h.writeUInt32LE(8, 8);
  h.writeUInt32LE(tag, 12);
  return Buffer.concat([h, payload]);
}

const device = (id: number, serial: string, type: string) => ({
  DeviceID: id,
  MessageType: "Attached",
  Properties: { ConnectionType: type, DeviceID: id, ProductID: 4776, SerialNumber: serial },
});

describe("usbmux client", () => {
  let dir: string;
  let sock: string;
  let server: net.Server;
  let connectCode = 0;
  let lastConnect: Record<string, unknown> | undefined;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "usbmux-"));
    sock = path.join(dir, "usbmuxd");
    connectCode = 0;
    lastConnect = undefined;
    server = net.createServer((c) => {
      let buf = Buffer.alloc(0);
      let tunnel = false;
      c.on("data", (chunk: Buffer) => {
        if (tunnel) {
          c.write(Buffer.from(`echo:${chunk.toString()}`));
          return;
        }
        buf = Buffer.concat([buf, chunk]);
        if (buf.length < 16 || buf.length < buf.readUInt32LE(0)) return;
        const tag = buf.readUInt32LE(12);
        const req = decodePlist(buf.subarray(16, buf.readUInt32LE(0)).toString()) as Record<
          string,
          unknown
        >;
        if (req.MessageType === "ListDevices") {
          c.write(
            reply(
              {
                DeviceList: [device(1, "UDID-A", "USB"), device(2, "UDID-B", "Network")],
              },
              tag,
            ),
          );
        } else if (req.MessageType === "Connect") {
          lastConnect = req;
          // Reply and the tunnel's first bytes arrive in one segment.
          c.write(Buffer.concat([reply({ MessageType: "Result", Number: connectCode }, tag)]));
          if (connectCode === 0) {
            tunnel = true;
            c.write("hello");
          }
        }
      });
    });
    await new Promise<void>((r) => server.listen(sock, r));
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists USB devices only by default", async () => {
    expect(await listUsbDevices({ socketPath: sock })).toEqual([
      { udid: "UDID-A", productId: 4776, connection: "USB" },
    ]);
    const all = await listUsbDevices({ socketPath: sock, includeNetwork: true });
    expect(all.map((d) => d.connection)).toEqual(["USB", "Network"]);
  });

  it("connects, relays bytes both ways and keeps early tunnel data", async () => {
    const s = await connectToDevicePort("UDID-A", 8100, { socketPath: sock });
    const got: string[] = [];
    s.on("data", (d) => got.push(d.toString()));
    await new Promise((r) => setTimeout(r, 50));
    s.write("ping");
    await new Promise((r) => setTimeout(r, 50));
    s.destroy();
    expect(got.join("")).toBe("helloecho:ping");
    // 8100 = 0x1FA4, sent byte-swapped.
    expect(lastConnect?.PortNumber).toBe(0xa41f);
    expect(lastConnect?.DeviceID).toBe(1);
  });

  it("keeps early tunnel data for a listener attached a macrotask later", async () => {
    const s = await connectToDevicePort("UDID-A", 8100, { socketPath: sock });
    await new Promise((r) => setTimeout(r, 20));
    const got: string[] = [];
    s.on("data", (d) => got.push(d.toString()));
    await new Promise((r) => setTimeout(r, 50));
    s.destroy();
    expect(got.join("")).toBe("hello");
  });

  it("rejects a non-zero reply naming the code", async () => {
    connectCode = 3;
    await expect(connectToDevicePort("UDID-A", 8100, { socketPath: sock })).rejects.toThrow(
      /code 3.*refused/,
    );
  });

  it("rejects an unknown udid", async () => {
    await expect(connectToDevicePort("nope", 8100, { socketPath: sock })).rejects.toThrow(
      /no USB device matching udid nope/,
    );
  });

  it("says usbmuxd is not running when the socket is missing", async () => {
    await expect(listUsbDevices({ socketPath: path.join(dir, "missing") })).rejects.toThrow(
      /usbmuxd is not running/,
    );
  });

  it("round-trips plist values", () => {
    const v = { a: "x<&>", b: 3, c: true, d: [1, "y"], e: Buffer.from("hi") };
    expect(decodePlist(encodePlist(v))).toEqual(v);
    expect(() => decodePlist("<plist><dict><string>x</string></dict></plist>")).toThrow(
      /malformed/,
    );
  });
});
