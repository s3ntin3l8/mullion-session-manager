import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import {
  createControlSocketPtyMock,
  mockControlSocketChildProcess,
  cleanupControlSocketEnv,
  enableControlSocketAuthEnv,
  createRealSession,
  sessionScopeSocket,
  spawnChildOf,
  ask,
} from "../helpers/control-socket.js";

const ptyMock = createControlSocketPtyMock();
vi.mock("../../src/services/hook-adapters/codex-trust.js", () => ({
  getCodexHookTrust: () => "pending" as const,
}));
vi.mock("../../src/services/bundle-sync.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isBundleSyncedFor: () => false,
}));
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockControlSocketChildProcess(await importOriginal<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");
const { truncateFinalMessage, WAIT_FINAL_MESSAGE_MAX_BYTES } =
  await import("../../src/services/wait-final-message.js");

describe("sessions.wait: the child's final message (#3970)", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;

  beforeEach(() => {
    enableControlSocketAuthEnv();
  });
  afterEach(async () => {
    if (app) await app.close();
    app = null;
    ptyMock.spawnedPtys.length = 0;
    cleanupControlSocketEnv();
  });

  async function agentChild() {
    app = await buildApp();
    await app.ready();
    const parent = await createRealSession(app, ptyMock);
    const { childId } = await spawnChildOf(app, parent.hookToken, "claude");
    const socket = await sessionScopeSocket(app, parent.hookToken);
    return { childId, socket, session: app.pty.get(String(childId))! };
  }

  it("returns the message after a turn end", async () => {
    const { childId, socket, session } = await agentChild();
    session.emitHookEvent({
      kind: "progress",
      phase: "done",
      lastAssistantMessage: "The answer is 42.",
    });
    const reply = await ask(socket, "sessions.wait", { sessionId: childId, timeoutMs: 5000 });
    expect(reply).toMatchObject({
      ok: true,
      result: { severity: "done", lastAssistantMessage: "The answer is 42.", truncated: false },
    });
    socket.destroy();
  });

  it("is absent after a new turn starts, with no end yet", async () => {
    const { childId, socket, session } = await agentChild();
    session.emitHookEvent({ kind: "progress", phase: "done", lastAssistantMessage: "old" });
    session.emitHookEvent({ kind: "turn_start" });
    expect(session.toInfo().lastAssistantMessage).toBeNull();
    const reply = await ask(socket, "sessions.wait", { sessionId: childId, timeoutMs: 50 });
    expect(reply.ok).toBe(true);
    const result = reply.result as Record<string, unknown>;
    expect(result.timedOut).toBe(true);
    expect(result).not.toHaveProperty("lastAssistantMessage");
    socket.destroy();
  });

  it("omits the message from a matching wait when the new turn ends without text", async () => {
    const { childId, socket, session } = await agentChild();
    session.emitHookEvent({ kind: "progress", phase: "done", lastAssistantMessage: "turn one" });
    session.emitHookEvent({ kind: "turn_start" });
    session.emitHookEvent({ kind: "progress", phase: "done" });
    const reply = await ask(socket, "sessions.wait", { sessionId: childId, timeoutMs: 5000 });
    expect(reply.ok).toBe(true);
    const result = reply.result as Record<string, unknown>;
    expect(result.timedOut).toBe(false);
    expect(result.severity).toBe("done");
    expect(result).not.toHaveProperty("lastAssistantMessage");
    socket.destroy();
  });

  it("clears the message when work resumes via a plain progress hook", async () => {
    const { session } = await agentChild();
    session.emitHookEvent({ kind: "progress", phase: "done", lastAssistantMessage: "old" });
    session.emitHookEvent({ kind: "progress", phase: "generating" });
    expect(session.toInfo().lastAssistantMessage).toBeNull();
  });

  it("clears the message when an agent prompt starts a new turn", async () => {
    const { session } = await agentChild();
    session.emitHookEvent({ kind: "progress", phase: "done", lastAssistantMessage: "old" });
    session.beginAgentTurn();
    expect(session.toInfo().lastAssistantMessage).toBeNull();
  });

  it("truncates an over-long message at 8 KiB and flags it", async () => {
    const { childId, socket, session } = await agentChild();
    session.emitHookEvent({
      kind: "progress",
      phase: "done",
      lastAssistantMessage: "x".repeat(WAIT_FINAL_MESSAGE_MAX_BYTES + 100),
    });
    const reply = await ask(socket, "sessions.wait", { sessionId: childId, timeoutMs: 5000 });
    const result = reply.result as { lastAssistantMessage: string; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(result.lastAssistantMessage).toHaveLength(WAIT_FINAL_MESSAGE_MAX_BYTES);
    socket.destroy();
  });

  it("never splits a multi-byte character when truncating", () => {
    const text = "é".repeat(WAIT_FINAL_MESSAGE_MAX_BYTES); // 2 bytes each
    const cut = truncateFinalMessage(text);
    expect(cut.truncated).toBe(true);
    expect(Buffer.byteLength(cut.lastAssistantMessage)).toBeLessThanOrEqual(
      WAIT_FINAL_MESSAGE_MAX_BYTES,
    );
    expect(cut.lastAssistantMessage).not.toContain("�");
    const odd = truncateFinalMessage("a" + "é".repeat(WAIT_FINAL_MESSAGE_MAX_BYTES));
    expect(odd.lastAssistantMessage).not.toContain("�");
  });
});
