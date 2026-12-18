import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import {
  createControlSocketPtyMock,
  mockControlSocketChildProcess,
  injectedOptions,
  waitForReply,
  waitUntil,
  collectFrames,
  cleanupControlSocketEnv,
  enableControlSocketAuthEnv,
  createRealSession,
  sessionScopeSocket,
} from "../helpers/control-socket.js";

const ptyMock = createControlSocketPtyMock();
vi.mock("../../src/services/hook-adapters/codex-trust.js", () => ({
  getCodexHookTrust: () => "pending" as const,
}));
vi.mock("../../src/services/bundle-sync.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isBundleSyncedFor: () => false,
}));
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockControlSocketChildProcess(await importOriginal<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");

describe("sessions.spawn_child requestId (#3976)", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;

  beforeEach(() => {
    enableControlSocketAuthEnv();
  });

  afterEach(async () => {
    if (app) await app.close();
    app = null;
    ptyMock.spawnedPtys.length = 0;
    cleanupControlSocketEnv();
  });

  async function setup() {
    app = await buildApp();
    await app.ready();
    const { hookToken } = await createRealSession(app!, ptyMock);
    const socket = await sessionScopeSocket(app!, hookToken);
    const realInject = app.inject.bind(app) as (...a: unknown[]) => unknown;
    const injectSpy = vi.spyOn(app, "inject");
    const spawnPosts = () =>
      injectedOptions(injectSpy).filter((o) => o.method === "POST" && o.url === "/api/sessions")
        .length;
    let nextId = 1;
    const call = async (body: Record<string, unknown>) => {
      socket.write(`${JSON.stringify({ id: nextId++, op: "sessions.spawn_child", body })}\n`);
      return waitForReply(socket);
    };
    return { socket, injectSpy, realInject, spawnPosts, call };
  }

  it("returns the first child with reused: true and creates nothing", async () => {
    const { socket, spawnPosts, call } = await setup();
    const first = await call({ command: "bash", requestId: "r1" });
    expect(first.ok).toBe(true);
    expect(first.result).not.toHaveProperty("reused");
    const second = await call({ command: "bash", requestId: "r1" });
    expect(second.ok).toBe(true);
    expect((second.result as { id: number }).id).toBe((first.result as { id: number }).id);
    expect((second.result as { reused: boolean }).reused).toBe(true);
    expect(spawnPosts()).toBe(1);
    socket.destroy();
  });

  it("does not forward requestId to POST /api/sessions", async () => {
    const { socket, injectSpy, call } = await setup();
    await call({ command: "bash", requestId: "r1" });
    const post = injectedOptions(injectSpy).find(
      (o) => o.method === "POST" && o.url === "/api/sessions",
    )!;
    expect(JSON.parse(String(post.payload))).not.toHaveProperty("requestId");
    socket.destroy();
  });

  it("a concurrent retry awaits the in-flight create", async () => {
    const { socket, spawnPosts } = await setup();
    const write = (id: number) =>
      socket.write(
        `${JSON.stringify({ id, op: "sessions.spawn_child", body: { command: "bash", requestId: "c" } })}\n`,
      );
    const replies = collectFrames(socket);
    write(1);
    write(2);
    await waitUntil(() => replies.length >= 2);
    expect(replies.every((r) => r.ok === true)).toBe(true);
    expect(new Set(replies.map((r) => (r.result as { id: number }).id)).size).toBe(1);
    expect(replies.filter((r) => (r.result as { reused?: boolean }).reused).length).toBe(1);
    expect(spawnPosts()).toBe(1);
    socket.destroy();
  });

  it("a concurrent waiter on a failing create gets the failure, not a reused replay", async () => {
    const { socket, spawnPosts } = await setup();
    const replies = collectFrames(socket);
    for (const id of [1, 2]) {
      socket.write(
        `${JSON.stringify({ id, op: "sessions.spawn_child", body: { command: "bash", requestId: "cf", cwd: "/definitely/not/inside" } })}\n`,
      );
    }
    await waitUntil(() => replies.length >= 2);
    expect(replies.every((r) => r.ok === false)).toBe(true);
    expect(replies.some((r) => r.reused)).toBe(false);
    expect(spawnPosts()).toBe(1);
    socket.destroy();
  });

  it("rejects the same id with a different command or initialPrompt", async () => {
    const { socket, spawnPosts, call } = await setup();
    await call({ command: "bash", requestId: "m", seedPrompt: "a" });
    const otherCommand = await call({ command: "sh", requestId: "m", seedPrompt: "a" });
    expect(otherCommand).toMatchObject({ ok: false, status: 409 });
    const otherPrompt = await call({ command: "bash", requestId: "m", seedPrompt: "b" });
    expect(otherPrompt).toMatchObject({ ok: false, status: 409 });
    expect(spawnPosts()).toBe(1);
    socket.destroy();
  });

  it("does not remember a failed create", async () => {
    const { socket, spawnPosts, call } = await setup();
    const failed = await call({ command: "bash", requestId: "f", cwd: "/definitely/not/inside" });
    expect(failed.ok).toBe(false);
    const retry = await call({ command: "bash", requestId: "f" });
    expect(retry.ok).toBe(true);
    expect(retry.result).not.toHaveProperty("reused");
    expect(spawnPosts()).toBe(2);
    socket.destroy();
  });

  it("replays an outcome-unknown create with its sessionId instead of spawning again", async () => {
    const { socket, injectSpy, realInject: real, spawnPosts, call } = await setup();
    injectSpy.mockImplementation(((opts: { method?: string; url?: string }) => {
      if (opts.method === "POST" && opts.url === "/api/sessions") {
        return Promise.resolve({
          statusCode: 503,
          payload: JSON.stringify({ message: "may have been delivered", sessionId: 77 }),
        });
      }
      return real(opts);
    }) as never);
    const first = await call({ command: "bash", requestId: "u" });
    expect(first).toMatchObject({ ok: false, status: 503, sessionId: 77 });
    expect(first.error).toContain("(session 77)");
    const retry = await call({ command: "bash", requestId: "u" });
    expect(retry).toMatchObject({ ok: false, status: 503, sessionId: 77, reused: true });
    expect(spawnPosts()).toBe(1);
    socket.destroy();
  });

  it("rejects an empty or over-long requestId", async () => {
    const { socket, spawnPosts, call } = await setup();
    expect(await call({ command: "bash", requestId: "" })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(await call({ command: "bash", requestId: "x".repeat(129) })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(await call({ command: "bash", requestId: 5 })).toMatchObject({ ok: false, status: 400 });
    expect(spawnPosts()).toBe(0);
    socket.destroy();
  });
});
