import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";
import {
  createControlSocketPtyMock,
  mockControlSocketChildProcess,
  waitForReply,
  cleanupControlSocketEnv,
  enableControlSocketAuthEnv,
  createRealSession,
  sessionScopeSocket,
} from "../helpers/control-socket.js";
import { hosts, sessions } from "../../src/db/schema.js";
import * as sessionBackend from "../../src/services/session-backend.js";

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

async function callOp(
  app: Awaited<ReturnType<typeof buildApp>>,
  hookToken: string,
  op: string,
  body?: Record<string, unknown>,
) {
  const socket = await sessionScopeSocket(app, hookToken);
  socket.write(`${JSON.stringify({ id: 1, op, body })}\n`);
  const reply = await waitForReply(socket);
  socket.destroy();
  return reply;
}

describe("sessions.transcript handoff read-only grant (issue #3990)", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;

  beforeEach(() => {
    enableControlSocketAuthEnv();
  });

  afterEach(async () => {
    if (app) await app.close();
    app = null;
    ptyMock.spawnedPtys.length = 0;
    vi.restoreAllMocks();
    cleanupControlSocketEnv();
  });

  it("allows reading the source transcript, denies unrelated sessions and all other ops", async () => {
    app = await buildApp();
    await app.ready();
    const source = await createRealSession(app, ptyMock);
    const handoff = await createRealSession(app, ptyMock);
    const unrelated = await createRealSession(app, ptyMock);

    app.db
      .update(sessions)
      .set({ transcriptSourceSessionId: source.sessionId })
      .where(eq(sessions.id, handoff.sessionId))
      .run();

    const getTranscript = vi.fn().mockResolvedValue({
      ok: true,
      entries: [{ seq: 1, role: "user", text: "from source", ts: null }],
      nextSeq: 1000,
      more: false,
      file: "f1",
    });
    vi.spyOn(sessionBackend, "resolveBackend").mockReturnValue({
      getTranscript,
    } as unknown as ReturnType<typeof sessionBackend.resolveBackend>);

    // Source transcript is readable.
    const ok = await callOp(app, handoff.hookToken, "sessions.transcript", {
      sessionId: source.sessionId,
    });
    expect(ok.ok).toBe(true);
    expect(ok.status).toBe(200);
    expect(getTranscript).toHaveBeenCalledWith(String(source.sessionId), expect.anything());

    // Unrelated session transcript is denied.
    const deniedUnrelated = await callOp(app, handoff.hookToken, "sessions.transcript", {
      sessionId: unrelated.sessionId,
    });
    expect(deniedUnrelated.ok).toBe(false);
    expect(deniedUnrelated.status).toBe(403);

    // Every other op on the source is denied.
    for (const [op, body] of [
      ["sessions.scrollback", { sessionId: source.sessionId }],
      ["sessions.prompt", { sessionId: source.sessionId, text: "hi" }],
      ["sessions.message", { sessionId: source.sessionId, text: "hi" }],
      ["sessions.kill", { sessionId: source.sessionId }],
      ["sessions.get", { sessionId: source.sessionId }],
      ["sessions.rename", { sessionId: source.sessionId, name: "nope" }],
    ] as const) {
      const reply = await callOp(app, handoff.hookToken, op, body);
      expect(reply.ok, `${op} should be denied`).toBe(false);
      expect(reply.status, `${op} should return 403`).toBe(403);
    }
  });

  it("is not inherited by children or by a later handoff", async () => {
    app = await buildApp();
    await app.ready();
    const a = await createRealSession(app, ptyMock);
    const b = await createRealSession(app, ptyMock);
    const childOfB = await createRealSession(app, ptyMock);
    const c = await createRealSession(app, ptyMock);

    app.db
      .update(sessions)
      .set({ transcriptSourceSessionId: a.sessionId })
      .where(eq(sessions.id, b.sessionId))
      .run();
    app.db
      .update(sessions)
      .set({ parentSessionId: b.sessionId })
      .where(eq(sessions.id, childOfB.sessionId))
      .run();
    app.db
      .update(sessions)
      .set({ transcriptSourceSessionId: b.sessionId })
      .where(eq(sessions.id, c.sessionId))
      .run();

    vi.spyOn(sessionBackend, "resolveBackend").mockReturnValue({
      getTranscript: vi.fn().mockResolvedValue({
        ok: true,
        entries: [],
        nextSeq: 0,
        more: false,
        file: "f1",
      }),
    } as unknown as ReturnType<typeof sessionBackend.resolveBackend>);

    // Child of B cannot read A.
    const childReply = await callOp(app, childOfB.hookToken, "sessions.transcript", {
      sessionId: a.sessionId,
    });
    expect(childReply.status).toBe(403);

    // Later handoff C (from B) can read B, not A.
    const cReadsB = await callOp(app, c.hookToken, "sessions.transcript", {
      sessionId: b.sessionId,
    });
    expect(cReadsB.status).toBe(200);
    const cReadsA = await callOp(app, c.hookToken, "sessions.transcript", {
      sessionId: a.sessionId,
    });
    expect(cReadsA.status).toBe(403);
  });

  it("works when the source is on another host and stops once the caller exits", async () => {
    app = await buildApp();
    await app.ready();
    app.db
      .insert(hosts)
      .values({ id: "remote-1", name: "remote-1", role: "worker", approvedAt: new Date() })
      .onConflictDoNothing()
      .run();
    const source = await createRealSession(app, ptyMock);
    const handoff = await createRealSession(app, ptyMock);

    app.db
      .update(sessions)
      .set({ hostId: "remote-1" })
      .where(eq(sessions.id, source.sessionId))
      .run();
    app.db
      .update(sessions)
      .set({ transcriptSourceSessionId: source.sessionId })
      .where(eq(sessions.id, handoff.sessionId))
      .run();

    const getTranscript = vi.fn().mockResolvedValue({
      ok: true,
      entries: [{ seq: 1, role: "assistant", text: "from remote", ts: null }],
      nextSeq: 1000,
      more: false,
      file: "rf1",
    });
    const resolveSpy = vi.spyOn(sessionBackend, "resolveBackend").mockReturnValue({
      getTranscript,
    } as unknown as ReturnType<typeof sessionBackend.resolveBackend>);

    const remoteReply = await callOp(app, handoff.hookToken, "sessions.transcript", {
      sessionId: source.sessionId,
    });
    expect(remoteReply.status).toBe(200);
    expect(resolveSpy).toHaveBeenCalledWith(expect.anything(), "remote-1");

    // Once the caller is no longer active, the grant stops.
    app.db
      .update(sessions)
      .set({ status: "killed" })
      .where(eq(sessions.id, handoff.sessionId))
      .run();
    const afterExit = await callOp(app, handoff.hookToken, "sessions.transcript", {
      sessionId: source.sessionId,
    });
    expect(afterExit.status).toBe(403);
  });
});
