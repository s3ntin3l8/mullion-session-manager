import { describe, it, expect, afterEach, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import type { FastifyInstance } from "fastify";
import {
  createControlSocketPtyMock,
  mockControlSocketChildProcess,
  cleanupControlSocketEnv,
  connect,
  waitUntil,
  collectFrames,
} from "../helpers/control-socket.js";

vi.mock("../../src/services/hook-adapters/codex-trust.js", () => ({
  getCodexHookTrust: () => "pending" as const,
}));
vi.mock("../../src/services/bundle-sync.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isBundleSyncedFor: () => false,
}));
const ptyMock = createControlSocketPtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockControlSocketChildProcess(await importOriginal<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");
const { WRITE_HARD_CEILING_BYTES } = await import("../../src/plugins/control-socket.js");

// #4069 — an unfiltered `tasks.list` is tens of MiB; judging the 16 MiB
// stalled-peer ceiling after the write closed the socket on a healthy reader.
describe("a reply larger than the write ceiling", () => {
  let app: FastifyInstance | null = null;

  afterEach(async () => {
    await app?.close();
    app = null;
    cleanupControlSocketEnv();
  });

  it("reaches a reader that keeps up and leaves the connection open", async () => {
    app = await buildApp();
    await app.ready();
    const big = JSON.stringify("x".repeat(WRITE_HARD_CEILING_BYTES + 1024));
    vi.spyOn(app, "inject").mockResolvedValue({ statusCode: 200, payload: big } as never);
    const socket = await connect(app.pty.controlSocketPath);
    const frames = collectFrames(socket);
    socket.write(`{}\n${JSON.stringify({ id: 1, op: "sessions.list" })}\n`);
    await waitUntil(() => frames.length >= 1, 20_000);
    expect(frames[0]).toMatchObject({ id: 1, ok: true });
    expect(socket.destroyed).toBe(false);
    socket.destroy();
  });
});
