// Issue #3946 — a Claude Code turn end lost across an agent restart is replayed
// from the transcript named in the session state file, and only when the
// transcript says the turn (and the work) really ended.
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildTestApp } from "../helpers/app.js";
import { replayClaudeStopSince } from "../../src/services/claude-stop-replay.js";
import { projects, sessions, tasks } from "../../src/db/schema.js";
import { adoptActiveTaskSessions } from "../../src/services/session-adopt.js";
import { claudeProjectDirNames } from "../../src/services/session-transcript.js";
import { stateFilePath } from "../../src/services/session-state-file.js";
import { turnFinishedSinceClaim } from "../../src/services/task-turn-signals.js";

vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (importOriginal) =>
  mockChildProcessSpawn(await importOriginal<typeof ChildProcess>()),
);
// The master survived, except for ids from 9900 up.
vi.mock("../../src/services/unix-socket.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  probeSocket: async (p: string) => (/\/99\d\d\.sock$/.test(p) ? "dead" : "live"),
}));

const CLAIMED = Date.parse("2026-12-01T10:00:00.000Z");
const at = (minute: number) => new Date(CLAIMED + minute * 60_000).toISOString();

const said = (minute: number, content: unknown[] = [{ type: "text", text: "all done" }]) => ({
  type: "assistant",
  timestamp: at(minute),
  message: { role: "assistant", stop_reason: "end_turn", content },
});
const calls = (name: string, input: unknown = {}) => ({
  type: "assistant",
  timestamp: at(1),
  message: {
    stop_reason: "tool_use",
    content: [{ type: "tool_use", id: `toolu_${name}`, name, input }],
  },
});
const result = (toolUseResult: unknown) => ({
  type: "user",
  message: { content: [{ type: "tool_result", content: "ok" }] },
  toolUseResult,
});
const notice = (id: string, status = true) =>
  `<task-notification><task-id>${id}</task-id>${status ? "<status>completed</status>" : ""}</task-notification>`;
const duration = (extra = {}) => ({ type: "system", subtype: "turn_duration", ...extra });
const prompt = { type: "user", message: { content: "one more thing" } };
const queue = (operation: string) => ({ type: "queue-operation", operation });
const delivered = {
  type: "attachment",
  attachment: { type: "queued_command", commandMode: "prompt", prompt: "please also fix X" },
};

