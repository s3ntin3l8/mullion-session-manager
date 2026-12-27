import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { seedAgentIdentity, clearAgentIdentity } from "../helpers/internal-routes.js";
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import type * as ChildProcess from "node:child_process";
import { agentAuth } from "../helpers/agent-identity.js";

const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockChildProcessSpawn(await importOriginal<typeof ChildProcess>(), { passthrough: ["git"] }),
);

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { resetHostBootIdForTest } = await import("../../src/services/host-boot-id.js");
const { acceptAttachStream } = await import("../../src/services/internal-streams.js");

const tmpDb = path.join(os.tmpdir(), `internal-sessions-restore-info-test-${process.pid}.db`);

describe("restore after a reboot, on the agent", () => {
  let projectsRoot: string;
  let openApp: Awaited<ReturnType<typeof buildApp>> | undefined;
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    projectsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "restore-info-root-"));
    process.env.MULLION_ROLE = "agent";
    seedAgentIdentity();
    process.env.PROJECTS_ROOTS = projectsRoot;
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    fs.rmSync(projectsRoot, { recursive: true, force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_ROLE;
    clearAgentIdentity();
    delete process.env.PROJECTS_ROOTS;
  });
  beforeEach(() => resetHostBootIdForTest("boot-now"));
  afterEach(async () => {
    await openApp?.close();
    openApp = undefined;
    vi.restoreAllMocks();
    resetHostBootIdForTest(undefined);
  });

  async function open() {
    openApp = await buildApp();
    return openApp;
  }

  async function post(url: string, payload: Record<string, unknown>) {
    const app = openApp ?? (await open());
    return app.inject({ method: "POST", url, headers: agentAuth(app), payload });
  }

  async function restoreInfo(states: Record<string, Record<string, unknown>>, ids: string[]) {
    const app = await open();
    for (const [id, state] of Object.entries(states)) {
      fs.writeFileSync(
        path.join(app.config.SESSIONS_DIR, `${id}.state.json`),
        JSON.stringify({ v: 1, launchedAtVersion: "x", state }),
      );
    }
    return post("/internal/sessions/restore-info", { ids });
  }

  it("claims a reboot only where both boot ids are known and differ", async () => {
    const res = await restoreInfo(
      {
        "8101": { hostBootId: "boot-old", agentSessionId: "conv-1" },
        "8102": { hostBootId: "boot-now", agentSessionId: "conv-2" },
        "8103": { agentSessionId: "conv-3" },
      },
      ["8101", "8102", "8103", "8104"],
    );

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      "8101": { rebooted: true, agentSessionId: "conv-1" },
      "8102": { rebooted: false, agentSessionId: "conv-2" },
      "8103": { rebooted: false, agentSessionId: "conv-3" },
      "8104": { rebooted: false, agentSessionId: null },
    });
  });

  it("claims no reboot on a host that cannot read its boot id", async () => {
    resetHostBootIdForTest(null);

    const res = await restoreInfo({ "8105": { hostBootId: "boot-old" } }, ["8105"]);

    expect(res.json()).toEqual({ "8105": { rebooted: false, agentSessionId: null } });
  });

  async function attach(id: string, hostBootId: string) {
    const app = await open();
    fs.writeFileSync(
      path.join(app.config.SESSIONS_DIR, `${id}.state.json`),
      JSON.stringify({ v: 1, launchedAtVersion: "x", state: { hostBootId } }),
    );
    vi.spyOn(app.pty, "isMasterAliveState").mockResolvedValue("alive");
    const getOrCreate = vi
      .spyOn(app.pty, "getOrCreate")
      .mockReturnValue({ spawnOutcome: async () => {}, isAlive: false } as never);
    const socket = { OPEN: 1, readyState: 1, send: vi.fn(), close: vi.fn(), on: vi.fn() };
    acceptAttachStream(app, socket as never, { id, cwd: projectsRoot, command: "bash" });
    return { getOrCreate, socket };
  }

  it("ends an attach to a session the reboot killed instead of starting it again", async () => {
    const { getOrCreate, socket } = await attach("8108", "boot-old");

    expect(getOrCreate).not.toHaveBeenCalled();
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: "exited" }));
    expect(socket.close).toHaveBeenCalled();
  });

  it("attaches as before to a session from this boot", async () => {
    const { getOrCreate, socket } = await attach("8109", "boot-now");

    await vi.waitFor(() =>
      expect(getOrCreate).toHaveBeenCalledWith(expect.objectContaining({ reattachOnly: true })),
    );
    expect(socket.send).not.toHaveBeenCalled();
  });

  const launch = (id: string, resumeAgentSessionId: string) =>
    post("/internal/sessions", {
      id,
      cwd: projectsRoot,
      command: "claude",
      cols: 80,
      rows: 24,
      resumeAgentSessionId,
    });

  it("launches with the conversation id it was sent", async () => {
    const app = await open();
    const getOrCreate = vi.spyOn(app.pty, "getOrCreate");

    const res = await launch("8106", "conv-abc");

    expect(res.statusCode).toBe(201);
    expect(getOrCreate).toHaveBeenCalledWith(
      expect.objectContaining({ resumeAgentSessionId: "conv-abc" }),
    );
  });

  it("refuses a conversation id the CLI would read as an option", async () => {
    const app = await open();
    const getOrCreate = vi.spyOn(app.pty, "getOrCreate");

    const res = await launch("8107", "--dangerously-skip-permissions");

    expect(res.statusCode).toBe(400);
    expect(getOrCreate).not.toHaveBeenCalled();
  });
});
