// Issue #3946 — the Claude Code counterpart of codex-stop-replay.ts: a `Stop`
// lost across an agent restart is replayed from the session's own transcript.
//
// A replay ends a task's turn, so it needs positive evidence, and anything
// unclear means no replay (the session then behaves as before: its next turn
// end reports it):
//   - the last user/assistant record is an assistant text with
//     `stop_reason: end_turn`, at or after `sinceMs`;
//   - Claude wrote the turn's `turn_duration` record after it, so every Stop
//     hook has finished (one that blocks the stop adds a user record instead);
//   - no background agent or workflow is pending, nothing is queued, and no
//     wakeup or cron is scheduled.
// Background shells and monitors with no completion notice are reported as
// outstanding, as the real Stop's `background_tasks` would.
import type { FastifyInstance } from "fastify";
import type { BackgroundTask, HookMessage } from "./hook-protocol.js";
import { openInsideRoots, type TranscriptSource } from "./session-transcript.js";

export interface ClaudeTurnEnd {
  at: number;
  lastAssistantMessage: string;
  backgroundTasks: BackgroundTask[];
}

type Json = Record<string, unknown>;

function record(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Folds transcript lines, in order, into "did the last turn cleanly end". */
class TurnEndScan {
  private end: { at: number; message: string; confirmed: boolean } | null = null;
  private readonly launched = new Map<string, string>();
  private crons = 0;
  private wakeupScheduled = false;
  private broken = false;

  add(raw: string): void {
    if (raw.trim().length === 0) return;
    let line: Json | null;
    try {
      line = record(JSON.parse(raw));
    } catch {
      line = null;
    }
    // A half-written or unreadable line may be the start of the next turn.
    if (line === null) {
      this.broken = true;
      return;
    }
    this.broken = false;
    if (line.isSidechain === true) return;
    switch (line.type) {
      case "assistant":
        this.assistant(line);
        break;
      case "user":
        this.user(line);
        break;
      case "system":
        if (line.subtype === "turn_duration") this.turnDuration(line);
        break;
      case "queue-operation":
        if (line.operation === "enqueue") this.end = null;
        break;
      case "attachment": {
        const attachment = record(line.attachment);
        if (attachment?.type === "queued_command") this.notification(attachment.prompt);
        break;
      }
    }
  }

  private assistant(line: Json): void {
    this.end = null;
    const message = record(line.message);
    const content = Array.isArray(message?.content) ? message.content : [];
    const said: string[] = [];
    for (const item of content) {
      const block = record(item);
      if (block?.type === "text" && typeof block.text === "string") said.push(block.text);
      if (block?.type === "tool_use") this.toolUse(block);
    }
    const at = Date.parse(text(line.timestamp) ?? "");
    // A thinking block carries the message's stop reason before its text is written.
    if (message?.stop_reason !== "end_turn" || said.length === 0 || Number.isNaN(at)) return;
    this.end = { at, message: said.join("\n"), confirmed: false };
  }

  private toolUse(block: Json): void {
    const input = record(block.input);
    if (block.name === "ScheduleWakeup") this.wakeupScheduled = input?.stop !== true;
    if (block.name === "CronCreate") this.crons += 1;
    if (block.name === "CronDelete") this.crons -= 1;
  }

  private user(line: Json): void {
    this.end = null;
    const content = record(line.message)?.content;
    if (record(line.origin)?.kind === "task-notification") this.notification(content);

    const result = record(line.toolUseResult);
    if (result === null) return;
    const shell = text(result.backgroundTaskId);
    if (shell !== null) this.launched.set(shell, "shell");
    const taskId = text(result.taskId);
    if (taskId !== null && "timeoutMs" in result) this.launched.set(taskId, "monitor");
    if (result.status === "async_launched" || result.isAsync === true) {
      const id = text(result.agentId) ?? taskId;
      if (id !== null) this.launched.set(id, taskId === null ? "subagent" : "workflow");
    }
    // TaskStop / KillShell: stopped by hand, so no notice may follow.
    const stopped = text(result.task_id) ?? text(result.shell_id);
    if (stopped !== null) this.launched.delete(stopped);
  }

  /** A notice with a `<status>` is a task's end; one without is a monitor event. */
  private notification(content: unknown): void {
    const body = Array.isArray(content) ? JSON.stringify(content) : text(content);
    if (body === null || !body.includes("<status>")) return;
    for (const match of body.matchAll(/<task-id>([^<]+)<\/task-id>/g)) {
      this.launched.delete(match[1]);
    }
  }

  private turnDuration(line: Json): void {
    if (this.end === null) return;
    const pending = [line.pendingBackgroundAgentCount, line.pendingWorkflowCount];
    if (pending.some((n) => typeof n === "number" && n > 0)) {
      this.end = null;
      return;
    }
    this.end.confirmed = true;
  }

  result(): ClaudeTurnEnd | null {
    if (this.broken || this.end === null || !this.end.confirmed) return null;
    if (this.wakeupScheduled || this.crons > 0) return null;
    const open = [...this.launched];
    if (open.some(([, type]) => type === "subagent" || type === "workflow")) return null;
    return {
      at: this.end.at,
      lastAssistantMessage: this.end.message,
      backgroundTasks: open.map(
        ([id, type]) => ({ id, type, status: "running" }) as BackgroundTask,
      ),
    };
  }
}

export async function readClaudeTurnEnd(source: TranscriptSource): Promise<ClaudeTurnEnd | null> {
  const handle = await openInsideRoots(source.path, source.roots);
  if (handle === null) return null;
  const scan = new TurnEndScan();
  try {
    for await (const line of handle.readLines()) scan.add(line);
  } finally {
    await handle.close();
  }
  return scan.result();
}

/**
 * Replays the transcript's clean last-turn completion when it is at or after
 * `sinceMs`. Reached through a reattach (#3175), where the primary supplies the
 * claim time. No-op for any other agent, and for a session whose state file
 * holds no transcript path.
 */
export async function replayClaudeStopSince(
  app: FastifyInstance,
  sessionId: string,
  sinceMs: number,
): Promise<void> {
  const live = app.pty.get(sessionId);
  const source = live?.getTranscriptSource();
  if (!live || source?.format !== "claude-code") return;

  const end = await readClaudeTurnEnd(source);
  if (end === null || end.at < sinceMs) return;
  // A hook delivered to this Session is newer than anything read above.
  if (live.areHooksProven()) return;
  const ended = live.toInfo().lastTurnEndedAt;
  if (ended !== null && ended >= end.at) return;

  // With no agent pending, a subagent still counted lost its SubagentStop.
  live.interruptSubagents(end.at);
  const message: HookMessage = {
    kind: "progress",
    phase: "done",
    lastAssistantMessage: end.lastAssistantMessage,
    backgroundTasks: end.backgroundTasks,
  };
  app.pty.emitHookEvent(sessionId, message, end.at, { provesHookPipeline: false });
  app.log.info({ sessionId }, "replayed a Claude turn end the restart dropped");
}
