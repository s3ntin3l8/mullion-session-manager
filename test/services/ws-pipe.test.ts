import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { WebSocket as NodeWebSocket } from "ws";
import { pipeWsFrames } from "../../src/services/ws-pipe.js";

function fakeSocket() {
  return Object.assign(new EventEmitter(), {
    readyState: NodeWebSocket.OPEN as number,
    close: vi.fn(),
  });
}

describe("pipeWsFrames", () => {
  it("logs a near socket error with its context and closes the upstream", () => {
    const warn = vi.fn();
    const near = fakeSocket();
    const upstream = fakeSocket();
    pipeWsFrames(
      { log: { warn } } as unknown as FastifyInstance,
      near as unknown as NodeWebSocket,
      upstream as unknown as NodeWebSocket,
      { slug: "abc" },
    );

    const err = new Error("read failed");
    near.emit("error", err);

    expect(upstream.close).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith({ err, slug: "abc" }, "ws pipe: near socket error");
  });
});
