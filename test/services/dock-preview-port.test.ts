import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
// Must precede any import that could load "node-pty"/"node:child_process" —
// see mock-pty.ts's header comment.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import net from "node:net";
import type { AddressInfo } from "node:net";
import type * as ChildProcess from "node:child_process";
import { DELETE, GET, PATCH, POST } from "../helpers/inject.js";

// #4839 — a `preview` control started directly (POST /api/sessions, as every
// Dock, sidebar and agent start is) gets its `PORT` here. The remote-host case
// is in branch-preview-remote-host.test.ts.
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockChildProcessSpawn(await importOriginal<typeof ChildProcess>(), { passthrough: ["git"] }),
);

const { buildApp } = await import("../../src/app.js");
const { sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const { dockSessionIdsByProject } = await import("../../src/services/project-store.js");
const { listBrowserDestinations } = await import("../../src/services/browser-destinations.js");

function listen(): Promise<net.Server> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

describe("PORT for a preview control started directly", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dock-preview-port-"));
  const busy: net.Server[] = [];
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    app = await buildApp();
  });
  afterAll(async () => {
    await app.close();
    for (const s of busy) s.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  function writeDock(controls: unknown[]) {
    fs.mkdirSync(path.join(cwd, ".crs"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".crs", "dock.json"), JSON.stringify({ controls }));
  }

  async function projectFor(devServerUrl?: string) {
    const res = await POST(app, "/api/projects", {
      allowDuplicate: true,
      name: `p-${Math.random()}`,
      cwd,
    });
    const id = res.json().id as number;
    if (devServerUrl) await PATCH(app, `/api/projects/${id}`, { devServerUrl });
    return id;
  }

  const envOf = (id: number): Record<string, string> =>
    JSON.parse(app.db.select().from(sessions).where(eq(sessions.id, id)).get()!.env ?? "{}");
  const start = (projectId: number, extra: Record<string, unknown> = {}) =>
    POST(app, "/api/sessions", {
      projectId,
      command: "npm run dev",
      kind: "dock",
      dockControlId: "dev",
      ...extra,
    });
  const control = { id: "dev", title: "Dev", command: "npm run dev" };

  it("picks a free port, again on a restart, and never offers it as the dev server", async () => {
    writeDock([{ ...control, preview: true }]);
    busy.push(await listen());
    // A busy dev-server port is not the preview control's: it starts on its own.
    const projectId = await projectFor(String((busy.at(-1)!.address() as AddressInfo).port));

    const first = await start(projectId, { env: { FOO: "1" } });
    expect(first.statusCode).toBe(201);
    const env = envOf(first.json().id);
    expect(env).toMatchObject({ FOO: "1", MULLION_PICKED_PORT: "1" });
    expect(Number(env.PORT)).toBeGreaterThan(0);
    expect(dockSessionIdsByProject(app).has(projectId)).toBe(false);
    // Still listed as running, so its Dock row offers "Open in browser".
    ptyMock.spawnedPtys.at(-1)!.emitData("  Local:   http://localhost:6006/\n");
    expect((await listBrowserDestinations(app, projectId))!.destinations).toContainEqual(
      expect.objectContaining({ key: `dock:${first.json().id}` }),
    );

    await DELETE(app, `/api/sessions/${first.json().id}`);
    const again = await start(projectId);
    expect(again.statusCode).toBe(201);
    expect(Number(envOf(again.json().id).PORT)).toBeGreaterThan(0);
  });

  it("uses the control's own port, which may be offered as the dev server", async () => {
    const server = await listen();
    const port = (server.address() as AddressInfo).port;
    await new Promise((r) => server.close(r));
    writeDock([{ ...control, preview: true, port }]);
    const projectId = await projectFor();

    const res = await start(projectId);
    expect(envOf(res.json().id)).toEqual({ PORT: String(port) });
    expect(dockSessionIdsByProject(app).has(projectId)).toBe(true);
  });

  it("tolerates a session row whose env is not JSON", async () => {
    writeDock([{ ...control, preview: true }]);
    const projectId = await projectFor();
    const corrupt = (await start(projectId)).json().id as number;
    app.db.update(sessions).set({ env: "{not json" }).where(eq(sessions.id, corrupt)).run();

    expect((await start(projectId)).statusCode).toBe(201);
    expect((await GET(app, "/api/projects")).statusCode).toBe(200);
  });

  it("adds no PORT without preview, and still refuses a client's own", async () => {
    writeDock([control]);
    const projectId = await projectFor();

    const res = await start(projectId);
    expect(res.statusCode).toBe(201);
    expect(envOf(res.json().id)).toEqual({});
    const refused = await start(projectId, { env: { PORT: "1234" } });
    expect(refused.statusCode).toBe(400);
  });
});
