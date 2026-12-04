import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { buildTestApp } from "../helpers/app.js";
import { makeConnectionState } from "../helpers/control-socket.js";
import { dispatch } from "../../src/plugins/control-socket.js";
import { projects, sessions } from "../../src/db/schema.js";

// #3051 — a session may list, start and stop the Docker log monitors of its
// OWN project through `docks.*`; Compose stack actions stay out of reach.
const state = vi.hoisted(() => ({
  calls: [] as Record<string, unknown>[],
  live: "idle",
  services: [] as Record<string, unknown>[],
}));
vi.mock("../../src/services/docker-service-detect.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getComposeServices: async () => state.services,
    isDockerComposeAvailable: async () => true,
  };
});
vi.mock("../../src/services/session-live-info.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    withLiveStatus: vi.fn(async (_app: unknown, row: object) => ({
      ...row,
      sessionStatus: state.live,
    })),
  };
});
vi.mock("../../src/services/session-lifecycle.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    // Records what the launch asked for and inserts a row, with no real spawn.
    createSessionRecord: vi.fn(
      async (app: FastifyInstance, params: Record<string, unknown> & { projectId: number }) => {
        state.calls.push(params);
        const row = app.db
          .insert(sessions)
          .values({
            projectId: params.projectId,
            command: String(params.command),
            kind: "dock",
            name: (params.name as string | undefined) ?? null,
            dockControlId: params.dockControlId as string | undefined,
          })
          .returning()
          .get();
        const project = app.db
          .select()
          .from(projects)
          .where(eq(projects.id, params.projectId))
          .get();
        return { ok: true, row, project };
      },
    ),
    killSession: vi.fn(async (app: FastifyInstance, id: number) =>
      app.db
        .update(sessions)
        .set({ status: "killed" })
        .where(eq(sessions.id, id))
        .returning()
        .get(),
    ),
  };
});

const service = (workingDir: string, composeProject: string) => ({
  composeProject,
  service: "web",
  containerName: `${composeProject}-web-1`,
  workingDir,
  state: "running",
  status: "Up 2 hours",
  imageRef: "ghcr.io/example/web:edge",
  imageId: "sha256:0000",
  buildable: false,
  pullable: true,
  composeResolvable: true,
  configFiles: [],
  envFile: null,
  configHash: "hash",
});

