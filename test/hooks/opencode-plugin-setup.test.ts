import { describe, it, expect, afterEach, beforeEach } from "vitest";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createFakeCtx, flush } from "./helpers/opencode-ctx.js";
import { MullionHookEmitter, readInstructionTexts, ev } from "./helpers/opencode-emitter.js";

// `setup(ctx)` end to end, and the instruction files it reads
// (readInstructionTexts).
//
// Split out of opencode-plugin.test.ts (#3704); see its header for how the
// plugin is exercised in-process. The typed view of the plugin's helpers is
// helpers/opencode-emitter.ts.

describe("readInstructionTexts", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-opencode-instr-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.MULLION_OPENCODE_INSTRUCTIONS;
  });

  it("reads the files listed in MULLION_OPENCODE_INSTRUCTIONS, in order, trimmed", () => {
    const a = path.join(dir, "a.md");
    const b = path.join(dir, "b.md");
    writeFileSync(a, "  first \n");
    writeFileSync(b, "second");
    process.env.MULLION_OPENCODE_INSTRUCTIONS = JSON.stringify([a, b]);
    expect(readInstructionTexts()).toEqual(["first", "second"]);
  });

  it("skips relative paths, unreadable files and empty files", () => {
    const empty = path.join(dir, "empty.md");
    const ok = path.join(dir, "ok.md");
    writeFileSync(empty, "   \n");
    writeFileSync(ok, "kept");
    process.env.MULLION_OPENCODE_INSTRUCTIONS = JSON.stringify([
      "relative/path.md",
      path.join(dir, "missing.md"),
      empty,
      42,
      ok,
    ]);
    expect(readInstructionTexts()).toEqual(["kept"]);
  });

  it("returns [] when the env var is unset, not JSON, or not an array", () => {
    expect(readInstructionTexts()).toEqual([]);
    process.env.MULLION_OPENCODE_INSTRUCTIONS = "not json";
    expect(readInstructionTexts()).toEqual([]);
    process.env.MULLION_OPENCODE_INSTRUCTIONS = JSON.stringify({ a: 1 });
    expect(readInstructionTexts()).toEqual([]);
  });
});

