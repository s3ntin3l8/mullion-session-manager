// #4609 — an agent host runs the file-based usage-limit checks and the
// stale-state sweeps itself: it holds the sessions the primary cannot see.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type * as ChildProcess from "node:child_process";
import type { FastifyInstance } from "fastify";
// Must come before any import that could load "node-pty".
import { buildTestApp } from "../helpers/app.js";
import { seedAgentIdentity, clearAgentIdentity } from "../helpers/internal-routes.js";
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import { CLAUDE_SOFT_USAGE_LIMIT_SENTENCE } from "../../src/services/claude-usage-limit.js";
import { claudeProjectDirNames } from "../../src/services/session-transcript.js";
import { deriveSessionStatus } from "../../src/services/session-status.js";
import type { NotificationEvent } from "../../src/services/pty-manager.js";

vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

const TICK_MS = 30_000;
const originalCodexHome = process.env.CODEX_HOME;
const dirs: string[] = [];

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "agent-sweeps-"));
  dirs.push(dir);
  return dir;
}

async function agentApp(): Promise<FastifyInstance> {
  const app = await buildTestApp();
  await app.ready();
  expect(app.config.MULLION_ROLE).toBe("agent");
  expect(app.db).toBeUndefined();
  return app;
}

function open(app: FastifyInstance, id: string, command = "bash", extra: object = {}) {
  return app.pty.getOrCreate({ id, cwd: "/tmp", command, cols: 80, rows: 24, ...extra });
}

function limitedCodexRollout(): string {
  const dir = path.join(process.env.CODEX_HOME!, "sessions", "2026", "12", "26");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "rollout-a.jsonl");
  writeFileSync(
    file,
    `${JSON.stringify({
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: "turn-limit",
        completed_at: Math.floor(Date.now() / 1000),
        error: {
          message: "You've hit your usage limit, try again at 2030-01-02T10:00:00.000Z.",
          codex_error_info: "usage_limit_exceeded",
        },
      },
    })}\n`,
  );
  return file;
}

function stopFailures(app: FastifyInstance): NotificationEvent[] {
  return app.pty.listEvents().filter((event) => event.kind === "stop_failure");
}

describe("per-host sweeps on an agent host (#4609)", () => {
  beforeEach(() => {
    process.env.MULLION_ROLE = "agent";
    seedAgentIdentity();
    process.env.CODEX_HOME = scratch();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete process.env.MULLION_ROLE;
    clearAgentIdentity();
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("reports a Codex limit once, as rate_limited even with a subagent running", async () => {
    const app = await agentApp();
    const session = open(app, "46091");
    app.pty.emitHookEvent("46091", { kind: "subagent", state: "started" });
    app.pty.setCodexTranscriptPath("46091", limitedCodexRollout());

    for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(TICK_MS);

    expect(stopFailures(app)).toHaveLength(1);
    expect(stopFailures(app)[0]!.payload).toMatchObject({
      errorType: "rate_limit",
      resetAt: "2030-01-02T10:00:00.000Z",
    });
    const derived = deriveSessionStatus({ dbStatus: "active", info: session.toInfo() });
    expect(derived.status).toBe("rate_limited");
  });

  it("reports a Claude Code soft limit once", async () => {
    const app = await agentApp();
    const configDir = scratch();
    const cwd = scratch();
    const projectDir = path.join(configDir, "projects", claudeProjectDirNames(cwd)[0]!);
    mkdirSync(projectDir, { recursive: true });
    const transcriptPath = path.join(projectDir, "session.jsonl");
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "user",
        uuid: "soft-1",
        message: { role: "user", content: CLAUDE_SOFT_USAGE_LIMIT_SENTENCE },
      })}\n`,
    );
    open(app, "46092", "claude", { cwd, env: { CLAUDE_CONFIG_DIR: configDir } });
    app.pty.emitHookEvent("46092", { kind: "cwd_changed", cwd, transcriptPath });

    await vi.advanceTimersByTimeAsync(TICK_MS);
    await vi.waitFor(() => expect(stopFailures(app)).toHaveLength(1));
    for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(TICK_MS);
    // Let those ticks' file reads finish before counting again.
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(stopFailures(app)).toHaveLength(1);
    expect(stopFailures(app)[0]!.payload).toMatchObject({ errorType: "rate_limit" });
  });

  it("does not report a failed turn again after a restart", async () => {
    const first = await agentApp();
    open(first, "46093");
    first.pty.setCodexTranscriptPath("46093", limitedCodexRollout());
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(stopFailures(first)).toHaveLength(1);
    await first.close();

    const second = await agentApp();
    open(second, "46093");
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(stopFailures(second)).toHaveLength(0);
  });

  it("clears an old error and an old subagent state, then stops on close", async () => {
    const app = await agentApp();
    const failed = open(app, "46094");
    const busy = open(app, "46095");
    app.pty.emitHookEvent("46094", { kind: "stop_failure", error: "boom" });
    app.pty.emitHookEvent("46095", { kind: "subagent", state: "started" });

    // Jumps the clock, then lets the sweeps tick: stepping through hours of every
    // app timer takes longer than the test timeout on a busy host.
    const jump = async (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
      await vi.advanceTimersByTimeAsync(TICK_MS * 2);
    };

    // Past the default staleErrorSeconds (30 min), not yet staleBusySeconds.
    await jump(31 * 60_000);
    expect(failed.toInfo().errorState).toBe("idle");
    expect(busy.toInfo().subagentCount).toBe(1);

    await jump(2 * 3_600_000);
    expect(busy.toInfo().subagentCount).toBe(0);

    const sweep = vi.spyOn(app.pty, "sweepStaleErrors");
    await app.close();
    await vi.advanceTimersByTimeAsync(TICK_MS * 3);
    expect(sweep).not.toHaveBeenCalled();
  });
});
