// Issue #4176 — a task session's `session_usage` row, written through the real
// turn-end path (the hook socket's Stop message) and read back over the API.
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as ChildProcess from "node:child_process";
import Database from "better-sqlite3";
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

const AGY_ID = "0f0e0d0c-0b0a-4908-8706-050403020100";
const AGY_VECTOR =
  "0a4318950c221308950c10fd1918ab0128b89f013018486850439a010f67656d696e692d342d68656c69756daa011647656d696e692048656c69756d20284d656469756d29"; // pragma: allowlist secret

function database(file: string, sql: string, ...values: unknown[]) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  const [create, insert] = sql.split(";");
  db.exec(create!);
  db.prepare(insert!).run(...values);
  db.close();
}

const STORES = [
  {
    command: "opencode",
    id: "ses_1",
    make: (root: string) =>
      database(
        path.join(root, "opencode", "opencode.db"),
        `CREATE TABLE session_v2 (id TEXT PRIMARY KEY, tokens_input, tokens_output,
           tokens_reasoning, tokens_cache_read, tokens_cache_write, model);
         INSERT INTO session_v2 VALUES ('ses_1', 11, 2, 30, 400, 5, ?)`,
        JSON.stringify({ id: "deepseek", providerID: "opencode-go" }),
      ),
    expected: {
      inputTokens: 11,
      outputTokens: 32,
      cacheReadInputTokens: 400,
      cacheCreationInputTokens: 5,
      model: "opencode-go/deepseek",
    },
  },
  {
    command: "mcode",
    id: "mvs_1",
    make: (root: string) =>
      database(
        path.join(root, "v2", "sqlite", "runtime-state.sqlite"),
        `CREATE TABLE local_runtime_token_usage (id INTEGER PRIMARY KEY, session_id,
           input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, model);
         INSERT INTO local_runtime_token_usage VALUES
           (1, 'mvs_1', 1, 2, 3, 4, 'old'), (2, 'mvs_1', 10, 20, 30, 40, 'minimax-m3'),
           (3, 'mvs_1', 0, 0, 0, 0, ?), (4, 'other', 99, 99, 99, 99, 'x')`,
        null,
      ),
    expected: {
      inputTokens: 11,
      outputTokens: 22,
      cacheReadInputTokens: 33,
      cacheCreationInputTokens: 44,
      model: "minimax-m3",
    },
  },
  {
    command: "agy",
    id: AGY_ID,
    make: (root: string) =>
      database(
        path.join(root, ".gemini", "antigravity-cli", "conversations", `${AGY_ID}.db`),
        `CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size);
         INSERT INTO gen_metadata (idx, data) VALUES (0, ?)`,
        Buffer.from(AGY_VECTOR, "hex"),
      ),
    expected: {
      inputTokens: 3325,
      outputTokens: 171,
      cacheReadInputTokens: 20408,
      cacheCreationInputTokens: 0,
      model: "gemini-4-helium",
    },
  },
];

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

  it.each(STORES)(
    "records $command's tokens from its database when its turn ends",
    async ({ command, id, make, expected }) => {
      const root = fs.mkdtempSync(path.join(configDir, `${command}-`));
      make(root);
      const spawned = await createSessionRecord(app, {
        projectId,
        command,
        taskId,
        roundReason: "claim",
      });
      if (!spawned.ok) throw new Error(spawned.reason);
      const sessionId = spawned.row.id;
      // Stubbed after the spawn: the adapters install their hooks under HOME.
      for (const name of ["XDG_DATA_HOME", "MINIMAX_DATA_DIR", "HOME"]) vi.stubEnv(name, root);
      const socket = await handshake(app, app.pty.get(String(sessionId))!.hookToken);
      socket.write(`${JSON.stringify({ kind: "agent_session", sessionId: id })}\n`);
      socket.write(`${JSON.stringify({ kind: "progress", phase: "done" })}\n`);
      await vi.waitFor(() => expect(rowOf(sessionId)).toMatchObject(expected));
      socket.destroy();
      await killSession(app, sessionId);
      // The later tests count this task's sessions.
      app.db.delete(sessionUsage).where(eq(sessionUsage.sessionId, sessionId)).run();
      vi.unstubAllEnvs();
      vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    },
  );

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
