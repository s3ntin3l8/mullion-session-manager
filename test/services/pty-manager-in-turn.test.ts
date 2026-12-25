import { describe, it, expect, vi, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as childProcess from "node:child_process";

vi.mock("node-pty", () => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof childProcess>()),
  spawn: vi.fn(),
}));

import { PtyManager, Session } from "../../src/services/pty-manager.js";
import type { HookMessage } from "../../src/services/hook-protocol.js";

const sessionsDir = mkdtempSync(path.join(os.tmpdir(), "mullion-in-turn-"));
afterAll(() => rmSync(sessionsDir, { recursive: true, force: true }));

function newSession(): Session {
  return new Session({
    sessionsDir,
    id: "4344",
    cwd: "/tmp",
    command: "claude",
    cols: 80,
    rows: 24,
    socketPath: path.join(sessionsDir, "4344.sock"),
  } as ConstructorParameters<typeof Session>[0]);
}

describe("agentInTurn (#4344)", () => {
  const emit = (session: Session, message: object, now: number) =>
    session.emitHookEvent(message as HookMessage, now);

  it("is true from a turn's start until it ends, and false while it waits on someone", () => {
    const session = newSession();
    expect(session.agentInTurn).toBe(false);
    emit(session, { kind: "turn_start" }, 1_000);
    expect(session.agentInTurn).toBe(true);
    emit(session, { kind: "permission_request", tool: "Bash" }, 2_000);
    expect(session.agentInTurn).toBe(false);
    emit(session, { kind: "progress", phase: "done" }, 3_000);
    expect(session.agentInTurn).toBe(false);
    emit(session, { kind: "progress", phase: "generating" }, 4_000);
    expect(session.agentInTurn).toBe(true);
    emit(session, { kind: "stop_failure", error: "boom" }, 5_000);
    expect(session.agentInTurn).toBe(false);
  });

  it("ends with an interrupt", () => {
    const session = newSession();
    emit(session, { kind: "turn_start" }, 1_000);
    session.endAgentTurn();
    expect(session.agentInTurn).toBe(false);
  });

  it.each(["\x1b", "\x1b\x1b", "\x03", "\x1b[27u", "\x1b[99;5u"])(
    "ends with %j typed into the terminal",
    (key) => {
      const session = newSession();
      emit(session, { kind: "turn_start" }, 1_000);
      session.write(key);
      expect(session.agentInTurn).toBe(false);
      emit(session, { kind: "tool_done", tool: "Bash" }, 2_000);
      expect(session.agentInTurn).toBe(true);
    },
  );

  it.each(["\x1b[27;1:3u", "\x1b[27;1:2u", "\x1b[99;5:3u", "\x1b[99;5:2u"])(
    "goes on through the kitty release or repeat %j",
    (key) => {
      const session = newSession();
      emit(session, { kind: "turn_start" }, 1_000);
      session.write(key);
      expect(session.agentInTurn).toBe(true);
    },
  );

  it("goes on while the user types to it", () => {
    const session = newSession();
    emit(session, { kind: "turn_start" }, 1_000);
    session.write("also run the tests\r");
    session.write("\x1b[A");
    expect(session.agentInTurn).toBe(true);
  });

  it("stays ended for a later hook of the same millisecond", () => {
    const session = newSession();
    emit(session, { kind: "turn_start" }, 1_000);
    emit(session, { kind: "progress", phase: "done" }, 1_000);
    emit(session, { kind: "notification", message: "waiting" }, 1_000);
    expect(session.agentInTurn).toBe(false);
  });

  it("ends with the agent's process", () => {
    const session = newSession();
    emit(session, { kind: "turn_start" }, 1_000);
    emit(session, { kind: "session_end", reason: "exit" }, 2_000);
    expect(session.agentInTurn).toBe(false);
  });

  it("is false for a session this process does not track", () => {
    expect(new PtyManager({ sessionsDir }).agentInTurn("nope")).toBe(false);
  });
});
