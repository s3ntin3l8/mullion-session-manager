import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" — see mock-pty.ts's header comment.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type * as ChildProcess from "node:child_process";

// settings.mcpServers, end to end through a real spawn: the primary reads the
// stored map once and hands the ENABLED entries (`${VAR}` unresolved) to the
// Session, which is what the claude-code and codex adapters read.
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");

const tmpDb = path.join(os.tmpdir(), `session-lifecycle-mcp-servers-test-${process.pid}.db`);

async function waitUntil(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 50; i++) {
    if (await check()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("condition never became true");
}

describe("session-lifecycle.ts — settings.mcpServers → Session.mcpServers", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  type App = Awaited<ReturnType<typeof buildApp>>;

  async function spawnSession(app: App, name: string) {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name, cwd: projectDir },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId: project.json().id, command: "bash" },
    });
    expect(res.statusCode).toBe(201);
    const id = String(res.json().id);
    await waitUntil(() => app.pty.get(id)?.isAlive === true);
    return app.pty.get(id)!;
  }

  it("is absent when nothing is configured", async () => {
    const app = await buildApp();
    expect((await spawnSession(app, "mcp-none")).mcpServers).toBeUndefined();
    await app.close();
  });

  it("carries the enabled servers, unresolved, and not the disabled ones", async () => {
    const app = await buildApp();
    const patch = await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: {
        mcpServers: {
          on: { command: "node", env: { T: "${SOME_TOKEN}" } },
          off: { enabled: false, command: "node" },
        },
      },
    });
    expect(patch.statusCode).toBe(200);
    const session = await spawnSession(app, "mcp-some");
    expect(session.mcpServers).toEqual({
      on: { enabled: true, command: "node", env: { T: "${SOME_TOKEN}" } },
    });
    await app.close();
  });
});
