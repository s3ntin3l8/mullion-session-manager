import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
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
// What dtach's socket answers when the session's own spawn probes it.
vi.mock("../../src/services/unix-socket.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  probeSocket: async (p: string) => (p.includes("7104") ? "dead" : "live"),
}));
const { replaySpy } = vi.hoisted(() => ({ replaySpy: vi.fn().mockResolvedValue(undefined) }));
const { claudeReplaySpy } = vi.hoisted(() => ({
  claudeReplaySpy: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/claude-stop-replay.js", () => ({
  replayClaudeStopSince: claudeReplaySpy,
}));
vi.mock("../../src/services/codex-stop-replay.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  replayCodexStopSince: replaySpy,
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");

const tmpDb = path.join(os.tmpdir(), `internal-sessions-reattach-test-${process.pid}.db`);

// #3175 — the primary's heal of a session an agent restart left untracked.
// The agent must never launch a program for it: a dead master is a 409.
describe("POST /internal/sessions with reattachOnly (agent role)", () => {
  let projectsRoot: string;
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    projectsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-sessions-reattach-root-"));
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

  async function reattach(id: string, liveness: "alive" | "dead" | "unknown", extra = {}) {
    const app = await buildApp();
    vi.spyOn(app.pty, "isMasterAliveState").mockResolvedValue(liveness);
    const before = ptyMock.spawnedPtys.length;
    const res = await app.inject({
      method: "POST",
      url: "/internal/sessions",
      headers: agentAuth(app),
      payload: {
        id,
        cwd: projectsRoot,
        command: "bash",
        cols: 80,
        rows: 24,
        reattachOnly: true,
        ...extra,
      },
    });
    return { app, res, launched: ptyMock.spawnedPtys.length > before };
  }

  it("refuses with 409 and launches nothing when the session's master is dead", async () => {
    const { app, res, launched } = await reattach("7101", "dead", { replayStopSince: 5 });
    expect(res.statusCode).toBe(409);
    expect(launched).toBe(false);
    expect(app.pty.get("7101")).toBeUndefined();
    expect(replaySpy).not.toHaveBeenCalled();
    await app.close();
  });

  it("answers 503, never 409, when liveness cannot be verified", async () => {
    const { app, res, launched } = await reattach("7102", "unknown");
    expect(res.statusCode).toBe(503);
    expect(launched).toBe(false);
    await app.close();
  });

  it("re-tracks a surviving master and replays a dropped turn end since the claim", async () => {
    const { app, res } = await reattach("7103", "alive", { replayStopSince: 1234 });
    expect(res.statusCode).toBe(201);
    expect(app.pty.get("7103")).toBeDefined();
    expect(replaySpy).toHaveBeenCalledWith(expect.anything(), "7103", 1234);
    expect(claudeReplaySpy).toHaveBeenCalledWith(expect.anything(), "7103", 1234);
    await app.close();
  });

  it("refuses with 409 and launches nothing when the master dies after the liveness check", async () => {
    const { app, res, launched } = await reattach("7104", "alive");
    expect([res.statusCode, launched, app.pty.get("7104")]).toEqual([409, false, undefined]);
    await app.close();
  });
});
