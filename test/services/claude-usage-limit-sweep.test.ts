// #3806 — the server-side sweep that turns Claude Code's soft usage-limit
// sentence into the `stop_failure` the rest of Mullion already understands.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type * as ChildProcess from "node:child_process";
// Must come before any import that could load "node-pty" — see
// helpers/mock-pty.ts's header comment.
import { buildTestApp } from "../helpers/app.js";
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import {
  CLAUDE_SOFT_USAGE_LIMIT_SENTENCE,
  detectClaudeUsageLimits,
} from "../../src/services/claude-usage-limit.js";
import { claudeProjectDirNames } from "../../src/services/session-transcript.js";
import type { StopFailureHookMessage } from "../../src/services/hook-protocol.js";

vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

const SENTENCE = CLAUDE_SOFT_USAGE_LIMIT_SENTENCE;
const dirs: string[] = [];

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "claude-soft-sweep-"));
  dirs.push(dir);
  return dir;
}

function line(uuid: string): string {
  return `${JSON.stringify({
    type: "user",
    uuid,
    timestamp: "2026-12-04T11:49:18.000Z",
    message: { role: "user", content: SENTENCE },
  })}\n`;
}

/**
 * A real Session whose own transcript is a fake file. Claude Code's path is
 * reported by a `cwd_changed` hook and only accepted inside the session's own
 * project directory, so the fixture lives there with the session's own
 * `CLAUDE_CONFIG_DIR`.
 */
function registerClaudeSession(
  app: Awaited<ReturnType<typeof buildTestApp>>,
  id: string,
  contents: string,
): string {
  const root = scratch();
  const configDir = path.join(root, "config");
  const cwd = path.join(root, "work");
  mkdirSync(cwd, { recursive: true });
  const projectDir = path.join(configDir, "projects", claudeProjectDirNames(cwd)[0]!);
  mkdirSync(projectDir, { recursive: true });
  const file = path.join(projectDir, "session.jsonl");
  writeFileSync(file, contents);
  app.pty.getOrCreate({
    id,
    cwd,
    command: "claude",
    cols: 80,
    rows: 24,
    env: { CLAUDE_CONFIG_DIR: configDir },
  });
  app.pty.emitHookEvent(id, { kind: "cwd_changed", cwd, transcriptPath: file });
  return file;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("detectClaudeUsageLimits (#3806)", () => {
  it("emits the soft-limit stop_failure with the sentence in both fields", async () => {
    const app = await buildTestApp();
    await app.ready();
    registerClaudeSession(app, "38061", line("turn-1"));
    const emitSpy = vi.spyOn(app.pty, "emitHookEvent");

    await detectClaudeUsageLimits(app);

    expect(emitSpy).toHaveBeenCalledTimes(1);
    const [sessionId, message, , options] = emitSpy.mock.calls[0] as [
      string,
      StopFailureHookMessage,
      number,
      { provesHookPipeline?: boolean } | undefined,
    ];
    expect(sessionId).toBe("38061");
    expect(message).toEqual({
      kind: "stop_failure",
      error: SENTENCE,
      errorDetails: SENTENCE,
      errorType: "rate_limit",
    });
    // Mullion's own file read is not evidence the hook pipeline fired.
    expect(options).toEqual({ provesHookPipeline: false });
  });

  it("reports the same line only once, and a new line again", async () => {
    const app = await buildTestApp();
    await app.ready();
    const file = registerClaudeSession(app, "38062", line("turn-1"));
    const emitSpy = vi.spyOn(app.pty, "emitHookEvent");

    await detectClaudeUsageLimits(app);
    await detectClaudeUsageLimits(app);
    expect(emitSpy).toHaveBeenCalledTimes(1);

    writeFileSync(file, line("turn-1") + line("turn-2"));
    await detectClaudeUsageLimits(app);
    expect(emitSpy).toHaveBeenCalledTimes(2);
  });

  it("never scans a non-Claude session's transcript", async () => {
    const app = await buildTestApp();
    await app.ready();
    const root = scratch();
    const codexHome = path.join(root, "codex");
    const sessionsDir = path.join(codexHome, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const file = path.join(sessionsDir, "rollout.jsonl");
    writeFileSync(file, line("turn-1"));
    app.pty.getOrCreate({
      id: "38063",
      cwd: "/tmp",
      command: "codex",
      cols: 80,
      rows: 24,
      env: { CODEX_HOME: codexHome },
    });
    app.pty.setCodexTranscriptPath("38063", file);
    const emitSpy = vi.spyOn(app.pty, "emitHookEvent");

    await detectClaudeUsageLimits(app);

    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("does not throw when a transcript has gone missing", async () => {
    const app = await buildTestApp();
    await app.ready();
    const file = registerClaudeSession(app, "38064", line("turn-1"));
    unlinkSync(file);
    const emitSpy = vi.spyOn(app.pty, "emitHookEvent");

    await expect(detectClaudeUsageLimits(app)).resolves.toBeUndefined();
    expect(emitSpy).not.toHaveBeenCalled();
  });
});
