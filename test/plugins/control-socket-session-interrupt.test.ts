import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import {
  type FakePty,
  createControlSocketPtyMock,
  mockControlSocketChildProcess,
  NOT_MINE,
  cleanupControlSocketEnv,
  enableControlSocketAuthEnv,
  createRealSession,
  fullScopeSocket,
  sessionScopeSocket,
  spawnChildOf,
  ask,
} from "../helpers/control-socket.js";
import { seedHostResponse } from "../helpers/hosts.js";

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
const { sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const sessionBackendModule = await import("../../src/services/session-backend.js");

const ESC = "\u001b";

describe("parent→child ops: sessions.interrupt", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;

  beforeEach(() => {
    enableControlSocketAuthEnv();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (app) await app.close();
    app = null;
    ptyMock.spawnedPtys.length = 0;
    cleanupControlSocketEnv();
  });

  const lastPty = () => ptyMock.spawnedPtys[ptyMock.spawnedPtys.length - 1];
  const writes = (pty: FakePty) => pty.writeSpy.mock.calls.map(([d]) => d as string);

  async function agentChild(command = "claude") {
    const parent = await createRealSession(app!, ptyMock);
    const { childId } = await spawnChildOf(app!, parent.hookToken, command);
    const pty = lastPty();
    const socket = await sessionScopeSocket(app!, parent.hookToken);
    return { ...parent, childId, pty, socket };
  }

  it("types Esc into a Claude Code child and a Codex child", async () => {
    app = await buildApp();
    await app.ready();
    for (const command of ["claude", "codex"]) {
      const { childId, pty, socket } = await agentChild(command);
      pty.writeSpy.mockClear();
      const reply = await ask(socket, "sessions.interrupt", { sessionId: childId });
      expect(reply).toMatchObject({ ok: true, status: 200, result: { interrupted: true } });
      expect(writes(pty)).toEqual([ESC]);
      socket.destroy();
    }
  });

  it("ends the in-flight turn, so a following prompt + wait is accepted", async () => {
    app = await buildApp();
    await app.ready();
    const { childId, pty, socket } = await agentChild();
    const session = app.pty.get(String(childId))!;
    expect(await ask(socket, "sessions.prompt", { sessionId: childId, text: "go" })).toMatchObject({
      ok: true,
    });
    expect(session.agentTurnInFlight).toBe(true);
    // No turn-end hook ever fires for the cancelled turn.
    const refused = await ask(socket, "sessions.prompt", {
      sessionId: childId,
      text: "again",
      wait: true,
    });
    expect(refused.error).toMatch(/^agent_busy: /);

    expect(await ask(socket, "sessions.interrupt", { sessionId: childId })).toMatchObject({
      ok: true,
    });
    expect(session.agentTurnInFlight).toBe(false);
    pty.writeSpy.mockClear();
    const allowed = await ask(socket, "sessions.prompt", {
      sessionId: childId,
      text: "redirected",
      wait: { until: ["awaiting_elicitation"], timeoutMs: 100 },
    });
    expect(allowed.result).toMatchObject({ delivered: true, wait: { timedOut: true } });
    socket.destroy();
  });

  it("waits for a prompt that is mid-delivery: Esc never lands between its body and its Enter", async () => {
    app = await buildApp();
    await app.ready();
    const { childId, pty, socket } = await agentChild();
    pty.writeSpy.mockClear();
    const prompting = ask(socket, "sessions.prompt", { sessionId: childId, text: "go" });
    await vi.waitFor(() => expect(writes(pty).length).toBeGreaterThan(0)); // body typed, Enter pending
    const interrupted = await ask(socket, "sessions.interrupt", { sessionId: childId });
    await prompting;
    expect(interrupted).toMatchObject({ ok: true });
    expect(writes(pty).at(-2)).toBe("\r");
    expect(writes(pty).at(-1)).toBe(ESC);
    socket.destroy();
  });

  it("session scope may only interrupt its own children — not itself, a stranger, or nothing", async () => {
    app = await buildApp();
    await app.ready();
    const { sessionId, pty, socket } = await agentChild();
    const stranger = await createRealSession(app!, ptyMock);
    pty.writeSpy.mockClear();
    expect(await ask(socket, "sessions.interrupt", { sessionId })).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(await ask(socket, "sessions.interrupt", {})).toMatchObject({ ok: false, status: 403 });
    expect(await ask(socket, "sessions.interrupt", { sessionId: stranger.sessionId })).toEqual({
      id: 1,
      ...NOT_MINE,
    });
    for (const p of ptyMock.spawnedPtys) expect(writes(p)).not.toContain(ESC);
    socket.destroy();
  });

  it("full scope can interrupt any live agent session by id", async () => {
    app = await buildApp();
    await app.ready();
    const { childId, pty, socket } = await agentChild();
    socket.destroy();
    const full = await fullScopeSocket(app!);
    pty.writeSpy.mockClear();
    expect(await ask(full, "sessions.interrupt", { sessionId: childId })).toMatchObject({
      ok: true,
    });
    expect(writes(pty)).toEqual([ESC]);
    full.destroy();
  });

  it("501 for an agent with no declared interrupt sequence, and nothing is typed", async () => {
    app = await buildApp();
    await app.ready();
    for (const command of ["bash", "opencode"]) {
      const { childId, pty, socket } = await agentChild(command);
      pty.writeSpy.mockClear();
      const reply = await ask(socket, "sessions.interrupt", { sessionId: childId });
      expect(reply).toMatchObject({ ok: false, status: 501 });
      expect(pty.writeSpy).not.toHaveBeenCalled();
      socket.destroy();
    }
  });

  it("409 agent_blocked on a permission dialog — Esc would answer it, so nothing is typed", async () => {
    app = await buildApp();
    await app.ready();
    const { childId, pty, socket } = await agentChild();
    app.pty
      .get(String(childId))!
      .emitHookEvent({ kind: "permission_request", tool: "Bash", summary: "Run ls" });
    pty.writeSpy.mockClear();
    const reply = await ask(socket, "sessions.interrupt", { sessionId: childId });
    expect(reply).toMatchObject({ ok: false, status: 409 });
    expect(reply.error).toMatch(/^agent_blocked: /);
    expect(pty.writeSpy).not.toHaveBeenCalled();
    socket.destroy();
  });

  it("409 agent_gone for an exited child and when its process is gone", async () => {
    app = await buildApp();
    await app.ready();
    const exited = await agentChild();
    app.db.update(sessions).set({ status: "exited" }).where(eq(sessions.id, exited.childId)).run();
    exited.pty.writeSpy.mockClear();
    const reply = await ask(exited.socket, "sessions.interrupt", { sessionId: exited.childId });
    expect(reply.error).toMatch(/^agent_gone: /);
    expect(exited.pty.writeSpy).not.toHaveBeenCalled();
    exited.socket.destroy();

    const dead = await agentChild();
    for (const cb of dead.pty.exitListeners) cb({ exitCode: 0 });
    dead.pty.writeSpy.mockClear();
    expect(await ask(dead.socket, "sessions.interrupt", { sessionId: dead.childId })).toMatchObject(
      { ok: false, status: 409 },
    );
    expect(dead.pty.writeSpy).not.toHaveBeenCalled();
    dead.socket.destroy();
  });

  it("503 when the write is dropped by backpressure", async () => {
    app = await buildApp();
    await app.ready();
    const { childId, socket } = await agentChild();
    app.pty.get(String(childId))!.writeAgentInput("a".repeat(4 * 1024 * 1024));
    expect(await ask(socket, "sessions.interrupt", { sessionId: childId })).toMatchObject({
      ok: false,
      status: 503,
    });
    socket.destroy();
  });

  describe("a child on another host", () => {
    async function remoteChild(interrupt: ReturnType<typeof vi.fn>) {
      const { childId, socket, pty } = await agentChild();
      const hostRes = await seedHostResponse(app!, {
        name: "mac",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      const hostId = hostRes.json().id as string;
      app!.db.update(sessions).set({ hostId }).where(eq(sessions.id, childId)).run();
      const backend = {
        interrupt,
        liveStatus: vi.fn(async () => ({ [String(childId)]: { alive: true } })),
      };
      const realResolveBackend = sessionBackendModule.resolveBackend;
      vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation(((
        appArg: Parameters<typeof realResolveBackend>[0],
        host: string,
      ) =>
        host === hostId
          ? backend
          : realResolveBackend(
              appArg,
              host,
            )) as unknown as typeof sessionBackendModule.resolveBackend);
      return { childId, socket, pty };
    }

    it("proxies to the child's own host and types nothing into the primary's PTY", async () => {
      app = await buildApp();
      await app.ready();
      const interrupt = vi.fn().mockResolvedValue({ ok: true });
      const { childId, socket, pty } = await remoteChild(interrupt);
      pty.writeSpy.mockClear();
      expect(await ask(socket, "sessions.interrupt", { sessionId: childId })).toMatchObject({
        ok: true,
        result: { interrupted: true },
      });
      expect(interrupt).toHaveBeenCalledWith(String(childId));
      expect(writes(pty)).toEqual([]);
      socket.destroy();
    });

    it("relays a refusal, including an agent too old for the route (501)", async () => {
      app = await buildApp();
      await app.ready();
      const interrupt = vi
        .fn()
        .mockResolvedValue({ ok: false, status: 501, error: "host mac does not support it" });
      const { childId, socket } = await remoteChild(interrupt);
      expect(await ask(socket, "sessions.interrupt", { sessionId: childId })).toMatchObject({
        ok: false,
        status: 501,
        error: "host mac does not support it",
      });
      socket.destroy();
    });

    it("still refuses an exited remote child before asking its host", async () => {
      app = await buildApp();
      await app.ready();
      const interrupt = vi.fn();
      const { childId, socket } = await remoteChild(interrupt);
      app!.db.update(sessions).set({ status: "exited" }).where(eq(sessions.id, childId)).run();
      expect(await ask(socket, "sessions.interrupt", { sessionId: childId })).toMatchObject({
        ok: false,
        status: 409,
      });
      expect(interrupt).not.toHaveBeenCalled();
      socket.destroy();
    });
  });
});