// `setup(ctx)` end to end: a fake opencode Context drives the plugin, and a
// real unix-socket server stands in for Mullion's hook socket.
describe("MullionHookEmitter.setup (opencode v2 plugin)", () => {
  let dir: string;
  let server: net.Server | null = null;
  // The plugin keeps its connection open for reuse — server.close() alone
  // waits forever for a connection nothing here ends, so every accepted
  // socket is tracked and force-destroyed in afterEach.
  let openSockets: net.Socket[] = [];
  let cleanup: (() => Promise<void> | void) | undefined;

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
    for (const socket of openSockets) socket.destroy();
    openSockets = [];
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = null;
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
    delete process.env.MULLION_HOOK_SOCKET;
    delete process.env.MULLION_HOOK_TOKEN;
    delete process.env.MULLION_OPENCODE_INSTRUCTIONS;
    delete process.env.MULLION_OPENCODE_PROMPTS_ON;
  });

  async function listen(token = "tok-456"): Promise<void> {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-opencode-"));
    const socketPath = path.join(dir, "hooks.sock");
    server = net.createServer();
    await new Promise<void>((resolve) => server?.listen(socketPath, () => resolve()));
    process.env.MULLION_HOOK_SOCKET = socketPath;
    process.env.MULLION_HOOK_TOKEN = token;
  }

  function collectLines(count: number): Promise<string[]> {
    return new Promise((resolve) => {
      server?.once("connection", (socket) => {
        openSockets.push(socket);
        let buffer = "";
        const lines: string[] = [];
        socket.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          let idx = buffer.indexOf("\n");
          while (idx !== -1) {
            lines.push(buffer.slice(0, idx));
            buffer = buffer.slice(idx + 1);
            idx = buffer.indexOf("\n");
            if (lines.length === count) {
              resolve(lines);
              return;
            }
          }
        });
      });
    });
  }

  const start = async (fake: ReturnType<typeof createFakeCtx>) => {
    cleanup = (await MullionHookEmitter.setup(fake.ctx)) as typeof cleanup;
    return cleanup;
  };

  it("registers no permission hook without MULLION_OPENCODE_PROMPTS_ON (#2211)", async () => {
    await listen();
    const fake = createFakeCtx();
    await start(fake);
    expect(fake.permissionHooks.size).toBe(0);
  });

  it("turns allow into ask for shell and edit only, synchronously (#2211)", async () => {
    await listen();
    process.env.MULLION_OPENCODE_PROMPTS_ON = "1";
    const fake = createFakeCtx();
    await start(fake);
    const evaluate = fake.permissionHooks.get("evaluate")!;
    const run = (action: string, effect: string) => {
      const event = { action, effect };
      expect(evaluate(event)).toBeUndefined();
      return event.effect;
    };
    expect(run("shell", "allow")).toBe("ask");
    expect(run("edit", "allow")).toBe("ask");
    expect(run("shell", "deny")).toBe("deny");
    expect(run("edit", "ask")).toBe("ask");
    expect(run("read", "allow")).toBe("allow");
  });

  it("does nothing — and never throws — outside a Mullion session (no hook socket/token env)", async () => {
    const fake = createFakeCtx();
    await expect(MullionHookEmitter.setup(fake.ctx)).resolves.toBeUndefined();
    expect(fake.subscribed).toBe(false);
    expect(fake.tools).toHaveLength(0);
    expect(fake.toolHooks.size).toBe(0);
    expect(fake.sessionHooks.size).toBe(0);
  });

  it("handshakes and forwards a mapped turn end read from ctx.event.subscribe", async () => {
    await listen();
    const linesPromise = collectLines(3);
    const fake = createFakeCtx();
    await start(fake);

    fake.push(ev("session.execution.succeeded", { sessionID: "ses_1" }));

    const [handshake, progress, agentSession] = await linesPromise;
    expect(JSON.parse(handshake)).toEqual({ token: "tok-456", deliveryId: expect.any(String) });
    expect(JSON.parse(progress)).toEqual({ kind: "progress", phase: "done" });
    expect(JSON.parse(agentSession)).toEqual({ kind: "agent_session", sessionId: "ses_1" });
  });

  it("sends multiple events over the same reused connection", async () => {
    await listen();
    const linesPromise = collectLines(4);
    const fake = createFakeCtx();
    await start(fake);

    fake.push(ev("session.execution.started", { sessionID: "s" }));
    fake.push(ev("session.step.ended", { sessionID: "s", files: ["a.ts"] }, "/repo"));

    const [, a, b, c] = await linesPromise;
    expect(JSON.parse(a)).toEqual({ kind: "turn_start" });
    expect(JSON.parse(b)).toEqual({ kind: "progress", phase: "generating" });
    expect(JSON.parse(c)).toEqual({ kind: "file_change", path: "/repo/a.ts", action: "modify" });
  });

  // Issue #1230 — end to end through the real subscription loop: the turn's
  // text is reconstructed from session.text.ended and attached to "done".
  it("attaches the reconstructed assistant text to the turn's done message", async () => {
    await listen();
    const linesPromise = collectLines(3);
    const fake = createFakeCtx();
    await start(fake);

    fake.push(
      ev("session.text.ended", {
        sessionID: "s1",
        assistantMessageID: "msg_a",
        ordinal: 0,
        text: "All done.",
      }),
    );
    fake.push(ev("session.execution.succeeded", { sessionID: "s1" }));

    const [, progress, agentSession] = await linesPromise;
    expect(JSON.parse(progress)).toEqual({
      kind: "progress",
      phase: "done",
      lastAssistantMessage: "All done.",
    });
    expect(JSON.parse(agentSession)).toEqual({ kind: "agent_session", sessionId: "s1" });
  });

  it("uses ctx.location.directory (not process.cwd()) as the cwd fallback", async () => {
    await listen();
    const linesPromise = collectLines(3);
    const fake = createFakeCtx("/session/dir");
    await start(fake);

    fake.push(ev("vcs.branch.updated", { branch: "feat/x" }));

    const [, cwdMsg, branchMsg] = await linesPromise;
    expect(JSON.parse(cwdMsg)).toEqual({ kind: "cwd_changed", cwd: "/session/dir" });
    expect(JSON.parse(branchMsg)).toEqual({ kind: "git_branch", branch: "feat/x" });
  });

  it("keeps consuming events after a malformed one", async () => {
    await listen();
    const linesPromise = collectLines(2);
    const fake = createFakeCtx();
    await start(fake);

    fake.push(null);
    fake.push({ type: "session.execution.started" });
    fake.push(ev("session.execution.started", { sessionID: "s" }));

    const [, first] = await linesPromise;
    expect(JSON.parse(first)).toEqual({ kind: "turn_start" });
  });

  it("registers promote_to_worktree with a plain JSON Schema input (v2 provides no zod)", async () => {
    await listen();
    const fake = createFakeCtx();
    await start(fake);

    expect(fake.tools).toHaveLength(1);
    const [tool] = fake.tools;
    expect(tool.name).toBe("promote_to_worktree");
    expect(tool.description).toMatch(/isolated git worktree/);
    expect(tool.input).toMatchObject({
      type: "object",
      required: ["summary"],
      properties: { summary: { type: "string" }, suggestedBaseRef: { type: "string" } },
    });
  });

  it("promote_to_worktree returns { content } and declines when the call's signal is already aborted", async () => {
    await listen();
    const fake = createFakeCtx();
    await start(fake);

    const result = await fake.tools[0].execute({ summary: "s" }, { signal: AbortSignal.abort() });
    expect(result).toEqual({ content: "Declined: aborted" });
  });

  it("forwards git branch changes from the shell tool's execute.after hook", async () => {
    await listen("tok-wt");
    const linesPromise = collectLines(3);
    const fake = createFakeCtx("/home/user/project");
    await start(fake);

    fake.toolHooks.get("execute.after")!({
      tool: "shell",
      status: "completed",
      input: { command: "git worktree add -b feat/x /path/wt main" },
    });

    const [handshake, cwdMsg, branchMsg] = await linesPromise;
    expect(JSON.parse(handshake)).toEqual({ token: "tok-wt" });
    expect(JSON.parse(cwdMsg)).toEqual({ kind: "cwd_changed", cwd: "/path/wt" });
    expect(JSON.parse(branchMsg)).toEqual({
      kind: "git_branch",
      branch: "feat/x",
      worktree: "/path/wt",
    });
  });

  describe("instruction files via the session `context` hook", () => {
    it("does not register a context hook when MULLION_OPENCODE_INSTRUCTIONS is unset", async () => {
      await listen();
      const fake = createFakeCtx();
      await start(fake);
      expect(fake.sessionHooks.has("context")).toBe(false);
    });

    it("appends each instruction file as a text system part, once", async () => {
      await listen();
      const a = path.join(dir, "tier0.md");
      const b = path.join(dir, "briefing.md");
      writeFileSync(a, "tier zero");
      writeFileSync(b, "the briefing");
      process.env.MULLION_OPENCODE_INSTRUCTIONS = JSON.stringify([a, b]);
      const fake = createFakeCtx();
      await start(fake);

      const context = { system: [{ type: "text", text: "existing" }] };
      fake.sessionHooks.get("context")!(context);
      expect(context.system).toEqual([
        { type: "text", text: "existing" },
        { type: "text", text: "tier zero" },
        { type: "text", text: "the briefing" },
      ]);
      // idempotent — setup may run per Location, and a request may re-run the hook
      fake.sessionHooks.get("context")!(context);
      expect(context.system).toHaveLength(3);
    });

    it("reads the instruction files once, not on every model request", async () => {
      await listen();
      const a = path.join(dir, "once.md");
      writeFileSync(a, "first read");
      process.env.MULLION_OPENCODE_INSTRUCTIONS = JSON.stringify([a]);
      const fake = createFakeCtx();
      await start(fake);

      fake.sessionHooks.get("context")!({ system: [] });
      writeFileSync(a, "changed on disk");
      const second = { system: [] as Array<{ type: string; text: string }> };
      fake.sessionHooks.get("context")!(second);
      expect(second.system).toEqual([{ type: "text", text: "first read" }]);
    });
  });

  it("returns a cleanup that aborts the subscription and disposes every registration", async () => {
    await listen();
    process.env.MULLION_OPENCODE_INSTRUCTIONS = JSON.stringify([]);
    const fake = createFakeCtx();
    const stop = await start(fake);
    expect(fake.aborted).toBe(false);
    expect(fake.registrations.length).toBeGreaterThanOrEqual(3);

    await stop!();
    expect(fake.aborted).toBe(true);
    expect(fake.registrations.every((r) => r.disposed)).toBe(true);

    // events after cleanup are no longer consumed
    await flush();
  });

  it("still finishes cleanup when a registration's dispose throws", async () => {
    await listen();
    const fake = createFakeCtx();
    const stop = await start(fake);
    fake.registrations[0].dispose = async () => {
      throw new Error("boom");
    };
    await expect(stop!()).resolves.toBeUndefined();
    expect(fake.aborted).toBe(true);
  });
});
