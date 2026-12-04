import { describe, it, expect, vi } from "vitest";
// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" — see mock-pty.ts's header comment for
// the empirically confirmed hoisting/ordering failure mode.
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import {
  mockProjectsSpawn,
  useProjectsDb,
  useBlockSessionsDir,
} from "../helpers/projects-routes.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

import { buildTestApp } from "../helpers/app.js";
import { seedHostResponse } from "../helpers/hosts.js";

// Session creation spawns a real OS process (systemd-run) via PtyManager;
// only `systemd-run` is faked — see mockProjectsSpawn's doc comment in
// test/helpers/projects-routes.ts for why nothing broader is.
vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (orig) => mockProjectsSpawn(await orig()));

const { buildApp } = await import("../../src/app.js");

describe("projects route", () => {
  useProjectsDb("launchers");

  describe("GET /api/projects/:id/dock", () => {
    // Issue #525's cascade recurred here (a different trigger: a 5s
    // testTimeout hit on a loaded CI runner, not an unguarded throw) — a
    // test that never reaches its own `await app.close()` used to leak a
    // live hooks.sock listener that every *later* buildApp() in the whole
    // file failed against with a misleading SocketAlreadyListeningError.
    // Same containment as the "webhook registration" describe block in
    // projects-webhooks.test.ts: this block's own SESSIONS_DIR plus an
    // afterEach that closes every tracked app unconditionally, confining any
    // future leak to this block.
    useBlockSessionsDir();

    // The apps this block builds are closed by buildTestApp()'s
    // onTestFinished callback, which also asserts their hooks.sock is gone
    // — the same guarantee this block's own afterEach used to give by
    // closing every tracked app itself (issue #525's containment).

    it("404s for an unknown project", async () => {
      const app = await buildTestApp();
      const res = await app.inject({ method: "GET", url: "/api/projects/999999/dock" });
      expect(res.statusCode).toBe(404);
    });

    it("returns [] for a project with no .crs/dock.json", async () => {
      const projectCwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-dock-empty-"));
      const app = await buildTestApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { createDir: true, allowDuplicate: true, name: "no-dock", cwd: projectCwd },
      });

      const res = await app.inject({
        method: "GET",
        url: `/api/projects/${created.json().id}/dock`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([]);

      fs.rmSync(projectCwd, { recursive: true, force: true });
    });

    it("reads the project's own .crs/dock.json controls", async () => {
      const projectCwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-dock-with-controls-"));
      fs.mkdirSync(path.join(projectCwd, ".crs"));
      fs.writeFileSync(
        path.join(projectCwd, ".crs", "dock.json"),
        JSON.stringify({
          controls: [
            { id: "dev-server", title: "Dev Server", command: "npm run dev", height: 200 },
          ],
        }),
      );

      const app = await buildTestApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { createDir: true, allowDuplicate: true, name: "with-dock", cwd: projectCwd },
      });

      const res = await app.inject({
        method: "GET",
        url: `/api/projects/${created.json().id}/dock`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([
        { id: "dev-server", title: "Dev Server", command: "npm run dev", height: 200 },
      ]);

      fs.rmSync(projectCwd, { recursive: true, force: true });
    });
  });

  describe("multi-host (issue #26)", () => {
    it("503s actions/dock for a project on an unreachable remote host", async () => {
      const app = await buildApp();
      const host = await seedHostResponse(app, {
        name: "box-3",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      const project = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          allowDuplicate: true,
          name: "remote-actions",
          cwd: "/x",
          hostId: host.json().id,
        },
      });
      const projectId = project.json().id;

      const actions = await app.inject({
        method: "GET",
        url: `/api/projects/${projectId}/actions`,
      });
      expect(actions.statusCode).toBe(503);

      const dock = await app.inject({ method: "GET", url: `/api/projects/${projectId}/dock` });
      expect(dock.statusCode).toBe(503);

      await app.close();
    });
  });
});
