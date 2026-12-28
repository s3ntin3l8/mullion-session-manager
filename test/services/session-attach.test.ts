// Issue #4433 — a terminal attach connects to a running program; it never
// starts one.
import { describe, it, expect, afterAll, beforeAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import net from "node:net";
import { once } from "node:events";
import { WebSocket } from "ws";
import type * as ChildProcess from "node:child_process";
import type * as BootId from "../../src/services/host-boot-id.js";
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";

const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockChildProcessSpawn(await importOriginal<typeof ChildProcess>(), { passthrough: ["git"] }),
);
vi.mock("../../src/services/host-boot-id.js", async (importOriginal) => ({
  ...(await importOriginal<typeof BootId>()),
  readHostBootId: () => "this-boot",
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const githubAuth = await import("../../src/services/session-github-auth.js");
const { createSessionRecord } = await import("../../src/services/session-lifecycle.js");
const { reconcileExitedSessions } = await import("../../src/services/session-reconciler.js");
const { sessionSocketPath } = await import("../../src/services/scope/dtach.js");

const tmpDb = path.join(os.tmpdir(), `terminal-connect-only-${process.pid}.db`);
type App = Awaited<ReturnType<typeof buildApp>>;

describe("a terminal attach only connects", () => {
  let app: App;
  const servers: net.Server[] = [];
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const server of servers.splice(0)) server.close();
    for (const client of app.websocketServer.clients) client.terminate();
    await app.close();
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  async function listen() {
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    return (app.server.address() as net.AddressInfo).port;
  }

  async function createProject() {
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
    });
    return res.json().id as number;
  }

  /** An active row nothing in this process tracks: what a restart leaves. */
  async function untrackedRow() {
    const projectId = await createProject();
    const [row] = app.db
      .insert(sessions)
      .values({ projectId, command: "bash", createdAt: new Date(Date.now() - 60_000) })
      .returning()
      .all();
    return row!.id;
  }

  function attach(port: number, id: number) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal?sessionId=${id}`);
    const text: unknown[] = [];
    ws.on("message", (data, isBinary) => {
      if (!isBinary) text.push(JSON.parse(String(data)));
    });
    ws.on("error", () => {});
    const closed = new Promise<void>((resolve) => ws.on("close", () => resolve()));
    return { ws, text, closed };
  }

  const liveness = (state: "alive" | "dead" | "unknown") =>
    vi.spyOn(app.pty, "isMasterAliveState").mockResolvedValue(state);

  async function listenOnMaster(id: number) {
    const server = net.createServer((c) => c.destroy());
    servers.push(server);
    server.listen(sessionSocketPath(app.pty.sessionsDir, String(id)));
    await once(server, "listening");
  }

  it("reports the exit of a dead scope and starts nothing", async () => {
    const port = await listen();
    const id = await untrackedRow();
    liveness("dead");
    const before = ptyMock.spawnedPtys.length;

    const { text, closed } = attach(port, id);
    await closed;

    expect(text).toEqual([{ type: "exited" }]);
    expect(ptyMock.spawnedPtys.length).toBe(before);
    expect(app.pty.get(String(id))).toBeUndefined();
  });

  it("closes without reporting an exit when liveness is unknown", async () => {
    const port = await listen();
    const id = await untrackedRow();
    liveness("unknown");

    const { text, closed } = attach(port, id);
    await closed;

    expect(text).toEqual([]);
    expect(app.pty.get(String(id))).toBeUndefined();
  });

  it("evicts the Session when the master dies after the liveness check", async () => {
    const port = await listen();
    const id = await untrackedRow();
    liveness("alive"); // but no dtach socket exists

    const { text, closed } = attach(port, id);
    await closed;

    expect(text).toEqual([{ type: "exited" }]);
    expect(app.pty.get(String(id))).toBeUndefined();
  });

  it("attaches a surviving scope and keeps the frames sent while checking", async () => {
    const port = await listen();
    const id = await untrackedRow();
    await listenOnMaster(id);
    let answer!: (state: "alive") => void;
    const check = vi
      .spyOn(app.pty, "isMasterAliveState")
      .mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const before = ptyMock.spawnedPtys.length;

    const { ws, text } = attach(port, id);
    await once(ws, "open");
    ws.send(JSON.stringify({ type: "resize", cols: 111, rows: 33 }));
    ws.send(Buffer.from("typed early"));
    await vi.waitFor(() => expect(check).toHaveBeenCalled());
    // Both frames are through the loopback socket before the answer.
    await new Promise((resolve) => setTimeout(resolve, 50));
    answer("alive");

    await vi.waitFor(() =>
      expect(text).toContainEqual(expect.objectContaining({ type: "geometry", cols: 111 })),
    );
    expect(ptyMock.spawnedPtys.length).toBe(before + 1);
    expect(ptyMock.spawnedPtys.at(-1)!.write).toHaveBeenCalledWith("typed early");
    ws.close();
  });

  it("tells every attached client the size, and a newcomer that it is not alone", async () => {
    const port = await listen();
    const id = await untrackedRow();
    await listenOnMaster(id);
    liveness("alive");
    const geometry = (others?: boolean, cols = 80) =>
      expect.objectContaining({ type: "geometry", cols, ...(others !== undefined && { others }) });

    const first = attach(port, id);
    await vi.waitFor(() => expect(first.text).toEqual([geometry(false)]));
    const second = attach(port, id);
    await vi.waitFor(() => expect(second.text).toEqual([geometry(true)]));

    second.ws.send(JSON.stringify({ type: "resize", cols: 111, rows: 33 }));
    await vi.waitFor(() => {
      expect(first.text.at(-1)).toEqual(geometry(undefined, 111));
      expect(second.text.at(-1)).toEqual(geometry(undefined, 111));
    });
    first.ws.close();
    second.ws.close();
  });

  it("drops input past the queue cap while liveness is being read", async () => {
    const port = await listen();
    const id = await untrackedRow();
    await listenOnMaster(id);
    let answer!: (state: "alive") => void;
    const check = vi
      .spyOn(app.pty, "isMasterAliveState")
      .mockReturnValue(new Promise((resolve) => (answer = resolve)));

    const { ws, text } = attach(port, id);
    await once(ws, "open");
    ws.send(Buffer.from("kept"));
    ws.send(Buffer.alloc(64 * 1024, "x"));
    await vi.waitFor(() => expect(check).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    answer("alive");

    await vi.waitFor(() =>
      expect(text).toContainEqual(expect.objectContaining({ type: "geometry" })),
    );
    expect(ptyMock.spawnedPtys.at(-1)!.write.mock.calls).toEqual([["kept"]]);
    ws.close();
  });

  it("leaves a launch in progress its own prompt", async () => {
    const port = await listen();
    const projectId = await createProject();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const auth = vi.spyOn(githubAuth, "resolveSessionGithubAuth").mockImplementation(async () => {
      await held;
      return { mode: "task" };
    });
    const getOrCreate = vi.spyOn(app.pty, "getOrCreate");
    const created = createSessionRecord(app, {
      projectId,
      command: "claude",
      initialPrompt: "do the work",
    });
    await vi.waitFor(() => expect(auth).toHaveBeenCalled());
    const row = app.db.select().from(sessions).where(eq(sessions.projectId, projectId)).get()!;
    liveness("dead"); // no scope yet

    const { text, closed } = attach(port, row.id);
    await closed;
    expect(text).toEqual([]);
    expect(getOrCreate).not.toHaveBeenCalled();

    release();
    expect((await created).ok).toBe(true);
    expect(getOrCreate).toHaveBeenCalledWith(
      expect.objectContaining({ initialPrompt: "do the work" }),
    );
  });

  it("leaves a rebooted session for the reconciler to mark interrupted", async () => {
    const port = await listen();
    const id = await untrackedRow();
    fs.writeFileSync(
      path.join(app.pty.sessionsDir, `${id}.state.json`),
      JSON.stringify({ v: 1, state: { hostBootId: "previous-boot" } }),
    );
    liveness("dead");
    vi.spyOn(app.pty, "isMasterAliveStateBatch").mockImplementation(async (ids) =>
      Object.fromEntries(ids.map((i) => [i, "dead" as const])),
    );

    await attach(port, id).closed;
    await reconcileExitedSessions(app);

    const row = app.db.select().from(sessions).where(eq(sessions.id, id)).get()!;
    expect(row.status).toBe("exited");
    expect(row.interruptedAt).not.toBeNull();
  });
});