describe("replayClaudeStopSince (issue #3946)", () => {
  let app: FastifyInstance;
  let configDir: string;
  let cwd: string;
  let nextId = 9100;
  const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;

  beforeAll(() => {
    configDir = mkdtempSync(join(tmpdir(), "claude-replay-"));
    cwd = mkdtempSync(join(tmpdir(), "claude-replay-cwd-"));
    process.env.CLAUDE_CONFIG_DIR = configDir;
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(() => {
    rmSync(configDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
  });

  function transcript(name: string, lines: unknown[]): string {
    const dir = join(configDir, "projects", claudeProjectDirNames(cwd)[0]);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${name}.jsonl`);
    writeFileSync(
      file,
      lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n",
    );
    return file;
  }

  /** A session as an agent restart leaves it: only its state file, then reattached. */
  async function reattach(
    lines: unknown[],
    state: Record<string, unknown> = {},
    id = String(nextId++),
  ) {
    // Closed by the helper when the test finishes.
    app = await buildTestApp();
    await app.ready();
    const file = transcript(id, lines);
    mkdirSync(app.config.SESSIONS_DIR, { recursive: true });
    writeFileSync(
      stateFilePath(app.config.SESSIONS_DIR, id),
      JSON.stringify({
        v: 1,
        launchedAtVersion: "0",
        state: { agentTranscriptPath: file, ...state },
      }),
    );
    const session = app.pty.getOrCreate({ id, cwd, command: "claude", cols: 80, rows: 24 });
    await session.spawnOutcome();
    // Without it a "leaves a session alone" case would pass for the wrong reason.
    if (Number(id) < 9900 && !("agentTranscriptPath" in state)) {
      expect(session.getTranscriptSource()).not.toBeNull();
    }
    return { id, session, file };
  }

  async function replay(lines: unknown[], state: Record<string, unknown> = {}) {
    const { id, session } = await reattach(lines, state);
    await replayClaudeStopSince(app, id, CLAIMED);
    return session.toInfo();
  }

  /** A local task session as a server restart leaves it, then boot adoption. */
  async function adoptAtBoot(lines: unknown[], role: "worker" | "reviewer" = "worker") {
    app = await buildTestApp();
    await app.ready();
    const [project] = app.db.insert(projects).values({ name: "p", cwd }).returning().all();
    const [row] = app.db
      .insert(sessions)
      .values({ projectId: project.id, command: "claude", cwd })
      .returning()
      .all();
    const id = String(row.id);
    mkdirSync(app.config.SESSIONS_DIR, { recursive: true });
    writeFileSync(
      stateFilePath(app.config.SESSIONS_DIR, id),
      JSON.stringify({
        v: 1,
        launchedAtVersion: "0",
        state: { agentTranscriptPath: transcript(`boot-${id}`, lines) },
      }),
    );
    const claimedAt = new Date(CLAIMED);
    app.db
      .insert(tasks)
      .values({
        projectId: project.id,
        title: "t",
        ...(role === "worker"
          ? { status: "in_progress", sessionId: row.id, claimedAt }
          : // Claimed long before the review started.
            {
              status: "reviewing",
              reviewSessionId: row.id,
              claimedAt: new Date(CLAIMED - 3_600_000),
              reviewingAt: claimedAt,
            }),
      })
      .run();
    vi.spyOn(app.pty, "isMasterAliveState").mockResolvedValue("alive");
    await adoptActiveTaskSessions(app);
    const session = app.pty.get(id);
    expect(session?.getTranscriptSource()).not.toBeNull();
    return session!.toInfo();
  }

  const finished = (info: Parameters<typeof turnFinishedSinceClaim>[0]) =>
    turnFinishedSinceClaim(info, { claimedAt: new Date(CLAIMED) });

  it("marks the work finished from a clean end of turn", async () => {
    const info = await replay(
      [prompt, said(5), { type: "system", subtype: "stop_hook_summary" }, duration()],
      // A foreground subagent whose SubagentStop was lost with the agent.
      { subagentCount: 1 },
    );
    expect(info.workFinishedAt).toBe(Date.parse(at(5)));
    expect(info.lastTurnEndedAt).toBe(Date.parse(at(5)));
    expect(info.lastAssistantMessage).toBe("all done");
    expect(info.subagentCount).toBe(0);
    expect(finished(info)).toBe(true);
  });

  it.each(["worker", "reviewer"] as const)(
    "replays a local %s's turn end at boot adoption",
    async (role) => {
      const info = await adoptAtBoot([prompt, said(5), duration()], role);
      expect(info.workFinishedAt).toBe(Date.parse(at(5)));
    },
  );

  it.each<[string, "worker" | "reviewer", unknown[]]>([
    ["a later prompt", "worker", [said(5), duration(), prompt]],
    ["queued input", "worker", [queue("enqueue"), said(5), duration()]],
    ["a turn that ended before the review started", "reviewer", [said(-5), duration()]],
  ])("leaves an adopted session alone with %s", async (_name, role, lines) => {
    const info = await adoptAtBoot(lines, role);
    expect(info.workFinishedAt).toBeNull();
  });

  it.each<[string, unknown[]]>([
    ["no turn_duration yet (a Stop hook still running)", [said(5)]],
    ["a later prompt", [said(5), duration(), prompt]],
    ["a later tool call", [said(5), duration(), calls("Bash")]],
    ["input queued after the end", [said(5), duration(), queue("enqueue")]],
    ["input queued before the end", [queue("enqueue"), said(5), duration()]],
    ["queued input delivered after the end", [said(5), duration(), delivered]],
    [
      "a dequeue with its prompt not yet written",
      [queue("enqueue"), said(5), duration(), queue("dequeue")],
    ],
    ["a half-written line", [said(5), duration(), '{"type":"us']],
    ["only the thinking block written", [said(5, [{ type: "thinking" }]), duration()]],
    ["a turn that ended before the claim", [said(-5), duration()]],
    ["a pending background agent", [said(5), duration({ pendingBackgroundAgentCount: 1 })]],
    [
      "an async agent with no completion notice",
      [result({ status: "async_launched", isAsync: true, agentId: "a1" }), said(5), duration()],
    ],
    ["a scheduled wakeup", [calls("ScheduleWakeup"), result({}), said(5), duration()]],
    ["a cron", [calls("CronCreate"), result({}), said(5), duration()]],
  ])("leaves a session alone with %s", async (_name, lines) => {
    const info = await replay(lines);
    expect(info.workFinishedAt).toBeNull();
    expect(info.lastTurnEndedAt).toBeNull();
  });

  it("replays once a wakeup is cancelled and a cron deleted", async () => {
    const info = await replay([
      calls("ScheduleWakeup"),
      calls("ScheduleWakeup", { stop: true }),
      calls("CronCreate"),
      calls("CronDelete"),
      result({}),
      said(5),
      duration(),
    ]);
    expect(finished(info)).toBe(true);
  });

  it.each(["dequeue", "remove", "popAll"])("replays once a %s emptied the queue", async (op) => {
    const info = await replay([queue("enqueue"), queue(op), said(5), duration()]);
    expect(finished(info)).toBe(true);
  });

  it("describes an outstanding shell from the call that started it", async () => {
    const info = await replay([
      calls("Bash", { command: "make watch" }),
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_Bash", content: "ok" }] },
        toolUseResult: { backgroundTaskId: "b1" },
      },
      said(5),
      duration(),
    ]);
    expect(info.outstandingBackgroundTasks.map((t) => t.description)).toEqual(["make watch"]);
  });

  it("reports unfinished shells and monitors as outstanding, and drops ended ones", async () => {
    const info = await replay([
      result({ backgroundTaskId: "done1" }),
      result({ backgroundTaskId: "stopped1" }),
      result({ backgroundTaskId: "queued1" }),
      result({ backgroundTaskId: "running1" }),
      result({ taskId: "monitor1", timeoutMs: 1 }),
      result({ task_id: "stopped1" }),
      {
        type: "user",
        origin: { kind: "task-notification" },
        message: { content: notice("done1") },
      },
      {
        type: "attachment",
        attachment: { type: "queued_command", prompt: notice("queued1") },
      },
      {
        type: "user",
        origin: { kind: "task-notification" },
        message: { content: notice("monitor1", false) },
      },
      said(5),
      duration(),
    ]);
    expect(info.outstandingBackgroundTasks.map((t) => [t.id, t.type])).toEqual([
      ["running1", "shell"],
      ["monitor1", "monitor"],
    ]);
  });

  it("leaves a session whose state file has no transcript path, never picking a neighbour's", async () => {
    transcript("reviewer", [said(5), duration()]);
    const info = await replay([said(5), duration()], { agentTranscriptPath: undefined });
    expect(info.workFinishedAt).toBeNull();
  });

  it("does not replay over a session a hook has since reached", async () => {
    const { id, session } = await reattach([said(5), duration()]);
    app.pty.emitHookEvent(id, { kind: "turn_start" });
    await replayClaudeStopSince(app, id, CLAIMED);
    expect(session.toInfo().workFinishedAt).toBeNull();
  });

  it("does not apply a turn end the state file already holds", async () => {
    const ended = Date.parse(at(6));
    const { id } = await reattach([said(5), duration()], { lastTurnEndedAt: ended });
    const emit = vi.spyOn(app.pty, "emitHookEvent");
    await replayClaudeStopSince(app, id, CLAIMED);
    expect(emit).not.toHaveBeenCalled();
  });

  it("keeps the conversation id on a reattach, which an idle agent never repeats", async () => {
    const { session } = await reattach([said(5)], { agentSessionId: "conv-1" });
    expect(session.agentSessionId).toBe("conv-1");
  });

  it("forgets the old conversation when the master is dead and a new process starts", async () => {
    const { session } = await reattach([said(5), duration()], { agentSessionId: "conv-1" }, "9901");
    expect(session.getTranscriptSource()).toBeNull();
    expect(session.agentSessionId).toBeNull();
  });

  it("writes the transcript path a hook reports to the state file", async () => {
    const { id, session, file } = await reattach([said(5)], { agentTranscriptPath: undefined });
    // Settle liveCwd first: a cwd change emits an event that saves the state
    // by itself, so only an unchanged cwd shows the new path marks it dirty.
    app.pty.emitHookEvent(id, { kind: "cwd_changed", cwd });
    (session as unknown as { stateFile: { flush(): void } }).stateFile.flush();
    app.pty.emitHookEvent(id, { kind: "cwd_changed", cwd, transcriptPath: file });
    app.pty.kill(id); // flushes the state file
    const stored = JSON.parse(readFileSync(stateFilePath(app.config.SESSIONS_DIR, id), "utf8"));
    expect(stored.state.agentTranscriptPath).toBe(file);
  });
});
