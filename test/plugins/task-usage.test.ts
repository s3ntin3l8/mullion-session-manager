// Issue #4176 — a task session's `session_usage` row, written through the real
// turn-end path (the hook socket's Stop message) and read back over the API.
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as ChildProcess from "node:child_process";
import {
  closeHooksApp,
  fakeChildProcess,
  fakeNodePty,
  handshake,
} from "../helpers/hooks-socket.js";

vi.mock("node-pty", () => fakeNodePty());
vi.mock("node:child_process", async (actual) =>
  fakeChildProcess(await actual<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");
const { createSessionRecord, killSession } =
  await import("../../src/services/session-lifecycle.js");
const { refreshSessionUsage } = await import("../../src/services/task-usage.js");
const { tasks, sessionUsage } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const assistant = (id: string, output: number) =>
  JSON.stringify({
    type: "assistant",
    message: { id, model: "claude-sonnet-5", usage: { input_tokens: 2, output_tokens: output } },
  }) + "\n";

describe("task session usage", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let projectId: number;
  let taskId: number;
  let configDir: string;
  let transcript: string;

  beforeAll(async () => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-claude-"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const cwd = fs.mkdtempSync(path.join(configDir, "work-"));
    const dir = path.join(
      configDir,
      "projects",
      fs.realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, "-"),
    );
    fs.mkdirSync(dir, { recursive: true });
    transcript = path.join(dir, "s.jsonl");

    app = await buildApp();
    await app.ready();
    projectId = (
      await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, name: "usage", cwd },
      })
    ).json().id;
    taskId = app.db
      .insert(tasks)
      .values({ projectId, title: "t", body: "b", status: "in_progress" })
      .returning()
      .get().id;
  });

  afterAll(async () => {
    await closeHooksApp(app);
    vi.unstubAllEnvs();
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  const spawn = async (extra: {
    roundReason?: "claim" | "ci";
    taskRole?: "reviewer";
    taskId?: number;
  }) => {
    const result = await createSessionRecord(app, { projectId, command: "claude", ...extra });
    if (!result.ok) throw new Error(result.reason);
    return result.row.id;
  };
  const rowOf = (sessionId: number) =>
    app.db.select().from(sessionUsage).where(eq(sessionUsage.sessionId, sessionId)).get();

  async function endTurn(sessionId: number) {
    const socket = await handshake(app, app.pty.get(String(sessionId))!.hookToken);
    socket.write(
      `${JSON.stringify({ kind: "cwd_changed", cwd: path.dirname(transcript), transcriptPath: transcript })}\n`,
    );
    socket.write(`${JSON.stringify({ kind: "progress", phase: "done" })}\n`);
    return socket;
  }

  it("records what a session was spawned for, and its tokens when its turn ends", async () => {
    const sessionId = await spawn({ taskId, roundReason: "claim" });
    expect(rowOf(sessionId)).toMatchObject({
      taskId,
      role: "worker",
      roundReason: "claim",
      agent: "claude",
      outputTokens: 0,
      updatedAt: null,
    });

    fs.writeFileSync(transcript, assistant("a", 10));
    const socket = await endTurn(sessionId);
    await vi.waitFor(() => expect(rowOf(sessionId)).toMatchObject({ outputTokens: 10 }));
    expect(rowOf(sessionId)).toMatchObject({ inputTokens: 2, model: "claude-sonnet-5" });
    socket.destroy();

    // The kill reads what was written after the last turn end.
    fs.appendFileSync(transcript, assistant("b", 5));
    await killSession(app, sessionId);
    expect(rowOf(sessionId)).toMatchObject({ outputTokens: 15 });
  });

  it("leaves the row unchanged when the transcript is unreadable", async () => {
    const sessionId = await spawn({ taskId, roundReason: "ci" });
    fs.rmSync(transcript, { force: true });
    const socket = await endTurn(sessionId);
    const debug = vi.spyOn(app.log, "debug");
    await expect(refreshSessionUsage(app, sessionId)).resolves.toBeUndefined();
    expect(debug).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId }),
      "session usage not updated",
    );
    expect(rowOf(sessionId)).toMatchObject({ outputTokens: 0, updatedAt: null });
    socket.destroy();
  });

  it("makes no row for a session no task spawned", async () => {
    const sessionId = await spawn({});
    expect(rowOf(sessionId)).toBeUndefined();
    await expect(refreshSessionUsage(app, sessionId)).resolves.toBeUndefined();
  });

  it("returns a task's sessions and its totals per round reason", async () => {
    const reviewer = await spawn({ taskId, taskRole: "reviewer" });
    app.db
      .update(sessionUsage)
      .set({ outputTokens: 7 })
      .where(eq(sessionUsage.sessionId, reviewer))
      .run();
    const res = await app.inject({ method: "GET", url: `/api/tasks/${taskId}/usage` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.sessions.map((s: { roundReason: string }) => s.roundReason)).toEqual([
      "claim",
      "ci",
      "review",
    ]);
    expect(body.sessions[0]).not.toHaveProperty("cursor");
    expect(body.byRoundReason.claim.outputTokens).toBe(15);
    expect(body.byRoundReason.review.outputTokens).toBe(7);
  });

  it("404s an unknown task and 400s a bad id", async () => {
    expect((await app.inject({ url: "/api/tasks/999999/usage" })).statusCode).toBe(404);
    expect((await app.inject({ url: "/api/tasks/nope/usage" })).statusCode).toBe(400);
  });
});
