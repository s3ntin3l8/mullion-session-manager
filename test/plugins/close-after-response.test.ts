import http from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";

// Well inside Fastify's 72 s keepAliveTimeout.
async function outcomeOf(closed: Promise<void>): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    closed.then(() => "closed"),
    new Promise<string>((resolve) => (timer = setTimeout(resolve, 5_000, "still open"))),
  ]);
  clearTimeout(timer);
  return outcome;
}

// #4504 — a real listening socket, since app.inject() has no connection to keep
// alive.
describe("app.close() with a response still being sent", () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  it("delivers the whole body, then closes without waiting out keep-alive", async () => {
    const app = await buildApp();
    const body = new PassThrough();
    app.get("/test/slow", (_request, reply) => reply.type("text/plain").send(body));
    const agent = new http.Agent({ keepAlive: true });
    const shutdown: { closed?: Promise<void> } = {};
    cleanup = async () => {
      // Frees a connection a failed run left open, so close() can finish.
      agent.destroy();
      body.end();
      await (shutdown.closed ?? app.close());
    };

    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;

    body.write("first;");
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/test/slow", agent }, resolve).on("error", reject);
    });
    const received = new Promise<string>((resolve, reject) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (text += chunk));
      response.on("end", () => resolve(text));
      response.on("error", reject);
    });

    shutdown.closed = app.close();
    // End the response only once the server has stopped accepting, which is
    // after its one pass over the idle connections.
    await expect.poll(() => app.server.listening).toBe(false);
    const rest = "x".repeat(4 * 1024 * 1024);
    body.end(rest);

    await expect(received).resolves.toBe(`first;${rest}`);
    expect(await outcomeOf(shutdown.closed)).toBe("closed");
  }, 30_000);

  // #4509
  it("does not cut off a response that has ended but is not yet flushed", async () => {
    const app = await buildApp();
    // Far more than loopback buffers hold while the client is not reading.
    const body = "x".repeat(32 * 1024 * 1024);
    let raw: http.ServerResponse | undefined;
    app.get("/test/big", (_request, reply) => {
      raw = reply.raw;
      return reply.type("text/plain").send(body);
    });
    app.get("/test/small", () => "ok");
    const agent = new http.Agent({ keepAlive: true });
    // Holds a second connection, idle at close time: the shield must skip it.
    const idleAgent = new http.Agent({ keepAlive: true });
    const shutdown: { closed?: Promise<void> } = {};
    cleanup = async () => {
      agent.destroy();
      idleAgent.destroy();
      await (shutdown.closed ?? app.close());
    };

    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;

    await new Promise<void>((resolve, reject) => {
      const options = { host: "127.0.0.1", port, path: "/test/small", agent: idleAgent };
      http.get(options, (small) => small.resume().on("end", resolve)).on("error", reject);
    });

    // No "data" listener yet, so the client stops reading.
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/test/big", agent }, resolve).on("error", reject);
    });
    expect(raw).toMatchObject({ writableEnded: true, writableFinished: false });

    shutdown.closed = app.close();
    await expect.poll(() => app.server.listening).toBe(false);

    let length = 0;
    await new Promise<void>((resolve, reject) => {
      response.on("data", (chunk: Buffer) => (length += chunk.length));
      response.on("end", resolve);
      response.on("error", reject);
    });
    expect(length).toBe(body.length);
    expect(await outcomeOf(shutdown.closed)).toBe("closed");
  }, 30_000);
});
