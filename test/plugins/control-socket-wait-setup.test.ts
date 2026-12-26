import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { buildTestApp } from "../helpers/app.js";
import { makeConnectionState } from "../helpers/control-socket.js";
import { dispatch } from "../../src/plugins/control-socket.js";
import { DRY_RUN_LOG_TAIL_CHARS } from "../../src/plugins/control-socket-setup-recipe.js";
import { projects, sessions } from "../../src/db/schema.js";
import * as remoteClientModule from "../../src/services/remote-host-client.js";
import type * as SetupRecipeModule from "../../src/services/setup-recipe.js";

// #4359 — `projects.wait_setup`: a worker waits for its session's setup run
// instead of installing beside it.

const fakes = vi.hoisted(() => ({ readSessionSetupLog: vi.fn() }));

vi.mock("../../src/services/setup-recipe.js", async (importOriginal) => {
  const actual = await importOriginal<typeof SetupRecipeModule>();
  fakes.readSessionSetupLog.mockImplementation(actual.readSessionSetupLog);
  return { ...actual, readSessionSetupLog: fakes.readSessionSetupLog };
});

describe("projects.wait_setup (#4359)", () => {
  beforeEach(() => {
    fakes.readSessionSetupLog.mockClear();
  });
  const apps: { close: () => Promise<unknown> }[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const app of apps.splice(0)) await app.close();
  });

  async function setup(status: string | null = null, hostId = "local") {
    const app = await buildTestApp();
    await app.ready();
    apps.push(app);
    const projectId = Number(
      app.db.insert(projects).values({ name: "a", cwd: "/tmp" }).run().lastInsertRowid,
    );
    const mk = () =>
      Number(
        app.db
          .insert(sessions)
          .values({ projectId, command: "claude", hostId, setupStatus: status })
          .run().lastInsertRowid,
      );
    const id = mk();
    const other = mk();
    const set = (setupStatus: string | null) =>
      app.db.update(sessions).set({ setupStatus }).where(eq(sessions.id, id)).run();
    return { app, id, other, set, ...makeConnectionState("session", String(id)) };
  }

  const wait = (body: Record<string, unknown> = {}) => ({
    id: 1,
    op: "projects.wait_setup",
    body,
  });

  it("answers `none` at once for a null status", async () => {
    const { app, conn, frames } = await setup();
    await dispatch(app, conn, wait());
    expect(frames[0]).toMatchObject({ ok: true, result: { status: "none", timedOut: false } });
    expect(fakes.readSessionSetupLog).not.toHaveBeenCalled();
  });

  it.each(["ok", "none"] as const)("returns %s when a running recipe settles", async (status) => {
    const { app, conn, frames, set } = await setup("running");
    vi.useFakeTimers();
    const pending = dispatch(app, conn, wait());
    await vi.advanceTimersByTimeAsync(3000);
    expect(frames).toHaveLength(0);
    set(status === "none" ? null : status);
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    expect(frames[0]).toMatchObject({ result: { status, timedOut: false } });
    expect(frames[0].result).not.toHaveProperty("logTail");
  });

  it.each(["failed", "timeout"])("returns %s with the end of the log", async (status) => {
    const { app, conn, frames, set, id } = await setup("running");
    fakes.readSessionSetupLog.mockResolvedValueOnce({
      content: "a".repeat(DRY_RUN_LOG_TAIL_CHARS) + "npm ERR! boom",
      truncated: false,
    });
    vi.useFakeTimers();
    const pending = dispatch(app, conn, wait());
    await vi.advanceTimersByTimeAsync(500);
    set(status);
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    const result = frames[0].result as { status: string; logTail: string };
    expect(result.status).toBe(status);
    expect(result.logTail).toHaveLength(DRY_RUN_LOG_TAIL_CHARS);
    expect(result.logTail.endsWith("npm ERR! boom")).toBe(true);
    expect(fakes.readSessionSetupLog).toHaveBeenCalledWith(app, "local", id);
  });

  it("returns `running` with timedOut when the limit passes", async () => {
    const { app, conn, frames } = await setup("running");
    vi.useFakeTimers();
    const pending = dispatch(app, conn, wait({ timeoutMs: 2500 }));
    await vi.advanceTimersByTimeAsync(2500);
    await pending;
    expect(frames[0]).toMatchObject({ result: { status: "running", timedOut: true } });
    expect(conn.activeWaits).toBe(0);
  });

  it("a session cannot name another session, or its own, in the body", async () => {
    const { app, conn, frames, other, id } = await setup("failed");
    await dispatch(app, conn, wait({ sessionId: String(other) }));
    await dispatch(app, conn, wait({ sessionId: id }));
    expect(frames.map((f) => f.status)).toEqual([403, 403]);
    expect(fakes.readSessionSetupLog).not.toHaveBeenCalled();
  });

  it("refuses a session that is no longer active", async () => {
    const { app, conn, frames, id } = await setup("running");
    app.db.update(sessions).set({ status: "killed" }).where(eq(sessions.id, id)).run();
    await dispatch(app, conn, wait());
    expect(frames[0]).toMatchObject({ ok: false, status: 403 });
  });

  it("full scope must name an existing session, and checks its arguments", async () => {
    const { app, other } = await setup("ok");
    const { conn, frames } = makeConnectionState("full", null);
    await dispatch(app, conn, wait());
    await dispatch(app, conn, wait({ sessionId: "abc" }));
    await dispatch(app, conn, wait({ sessionId: 999999 }));
    await dispatch(app, conn, wait({ sessionId: other, timeoutMs: -1 }));
    await dispatch(app, conn, wait({ sessionId: other }));
    expect(frames.map((f) => f.status)).toEqual([400, 400, 404, 400, 200]);
    expect(frames[4].result).toEqual({ status: "ok", timedOut: false });
  });

  it("refuses more pending waits than the connection's cap", async () => {
    const { app, conn, frames } = await setup("running");
    conn.activeWaits = 4;
    await dispatch(app, conn, wait());
    expect(frames[0]).toMatchObject({ status: 429 });
  });

  it("reads a remote host's log for a session placed there", async () => {
    const setupLog = vi.fn().mockResolvedValue({ content: "remote npm ERR!", truncated: false });
    vi.spyOn(remoteClientModule, "getRemoteHostClient").mockReturnValue({
      sessions: { setupLog },
    } as unknown as ReturnType<typeof remoteClientModule.getRemoteHostClient>);
    const { app, conn, frames, id } = await setup("failed", "h1");
    await dispatch(app, conn, wait());
    expect(frames[0]).toMatchObject({
      result: { status: "failed", timedOut: false, logTail: "remote npm ERR!" },
    });
    expect(setupLog).toHaveBeenCalledWith(String(id));
  });

  it("a disconnected caller gets no reply and leaves no timer or listener behind", async () => {
    const { app, conn } = await setup("running");
    const listeners = new Set<() => void>();
    const frames: unknown[] = [];
    conn.send = (m) => void frames.push(m);
    conn.onClose = (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    };
    vi.useFakeTimers();
    const pending = dispatch(app, conn, wait());
    await vi.advanceTimersByTimeAsync(1500);
    const whileWaiting = vi.getTimerCount();
    for (const listener of listeners) listener();
    await pending;
    expect(frames).toEqual([]);
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(whileWaiting - 1);
    expect(conn.activeWaits).toBe(0);
  });
});
