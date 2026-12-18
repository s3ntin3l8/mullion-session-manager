import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";
import {
  createControlSocketPtyMock,
  mockControlSocketChildProcess,
  TEST_TOKEN,
  waitForReply,
  cleanupControlSocketEnv,
  enableControlSocketAuthEnv,
  createRealSession,
  fullScopeSocket,
  sessionScopeSocket,
} from "../helpers/control-socket.js";
import { sessions } from "../../src/db/schema.js";

// Issue #3982 — `sessions.watch_pr` (a session sets the pull-request watch on itself only)
// and the PATCH /api/sessions/:id it rides.

const ptyMock = createControlSocketPtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockControlSocketChildProcess(await importOriginal<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");

describe("sessions.watch_pr (#3982)", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  beforeEach(() => enableControlSocketAuthEnv());
  afterEach(async () => {
    if (app) await app.close();
    app = null;
    ptyMock.spawnedPtys.length = 0;
    cleanupControlSocketEnv();
  });

  const row = (id: number) => app!.db.select().from(sessions).where(eq(sessions.id, id)).get()!;
  const patch = (id: number, payload: Record<string, unknown>) =>
    app!.inject({
      method: "PATCH",
      url: `/api/sessions/${id}`,
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
      payload,
    });

  async function ask(hookToken: string, body: Record<string, unknown>) {
    const socket = await sessionScopeSocket(app!, hookToken);
    socket.write(`${JSON.stringify({ id: 1, op: "sessions.watch_pr", body })}\n`);
    const reply = await waitForReply(socket);
    socket.destroy();
    return reply;
  }

  it("turns the watch on and off for the calling session only", async () => {
    app = await buildApp();
    await app.ready();
    const me = await createRealSession(app!, ptyMock);
    const other = await createRealSession(app!, ptyMock);
    const on = await ask(me.hookToken, { enabled: true });
    expect(on.ok).toBe(true);
    expect((on.result as { watchPr: boolean }).watchPr).toBe(true);
    expect(row(me.sessionId).watchPr).toBe(true);
    expect(row(other.sessionId).watchPr).toBe(false);
    expect((await ask(me.hookToken, { enabled: false })).ok).toBe(true);
    expect(row(me.sessionId).watchPr).toBe(false);
  });

  it("refuses to name another session, and a body without a boolean", async () => {
    app = await buildApp();
    await app.ready();
    const me = await createRealSession(app!, ptyMock);
    const other = await createRealSession(app!, ptyMock);
    const named = await ask(me.hookToken, { sessionId: other.sessionId, enabled: true });
    expect(named.status).toBe(403);
    expect(row(other.sessionId).watchPr).toBe(false);
    expect((await ask(me.hookToken, { enabled: "yes" })).status).toBe(400);
    expect((await ask(me.hookToken, {})).status).toBe(400);
  });

  it("is not reachable at full scope, which has no self", async () => {
    app = await buildApp();
    await app.ready();
    const me = await createRealSession(app!, ptyMock);
    const socket = await fullScopeSocket(app!);
    socket.write(
      `${JSON.stringify({ id: 1, op: "sessions.watch_pr", body: { sessionId: me.sessionId, enabled: true } })}\n`,
    );
    const reply = await waitForReply(socket);
    socket.destroy();
    expect(reply.ok).toBe(false);
    expect(row(me.sessionId).watchPr).toBe(false);
  });

  it("starts a fresh count when turned on, but a repeat 'on' cannot reset the cap", async () => {
    app = await buildApp();
    await app.ready();
    const me = await createRealSession(app!, ptyMock);
    app!.db.update(sessions).set({ watchPrWakes: 9 }).where(eq(sessions.id, me.sessionId)).run();
    await ask(me.hookToken, { enabled: true });
    expect(row(me.sessionId).watchPrWakes).toBe(0);
    app!.db.update(sessions).set({ watchPrWakes: 9 }).where(eq(sessions.id, me.sessionId)).run();
    await ask(me.hookToken, { enabled: true });
    expect(row(me.sessionId).watchPrWakes).toBe(9);
  });

  it("PATCH sets watchPr without touching the name; an empty body is a 400", async () => {
    app = await buildApp();
    await app.ready();
    const me = await createRealSession(app!, ptyMock);
    const res = await patch(me.sessionId, { watchPr: true });
    expect(res.statusCode).toBe(200);
    expect(res.json().watchPr).toBe(true);
    expect(row(me.sessionId).nameLocked).toBe(false);
    const both = await patch(me.sessionId, { watchPr: false, name: "renamed" });
    expect(both.json()).toMatchObject({ watchPr: false, name: "renamed" });
    expect((await patch(me.sessionId, {})).statusCode).toBe(400);
    expect((await patch(999_999, { watchPr: true })).statusCode).toBe(404);
  });

  it("refuses a Task Master session", async () => {
    app = await buildApp();
    await app.ready();
    const me = await createRealSession(app!, ptyMock);
    app!.db.update(sessions).set({ taskId: 5 }).where(eq(sessions.id, me.sessionId)).run();
    expect((await patch(me.sessionId, { watchPr: true })).statusCode).toBe(409);
    expect((await ask(me.hookToken, { enabled: true })).status).toBe(409);
    expect(row(me.sessionId).watchPr).toBe(false);
  });
});
