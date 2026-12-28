import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, onTestFinished } from "vitest";
import { buildApp } from "../src/app.js";
import { boundedClose } from "../src/shutdown.js";

describe("boundedClose", () => {
  it("cuts connections that refuse to end, so the onClose hooks still run", async () => {
    const app = await buildApp();
    const body = new PassThrough();
    app.get("/test/hang", (_request, reply) => reply.type("text/plain").send(body));
    app.get("/test/ws", { websocket: true }, () => {});
    let closed = false;
    app.addHook("onClose", async () => {
      closed = true;
    });
    const close = boundedClose(app, 200);
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;

    body.write("first;");
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/test/hang" }, resolve).on("error", reject);
    });
    response.on("error", () => {}).resume();
    // A raw client: it never answers the server's close frame.
    const socket = net.connect(port, "127.0.0.1");
    socket.on("error", () => {});
    socket.write(
      "GET /test/ws HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
        "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
    );
    onTestFinished(() => {
      socket.destroy();
      body.end();
    });
    const [head] = await once(socket, "data");
    expect(String(head)).toContain("101");

    await close();

    expect(closed).toBe(true);
  }, 15_000);
});