describe("docks.* ops on Docker log monitors (#3051)", () => {
  let cwdA: string;
  let cwdB: string;
  beforeEach(() => {
    state.calls.length = 0;
    state.live = "idle";
    cwdA = fs.mkdtempSync(path.join(os.tmpdir(), "docks-docker-a-"));
    cwdB = fs.mkdtempSync(path.join(os.tmpdir(), "docks-docker-b-"));
    fs.mkdirSync(path.join(cwdA, ".crs"));
    fs.writeFileSync(
      path.join(cwdA, ".crs", "dock.json"),
      JSON.stringify({ controls: [{ id: "dev-server", title: "Dev", command: "make dev" }] }),
    );
    state.services = [service(cwdA, "alpha"), service(cwdB, "beta")];
  });
  let lastApp: FastifyInstance | undefined;
  afterEach(async () => {
    // The stored Docker-services setting outlives the app: switch it back on
    // (afterEach runs before buildTestApp's onTestFinished close).
    await lastApp?.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { dock: { dockerServices: true } },
    });
    lastApp = undefined;
    fs.rmSync(cwdA, { recursive: true, force: true });
    fs.rmSync(cwdB, { recursive: true, force: true });
  });

  async function setup() {
    const app = await buildTestApp();
    lastApp = app;
    await app.ready();
    const mk = (name: string, cwd: string) =>
      Number(app.db.insert(projects).values({ name, cwd }).run().lastInsertRowid);
    const projectA = mk("a", cwdA);
    const projectB = mk("b", cwdB);
    const agentSession = String(
      Number(
        app.db.insert(sessions).values({ projectId: projectA, command: "claude", cwd: cwdA }).run()
          .lastInsertRowid,
      ),
    );
    const { conn, frames } = makeConnectionState("session", agentSession);
    const call = async (op: string, body: Record<string, unknown>) => {
      await dispatch(app, conn, { id: frames.length + 1, op, body });
      return frames[frames.length - 1]!;
    };
    return { app, projectA, projectB, call };
  }

  const LOGS_ID = "docker:alpha:web";
  const status = (app: FastifyInstance, id: number) =>
    app.db.select().from(sessions).where(eq(sessions.id, id)).get()?.status;

  it("lists the project's own log monitor beside its dock.json controls", async () => {
    const { call } = await setup();
    const listed = await call("docks.list", {});
    expect(listed).toMatchObject({ ok: true, status: 200 });
    const result = listed.result as { id: string; source?: string; running: unknown }[];
    expect(result.map((c) => [c.id, c.source, c.running])).toEqual([
      ["dev-server", undefined, null],
      [LOGS_ID, "docker", null],
    ]);
    expect(result[1]).toMatchObject({ docker: { containerName: "alpha-web-1" } });
  });

  it("starts the log tail as the Dock does, and reuses a running one", async () => {
    const { app, call } = await setup();
    const started = await call("docks.start", { dockControlId: LOGS_ID });
    expect(started).toMatchObject({ ok: true, status: 201 });
    const sessionId = (started.result as { sessionId: number }).sessionId;
    expect(state.calls).toEqual([
      expect.objectContaining({
        kind: "dock",
        name: "docker-logs:alpha-web-1",
        nameLocked: true,
        dockControlId: LOGS_ID,
      }),
    ]);
    expect(String(state.calls[0]!.command)).toContain("logs -f");

    const again = await call("docks.start", { dockControlId: LOGS_ID });
    expect(again).toMatchObject({ status: 200, result: { sessionId, reused: true } });
    expect(state.calls).toHaveLength(1);

    const listed = await call("docks.list", {});
    const row = (listed.result as { id: string; running: { sessionId: number } | null }[]).find(
      (c) => c.id === LOGS_ID,
    );
    expect(row?.running?.sessionId).toBe(sessionId);

    // A row whose process already died is reaped and started afresh.
    state.live = "exited";
    const fresh = await call("docks.start", { dockControlId: LOGS_ID });
    expect(fresh).toMatchObject({ status: 201 });
    expect(status(app, sessionId)).toBe("killed");
    expect(state.calls).toHaveLength(2);
  });

  it("logs and stop find the session by its docker-logs: name, however it was started", async () => {
    const { app, projectA, call } = await setup();
    expect(await call("docks.logs", { dockControlId: LOGS_ID })).toMatchObject({ status: 404 });
    // Started outside the docks ops (the old CLI path): no dock_control_id.
    const id = Number(
      app.db
        .insert(sessions)
        .values({
          projectId: projectA,
          command: "x",
          kind: "dock",
          name: "docker-logs:alpha-web-1",
        })
        .run().lastInsertRowid,
    );
    expect(await call("docks.logs", { dockControlId: LOGS_ID })).toMatchObject({
      ok: true,
      status: 200,
    });
    expect(await call("docks.stop", { dockControlId: LOGS_ID })).toMatchObject({
      ok: true,
      result: { sessionId: id },
    });
    expect(status(app, id)).toBe("killed");
    expect(await call("docks.stop", { dockControlId: LOGS_ID })).toMatchObject({
      ok: true,
      result: { sessionId: null },
    });
  });

  // #3813 — the tagged row is stopped as-is, even once discovery no longer
  // yields the control (service gone, Docker services off).
  it.each([
    ["discovery returns no services", async () => void (state.services = [])],
    [
      "Docker services are switched off",
      async (app: FastifyInstance) =>
        void (await app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { dock: { dockerServices: false } },
        })),
    ],
  ])("stop kills a started tail when %s", async (_label, breakDiscovery) => {
    const { app, call } = await setup();
    const started = await call("docks.start", { dockControlId: LOGS_ID });
    const sessionId = (started.result as { sessionId: number }).sessionId;
    expect((await call("docks.list", {})).result).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: LOGS_ID, source: "docker" })]),
    );
    await breakDiscovery(app);
    expect(await call("docks.stop", { dockControlId: LOGS_ID })).toMatchObject({
      ok: true,
      result: { sessionId },
    });
    expect(status(app, sessionId)).toBe("killed");
    // Already stopped: a second stop is a no-op, not a 404.
    expect(await call("docks.stop", { dockControlId: LOGS_ID })).toMatchObject({
      ok: true,
      result: { sessionId: null },
    });
    // A Docker id that was never started still needs discovery: 404.
    expect(await call("docks.stop", { dockControlId: "docker:alpha:db" })).toMatchObject({
      status: 404,
    });
    // A non-Docker id keeps the configured-control resolution.
    expect(await call("docks.stop", { dockControlId: "dev-server" })).toMatchObject({
      ok: true,
      result: { sessionId: null },
    });
    expect(await call("docks.stop", { dockControlId: "nope" })).toMatchObject({ status: 404 });
  });

  it("a second stop of a started tail returns null", async () => {
    const { call } = await setup();
    const started = await call("docks.start", { dockControlId: LOGS_ID });
    const sessionId = (started.result as { sessionId: number }).sessionId;
    expect(await call("docks.stop", { dockControlId: LOGS_ID })).toMatchObject({
      result: { sessionId },
    });
    expect(await call("docks.stop", { dockControlId: LOGS_ID })).toMatchObject({
      ok: true,
      result: { sessionId: null },
    });
  });

  it("refuses a Compose stack action and a branch/host target", async () => {
    const { app, projectA, call } = await setup();
    const stackId = Number(
      app.db
        .insert(sessions)
        .values({ projectId: projectA, command: "x", kind: "dock", name: "docker-stack:alpha" })
        .run().lastInsertRowid,
    );
    for (const dockControlId of ["docker-restart:alpha", "docker-stack:alpha", "docker-up:alpha"]) {
      for (const op of ["docks.start", "docks.stop", "docks.logs", "docks.switch"]) {
        const frame = await call(op, { dockControlId, branch: "main" });
        expect([op, dockControlId, frame.status]).toEqual([op, dockControlId, 404]);
      }
    }
    expect(status(app, stackId)).toBe("active");
    const branched = await call("docks.start", { dockControlId: LOGS_ID, branch: "main" });
    expect(branched).toMatchObject({ status: 400 });
    expect(state.calls).toHaveLength(0);
  });

  it("another project's log monitor is a 403; full scope names the project", async () => {
    const { app, projectB, call } = await setup();
    for (const op of ["docks.list", "docks.start", "docks.stop", "docks.logs"]) {
      const frame = await call(op, {
        projectId: String(projectB),
        dockControlId: "docker:beta:web",
      });
      expect([op, frame.status]).toEqual([op, 403]);
    }
    // Its id is not one of this project's controls either.
    expect(await call("docks.start", { dockControlId: "docker:beta:web" })).toMatchObject({
      status: 404,
    });
    expect(state.calls).toHaveLength(0);

    const full = makeConnectionState("full", null);
    await dispatch(app, full.conn, {
      id: 1,
      op: "docks.start",
      body: { projectId: String(projectB), dockControlId: "docker:beta:web" },
    });
    expect(full.frames[0]).toMatchObject({ ok: true, status: 201 });
    expect(state.calls[0]).toMatchObject({ projectId: projectB, name: "docker-logs:beta-web-1" });
  });

  it("lists no log monitor and starts none while Docker services are switched off", async () => {
    const { app, call } = await setup();
    const res = await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { dock: { dockerServices: false } },
    });
    expect(res.statusCode).toBe(200);
    const listed = await call("docks.list", {});
    expect((listed.result as { id: string }[]).map((c) => c.id)).toEqual(["dev-server"]);
    expect(await call("docks.start", { dockControlId: LOGS_ID })).toMatchObject({ status: 404 });
  });
});
