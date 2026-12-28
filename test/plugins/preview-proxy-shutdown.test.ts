import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { once } from "node:events";
import { WebSocket as NodeWebSocket, WebSocketServer } from "ws";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import {
  PREVIEW_BASE_HOST,
  createProjectPreview,
  createProjectWithDevServer,
} from "../helpers/preview-proxy-harness.js";

// #4417 — app.close() with a preview pane still connected, over real sockets.
describe("preview proxy — shutdown with a preview open", () => {
  let stub: http.Server;
  let stubWss: WebSocketServer;
  const stubSockets = new Set<net.Socket>();

  beforeAll(async () => {
    process.env.PREVIEW_BASE_HOST = PREVIEW_BASE_HOST;
    stub = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: hello\n\n");
    });
    stubWss = new WebSocketServer({ noServer: true });
    stub.on("connection", (socket) => stubSockets.add(socket));
    stub.on("upgrade", (req, socket, head) => {
      // "/stall" never answers, leaving the proxy's upstream CONNECTING.
      if (req.url === "/stall") return;
      stubWss.handleUpgrade(req, socket, head, () => {});
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  });

  afterAll(async () => {
    for (const socket of stubSockets) socket.destroy();
    await new Promise((resolve) => stub.close(resolve));
    closeDb();
    delete process.env.PREVIEW_BASE_HOST;
  });

  async function listen() {
    const app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const stubPort = (stub.address() as AddressInfo).port;
    const projectId = await createProjectWithDevServer(app, String(stubPort));
    const slug = await createProjectPreview(app, projectId);
    const { port } = app.server.address() as AddressInfo;
    return { app, port, host: `preview-${slug}.${PREVIEW_BASE_HOST}` };
  }

  it.each(["/hmr", "/stall"])(
    "closes an open preview websocket (%s)",
    async (path) => {
      const { app, port, host } = await listen();
      const client = new NodeWebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { host } });
      client.on("error", () => {});
      onTestFinished(() => client.terminate());
      await once(client, "open");
      const closed = once(client, "close");

      await app.close();

      expect((await closed)[0]).toBe(1001);
    },
    15_000,
  );

  it("terminates a browser that never answers the close frame", async () => {
    const { app, port, host } = await listen();
    const socket = net.connect(port, "127.0.0.1");
    socket.on("error", () => {});
    onTestFinished(() => void socket.destroy());
    socket.write(
      `GET /hmr HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
        "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
    );
    const [head] = await once(socket, "data");
    expect(String(head)).toContain("101");

    await app.close();
  }, 15_000);

  it("resets a relayed event stream that never ends", async () => {
    const { app, port, host } = await listen();
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path: "/events", headers: { host } }, resolve)
        .on("error", reject);
    });
    onTestFinished(() => void response.destroy());
    response.on("error", () => {}).resume();
    const closed = new Promise((resolve) => response.once("close", resolve));

    await app.close();
    await closed;

    // Reset, not ended: a cut-off body must not read as a complete one.
    expect(response.complete).toBe(false);
  }, 15_000);
});
