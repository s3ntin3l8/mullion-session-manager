import { describe, it, expect, afterEach } from "vitest";
import type net from "node:net";
import path from "node:path";
import os from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { MullionClient } from "../../src/mcp/client.mjs";
import {
  listen,
  serveControlRequests,
  type ClientWithOptionalOptions,
  type ControlRequest,
} from "../helpers/mcp-client-harness.js";

// MullionClient's device methods (split from client.test.ts).

describe("MullionClient (issue #271)", () => {
  let dir: string;
  let server: net.Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = null;
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  describe("control-socket ops (issue #134 part 2)", () => {
    async function startControlServer(
      onRequest: (msg: ControlRequest, socket: net.Socket) => void,
    ) {
      dir = mkdtempSync(path.join(os.tmpdir(), "mullion-mcp-control-"));
      const socketPath = path.join(dir, "mullion.sock");
      server = await listen(socketPath);
      serveControlRequests(server, onRequest);
      return socketPath;
    }

    describe("device methods (PR #1324)", () => {
      it("listDevices calls device.list", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("device.list");
          socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 200, result: [] })}\n`);
        });
        const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
        const result = await client.listDevices();
        expect(result).toEqual([]);
      });

      it("getDevice calls device.get with deviceId", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("device.get");
          expect(msg.body).toEqual({ deviceId: "42" });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { id: 42 } })}\n`,
          );
        });
        const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
        const result = await client.getDevice("42");
        expect(result).toEqual({ id: 42 });
      });

      it("createDevice calls device.create with body", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("device.create");
          expect(msg.body).toEqual({ avdName: "dev35" });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 201, result: { id: 1 } })}\n`,
          );
        });
        const client = new MullionClient({
          MULLION_SOCKET_PATH: socketPath,
        }) as ClientWithOptionalOptions;
        const result = await client.createDevice({ avdName: "dev35" });
        expect(result).toEqual({ id: 1 });
      });

      it("startDevice calls device.start with deviceId", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("device.start");
          expect(msg.body).toEqual({ deviceId: "1" });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { id: 1, status: "active" } })}\n`,
          );
        });
        const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
        const result = await client.startDevice("1");
        expect(result).toEqual({ id: 1, status: "active" });
      });

      it("deleteDevice calls device.delete with deviceId", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("device.delete");
          expect(msg.body).toEqual({ deviceId: "1" });
          socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 204 })}\n`);
        });
        const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
        await client.deleteDevice("1");
      });

      // `device.terminate` still names the op, but control-socket.ts now
      // dispatches it to POST /:id/stop (reversible, row kept) — see the
      // method's own doc comment in src/mcp/client.mjs. `stop_device` is
      // the MCP tool name; this stays the only client method for it.
      it("terminateDevice calls device.terminate with deviceId (the stop path)", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("device.terminate");
          expect(msg.body).toEqual({ deviceId: "1" });
          socket.write(`${JSON.stringify({ id: msg.id, ok: true, status: 204 })}\n`);
        });
        const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
        await client.terminateDevice("1");
      });

      it("deviceAction calls device.action with deviceId and actionPayload", async () => {
        const socketPath = await startControlServer((msg, socket) => {
          expect(msg.op).toBe("device.action");
          expect(msg.body).toEqual({ deviceId: "1", action: "screenshot" });
          socket.write(
            `${JSON.stringify({ id: msg.id, ok: true, status: 200, result: { screenshot: "abc" } })}\n`,
          );
        });
        const client = new MullionClient({ MULLION_SOCKET_PATH: socketPath });
        const result = await client.deviceAction("1", { action: "screenshot" });
        expect(result).toEqual({ screenshot: "abc" });
      });
    });
  });
});
