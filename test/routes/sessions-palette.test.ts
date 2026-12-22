import { describe, it, expect, afterEach, vi } from "vitest";
// Must come before any import below that could load "node-pty" or
// "node:child_process" (see test/helpers/sessions-routes.ts, which this mirrors).
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import { createProject, createSession, waitUntil } from "../helpers/sessions-routes.js";
import { buildTestApp } from "../helpers/app.js";
import type * as ChildProcess from "node:child_process";
import {
  resetTerminalPalette,
  setTerminalPalette,
} from "../../src/services/terminal-query-reply.js";

const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockChildProcessSpawn(await importOriginal<typeof ChildProcess>(), { passthrough: ["git"] }),
);

const DARK = { foreground: "#abb2bf", background: "#282c34", cursor: "#528bff" };
const LIGHT = { foreground: "#1d1d1d", background: "#f2f2f2", cursor: "#1d1d1d" };

// #2528 — two dashboards on different schemes (`theme: "system"` resolves per
// browser): the one that creates a session decides its startup color answer,
// not whichever PUT /api/terminal/palette landed last.
describe("POST /api/sessions palette", () => {
  afterEach(() => resetTerminalPalette());

  async function spawnWith(palette: unknown) {
    const app = await buildTestApp();
    const projectId = await createProject(app);
    setTerminalPalette(DARK);
    const before = ptyMock.spawnedPtys.length;
    const res = await createSession(app, projectId, palette ? { palette } : {});
    return { res, before };
  }

  it("answers the startup color query from the creating dashboard's palette", async () => {
    const { res, before } = await spawnWith(LIGHT);
    expect(res.statusCode).toBe(201);
    await waitUntil(() => ptyMock.spawnedPtys.length > before);
    const pty = ptyMock.spawnedPtys[ptyMock.spawnedPtys.length - 1];
    pty.emitData("\x1b]11;?\x07");
    expect(pty.write).toHaveBeenCalledWith("\x1b]11;rgb:f2f2/f2f2/f2f2\x07");
  });

  it("falls back to the process-wide palette when the request carries none", async () => {
    const { res, before } = await spawnWith(undefined);
    expect(res.statusCode).toBe(201);
    await waitUntil(() => ptyMock.spawnedPtys.length > before);
    const pty = ptyMock.spawnedPtys[ptyMock.spawnedPtys.length - 1];
    pty.emitData("\x1b]11;?\x07");
    expect(pty.write).toHaveBeenCalledWith("\x1b]11;rgb:2828/2c2c/3434\x07");
  });

  // #1339 — a child spawned by MCP/CLI sends no palette.
  it("answers a child without a palette from its parent's creation palette", async () => {
    const PARENT = { foreground: "#000000", background: "#fdf6e3", cursor: "#000000" };
    const app = await buildTestApp();
    const projectId = await createProject(app);
    setTerminalPalette(LIGHT);
    const parent = await createSession(app, projectId, { palette: PARENT });
    // Drops the parent's short-lived startup cache and moves the fallback on.
    resetTerminalPalette();
    setTerminalPalette(DARK);
    const before = ptyMock.spawnedPtys.length;
    const child = await createSession(app, projectId, { parentSessionId: parent.json().id });
    expect(child.statusCode).toBe(201);
    expect(child.json()).toMatchObject({ startTheme: "light" });
    expect(child.json()).not.toHaveProperty("startPalette");
    await waitUntil(() => ptyMock.spawnedPtys.length > before);
    const pty = ptyMock.spawnedPtys[ptyMock.spawnedPtys.length - 1];
    pty.emitData("\x1b]11;?\x07");
    expect(pty.write).toHaveBeenCalledWith("\x1b]11;rgb:fdfd/f6f6/e3e3\x07");
  });

  it("gives a child of a parent with no palette the process-wide one", async () => {
    const app = await buildTestApp();
    const projectId = await createProject(app);
    const parent = await createSession(app, projectId, {});
    expect(parent.json()).toMatchObject({ startTheme: null });
    setTerminalPalette(DARK);
    const child = await createSession(app, projectId, { parentSessionId: parent.json().id });
    expect(child.json()).toMatchObject({ startTheme: "dark" });
  });

  it("rejects a malformed palette", async () => {
    const { res } = await spawnWith({ foreground: "red" });
    expect(res.statusCode).toBe(400);
  });
});
