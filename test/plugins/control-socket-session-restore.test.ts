import { describe, it, expect, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import {
  createControlSocketPtyMock,
  mockControlSocketChildProcess,
  createRealSession,
  fullScopeSocket,
  sessionScopeSocket,
  ask,
  useControlSocketApp,
} from "../helpers/control-socket.js";

const ptyMock = createControlSocketPtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockControlSocketChildProcess(await importOriginal<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");
const { projects, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

describe("sessions.restore", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const { start } = useControlSocketApp(buildApp, ptyMock, (ready) => {
    app = ready as typeof app;
  });

  /** A session the reboot killed, in `projectId`. */
  function interrupted(projectId: number, extra: Partial<typeof sessions.$inferInsert> = {}) {
    return app.db
      .insert(sessions)
      .values({
        projectId,
        command: "bash",
        status: "exited",
        interruptedAt: new Date(),
        env: '{"TOKEN":"x"}',
        ...extra,
      })
      .returning()
      .get().id;
  }

  async function caller() {
    const own = await createRealSession(app, ptyMock);
    const row = app.db.select().from(sessions).where(eq(sessions.id, own.sessionId)).get()!;
    return {
      ...own,
      projectId: row.projectId,
      socket: await sessionScopeSocket(app, own.hookToken),
    };
  }

  it("restores a session of the caller's project, without its command or env", async () => {
    await start();
    const { projectId, socket } = await caller();
    const id = interrupted(projectId);
    const reply = await ask(socket, "sessions.restore", { sessionId: id });
    expect(reply).toMatchObject({ ok: true, status: 201 });
    expect(reply.result).toEqual({ id: expect.any(Number), restoredFrom: id, resumed: false });
    socket.destroy();
  });

  it("reaches another project only for a coordinator", async () => {
    await start();
    const { projectId, socket } = await caller();
    const other = app.db.insert(projects).values({ name: "o", cwd: "/tmp" }).returning().get().id;
    const id = interrupted(other);
    expect(await ask(socket, "sessions.restore", { sessionId: id })).toMatchObject({ status: 403 });
    app.db
      .update(projects)
      .set({ allowCrossProjectSpawn: true })
      .where(eq(projects.id, projectId))
      .run();
    expect(await ask(socket, "sessions.restore", { sessionId: id })).toMatchObject({ status: 201 });
    socket.destroy();
  });

  it("refuses a more permissive session, a task worker and an unknown id alike", async () => {
    await start();
    const { projectId, sessionId, socket } = await caller();
    const id = interrupted(projectId);
    const refused = { ok: false, status: 403 };
    const permissive = interrupted(projectId, { skipPermissions: true });
    app.db.update(sessions).set({ skipPermissions: false }).where(eq(sessions.id, sessionId)).run();
    expect(await ask(socket, "sessions.restore", { sessionId: permissive })).toMatchObject(refused);
    expect(await ask(socket, "sessions.restore", { sessionId: 99999 })).toMatchObject(refused);
    expect(await ask(socket, "sessions.restore", {})).toMatchObject({ status: 400 });
    // What a task worker's child carries; it has no taskId of its own.
    app.db.update(sessions).set({ githubRole: "worker" }).where(eq(sessions.id, sessionId)).run();
    expect(await ask(socket, "sessions.restore", { sessionId: id })).toMatchObject(refused);
    socket.destroy();
  });

  it("passes the route's own refusal through at full scope", async () => {
    await start();
    const { sessionId } = await caller();
    const full = await fullScopeSocket(app);
    expect(await ask(full, "sessions.restore", { sessionId })).toMatchObject({ status: 409 });
    full.destroy();
  });
});
