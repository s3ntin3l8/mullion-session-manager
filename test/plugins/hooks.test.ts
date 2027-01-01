import { describe, it, expect, afterEach, vi } from "vitest";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import {
  ask,
  closeHooksApp,
  connect,
  fakeChildProcess,
  fakeNodePty,
  handshake,
  openSession,
  pollUntil,
  waitForClose,
  waitForLine,
} from "../helpers/hooks-socket.js";
import { projects, sessions } from "../../src/db/schema.js";
import type { ManagedBrowser } from "../../src/services/browser-manager.js";
import { forgetHostSettings } from "../helpers/stored-settings.js";

// Real integration test against the actual listening Unix socket — same
// "app.inject() can't drive this, so build a real app and connect a real
// client" reasoning as test/routes/terminal.test.ts / test/routes/events.test.ts,
// just over net.createConnection() instead of a WebSocket. node-pty and the
// systemd-run/dtach bootstrap child_process are faked the same way
// test/helpers/pty-manager-harness.ts fakes them, so this exercises the real
// hooksPlugin listener (handshake, token validation, line framing) without
// depending on a real systemd --user session.
//
// The fixture (the fakes and the raw client) is test/helpers/hooks-socket.ts,
// shared with the hooks-*.test.ts suites split out of this file (#3704).

vi.mock("node-pty", () => fakeNodePty());
vi.mock("node:child_process", async (actual) =>
  fakeChildProcess(await actual<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");

let app: Awaited<ReturnType<typeof buildApp>> | null = null;

afterEach(async () => {
  await closeHooksApp(app);
  app = null;
});

async function boot() {
  app = await buildApp();
  await app.ready();
  return app;
}

/** Resolves after `ms` — the "give the server loop a moment to have
 * destroyed it (or replied) if it were going to" wait. */
const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

describe("hooksPlugin (issue #172)", () => {
  it("listens on app.pty.hookSocketPath once ready", async () => {
    await boot();

    const socket = await connect(app!.pty.hookSocketPath);
    socket.destroy();
  });

  // The actual production incident this guards against: this socket path is
  // injected into every spawned session, so a dev backend started from
  // inside an already-running Mullion-hosted session inherits the same
  // SESSIONS_DIR (and so the same hooks.sock path) unless something
  // overrides it. Before the fix, buildApp() would unconditionally unlink
  // and rebind over an already-live listener there — silently hijacking it.
  // Now it must refuse to start, and the pre-existing listener must be left
  // untouched. hooksPlugin registers before any other socket-binding plugin
  // in app.ts's sequence, so this failure happens before anything else has
  // bound — no partial-registration cleanup needed, unlike the equivalent
  // test in control-socket.test.ts.
  it("refuses to start when hookSocketPath already has a live listener", async () => {
    const originalSessionsDir = process.env.SESSIONS_DIR;
    const scratchSessionsDir = path.join(os.tmpdir(), `hooks-collision-sessions-${process.pid}`);
    fs.mkdirSync(scratchSessionsDir, { recursive: true });
    const collisionPath = path.join(scratchSessionsDir, "hooks.sock");
    const preExisting = net.createServer(() => {});
    await new Promise<void>((resolve) => preExisting.listen(collisionPath, resolve));
    process.env.SESSIONS_DIR = scratchSessionsDir;

    try {
      await expect(buildApp()).rejects.toThrow(/already listening/i);

      // The pre-existing listener must survive completely untouched — not
      // unlinked, still reachable.
      const socket = await connect(collisionPath);
      socket.destroy();
    } finally {
      process.env.SESSIONS_DIR = originalSessionsDir;
      preExisting.close();
      fs.rmSync(scratchSessionsDir, { recursive: true, force: true });
    }
  });

  it("keeps a connection open once a valid session token handshakes", async () => {
    const socket = await handshake(await boot(), openSession(app!).hookToken);

    // No close event fires for a valid handshake — assert the connection is
    // still alive after giving the (mocked, synchronous-ish) server loop a
    // moment to have destroyed it if it were going to.
    await settle();
    expect(socket.destroyed).toBe(false);
    socket.destroy();
  });

  for (const [title, line] of [
    ["an unknown/forged token", `${JSON.stringify({ token: "forged-token" })}\n`],
    ["a malformed (non-JSON) handshake line", "not json at all\n"],
    ["a handshake object with no string token field", `${JSON.stringify({ notToken: 123 })}\n`],
  ]) {
    it(`closes the connection on ${title}`, async () => {
      const socket = await connect((await boot()).pty.hookSocketPath);
      socket.write(line);

      await waitForClose(socket);
      expect(socket.destroyed).toBe(true);
    });
  }

  it("closes the connection on an oversized line with no terminator", async () => {
    await boot();
    const warnSpy = vi.spyOn(app!.log, "warn");

    const socket = await connect(app!.pty.hookSocketPath);
    // No trailing newline — deliberately never completes a line, so this
    // only ever hits the byte-cap guard, not JSON parsing.
    socket.write("a".repeat(70_000));

    await waitForClose(socket);
    expect(socket.destroyed).toBe(true);

    // Issue #907 — the warn log must include diagnostic context so a
    // recurrence is diagnosable without timestamp correlation.
    const oversizedWarn = warnSpy.mock.calls.find(
      (call) =>
        typeof call[1] === "string" && call[1].includes("oversized line without a terminator"),
    );
    expect(oversizedWarn).toBeDefined();
    // pino-style: warn({…}, "msg") — first arg is structured fields, second
    // is the message string.
    const fields = oversizedWarn![0] as { bytesReceived: number };
    expect(fields).toMatchObject({
      bytesReceived: expect.any(Number),
    });
    expect(fields.bytesReceived).toBeGreaterThan(64 * 1024);
  });

  it("closes the connection, without crashing, when handling a message throws", async () => {
    const session = openSession(await boot());
    vi.spyOn(session, "emitHookEvent").mockImplementation(() => {
      throw new Error("boom");
    });
    const socket = await handshake(app!, session.hookToken);

    socket.write(`${JSON.stringify({ kind: "progress", phase: "done" })}\n`);

    await waitForClose(socket);
  });

  it("a token stops resolving (and a fresh connection using it is closed) once its session is killed", async () => {
    await boot();
    const token = openSession(app!).hookToken;
    app!.pty.kill("1");

    const socket = await handshake(app!, token);

    await waitForClose(socket);
    expect(socket.destroyed).toBe(true);
  });

  it("unlinks the socket file on close (onClose cleanup)", async () => {
    const socketPath = (await boot()).pty.hookSocketPath;

    await app!.close();
    app = null;

    // A fresh app can bind the same path again — proof the file was
    // actually removed, not just that the server stopped accepting.
    const second = await buildApp();
    try {
      await second.ready();
      expect(second.pty.hookSocketPath).toBe(socketPath);
      const socket = await connect(socketPath);
      socket.destroy();
    } finally {
      await second.close();
    }
  });

  describe("hook message protocol (issue #173)", () => {
    /** A handshaked socket and the reply chunks it receives. */
    async function handshakedSocket() {
      const socket = await handshake(await boot(), openSession(app!).hookToken);
      const replies: string[] = [];
      return { socket, replies };
    }

    it("accepts a well-formed message with no error reply and keeps the connection open", async () => {
      const { socket, replies } = await handshakedSocket();
      socket.on("data", (chunk: Buffer) => replies.push(chunk.toString("utf8")));
      socket.write(`${JSON.stringify({ kind: "notification", title: "hi", body: "there" })}\n`);

      await settle();
      expect(replies).toEqual([]);
      expect(socket.destroyed).toBe(false);
      socket.destroy();
    });

    it("replies with a JSON error for a malformed message but keeps the connection open", async () => {
      const { socket } = await handshakedSocket();

      const reply = await ask(socket, { kind: "notification", title: "missing body" });
      expect(reply).toHaveProperty("error");
      expect(socket.destroyed).toBe(false);
      socket.destroy();
    });

    it("survives a malformed message and still accepts a well-formed one afterward", async () => {
      const { socket, replies: repliesAfter } = await handshakedSocket();

      socket.write("not json\n");
      await waitForLine(socket);

      // The connection is still alive — a second, well-formed message after
      // the error reply produces no further error line.
      socket.on("data", (chunk: Buffer) => repliesAfter.push(chunk.toString("utf8")));
      socket.write(`${JSON.stringify({ kind: "progress", phase: "thinking" })}\n`);
      await settle();

      expect(repliesAfter).toEqual([]);
      expect(socket.destroyed).toBe(false);
      socket.destroy();
    });

    it("accepts an unrecognized kind (extensibility) with no error reply", async () => {
      const { socket, replies } = await handshakedSocket();
      socket.on("data", (chunk: Buffer) => replies.push(chunk.toString("utf8")));
      socket.write(`${JSON.stringify({ kind: "some_future_kind", extra: "field" })}\n`);

      await settle();
      expect(replies).toEqual([]);
      socket.destroy();
    });
  });

  describe("routing into the notification event model (issue #176)", () => {
    it("a real notification message flips SessionInfo.attention and appears in app.pty.listEvents()", async () => {
      await boot();
      const session = openSession(app!);
      expect(session.toInfo().attention).toBe(false);

      const socket = await handshake(app!, session.hookToken);
      socket.write(
        `${JSON.stringify({ kind: "notification", title: "Build done", body: "0 errors" })}\n`,
      );

      // Poll rather than a fixed sleep: the socket data event and this
      // process's own event emission are both async relative to write().
      await pollUntil(() => session.toInfo().attention);

      expect(session.toInfo().attention).toBe(true);
      const events = app!.pty.listEvents();
      expect(
        events.some((e) => e.kind === "attention" && e.payload.signal === "hookNotification"),
      ).toBe(true);
      socket.destroy();
    });

    it("a real review_gate waiting message appears as its own event kind", async () => {
      await boot();
      const session = openSession(app!);

      const socket = await handshake(app!, session.hookToken);
      socket.write(
        `${JSON.stringify({ kind: "review_gate", state: "waiting", prompt: "Deploy?" })}\n`,
      );

      await pollUntil(() => session.getEvents().length > 0);

      const events = session.getEvents();
      expect(events.some((e) => e.kind === "review_gate" && e.payload.state === "waiting")).toBe(
        true,
      );
      socket.destroy();
    });
  });

  describe("github_token (issue #2246)", () => {
    async function askToken(hookToken: string): Promise<Record<string, unknown>> {
      const socket = await handshake(app!, hookToken);
      const reply = await ask(socket, { kind: "github_token" });
      socket.destroy();
      return reply;
    }

    it("answers with the session's own token, and a second session cannot read it", async () => {
      await boot();
      const a = openSession(app!, {
        id: "2246",
        githubAuth: { mode: "task", token: "ghs_session_a" },
      });
      const b = openSession(app!, { id: "2247", githubAuth: { mode: "manual" } });

      expect(await askToken(a.hookToken)).toEqual({
        token: "ghs_session_a",
        username: "x-access-token",
        hostFirst: false,
      });
      // b has an entry with no token: its own actionable message, not a's token.
      const reply = await askToken(b.hookToken);
      expect(reply.token).toBeUndefined();
      expect(String(reply.error)).toMatch(/Settings/);
      expect(reply.hostFirst).toBe(true);
      expect(JSON.stringify(reply)).not.toContain("ghs_session_a");
    });

    it("recovers a local session's credential from the DB after a primary restart", async () => {
      await boot();
      const [projectRow] = app!.db
        .insert(projects)
        .values({ name: "recover-p", cwd: "/tmp", hostId: "local" })
        .returning()
        .all();
      app!.db
        .insert(sessions)
        .values({ id: 2249, projectId: projectRow.id, command: "bash", status: "active" })
        .run();
      const session = openSession(app!, { id: "2249", projectId: projectRow.id });
      // No store entry (as after a restart) and no GitHub connected: a manual
      // session is recovered as such, and told what to do.
      const reply = await askToken(session.hookToken);
      expect(String(reply.error)).toMatch(/connect GitHub/);
      expect(reply.hostFirst).toBe(true);
    });

    it("replies at once with an actionable error when there is no entry", async () => {
      await boot();
      const reply = await askToken(openSession(app!, { id: "2248" }).hookToken);
      expect(String(reply.error)).toMatch(/connect GitHub/);
    });
  });

  describe("browser_action (Feature 3.7)", () => {
    /** The page every browser_action test drives; each test overrides the
     * part its action exercises. */
    class FakePage extends EventEmitter {
      currentUrl = "about:blank";
      url() {
        return this.currentUrl;
      }
      async title() {
        return "Hook Test Page";
      }
      async goto(url: string) {
        this.currentUrl = url;
      }
      async evaluate(_script: string): Promise<unknown> {
        return null;
      }
      locator(): Record<string, unknown> {
        return {
          ariaSnapshot: async () => "- heading: Hook Test Page",
          all: async () => [],
        };
      }
    }

    /** Boots a browser-enabled app with session `id` in a local project whose
     * browser is `page`, and sends it one browser_action message. */
    async function browserReply(
      id: number,
      page: FakePage,
      message: Record<string, unknown>,
      consoleLogs: unknown[] = [],
    ) {
      process.env.BROWSER_ENABLED = "true";
      forgetHostSettings();
      try {
        await boot();
        const [projectRow] = app!.db
          .insert(projects)
          .values({ name: "test-p", cwd: "/tmp", hostId: "local" })
          .returning()
          .all();
        const session = openSession(app!, { id: String(id), projectId: projectRow.id });
        app!.db
          .insert(sessions)
          .values({ id, projectId: projectRow.id, command: "bash", status: "active" })
          .run();
        const managed = { projectId: projectRow.id, page, consoleLogs, pageErrors: [] };
        vi.spyOn(app!.browser, "getOrLaunch").mockResolvedValue(
          managed as unknown as ManagedBrowser,
        );

        const socket = await handshake(app!, session.hookToken);
        const reply = await ask(socket, { kind: "browser_action", ...message });
        socket.destroy();
        return reply;
      } finally {
        delete process.env.BROWSER_ENABLED;
        forgetHostSettings();
      }
    }

    it("handles browser_action hook message and executes browser actions locally", async () => {
      const reply = await browserReply(
        123,
        new FakePage(),
        { action: "navigate", url: "http://google.com" },
        [{ type: "log", text: "hook console test", timestamp: Date.now() }],
      );
      expect(reply.ok).toBe(true);
      expect(reply.url).toBe("http://google.com");
      expect(reply.console[0].text).toBe("hook console test");
    });

    // Regression coverage for a gap where KNOWN_BROWSER_ACTIONS (hook-protocol.ts)
    // only allowed 15 of the 19 actions the MCP use_browser/browser_action tools,
    // the REST route, and the CLI all advertise — "fill", "snapshot", "eval", and
    // "screenshot" were reachable everywhere except this hook-socket path, where
    // they were rejected with "unknown browser_action: <action>".
    //
    // Note on assertion strength: the "fill", "eval", and "screenshot" tests
    // below assert real spy calls/return values (fillSpy, evaluateSpy,
    // the base64 screenshot payload) — they exercise logic unique to that
    // action. The "snapshot" test below only proves the action clears the
    // allowlist gate; per browser-automation.ts's own "snapshot is folded
    // into every response below" comment, snapshotPage runs on every action
    // regardless, so that test doesn't exercise anything unique to
    // "snapshot" itself.
    it("handles a browser_action fill message and fills the resolved element", async () => {
      const fillSpy = vi.fn(async (_value: string) => {});
      class FillPage extends FakePage {
        locator() {
          return { ...super.locator(), fill: (value: string) => fillSpy(value) };
        }
      }
      const reply = await browserReply(124, new FillPage(), {
        action: "fill",
        ref: "e1",
        value: "hello world",
      });
      expect(reply.ok).toBe(true);
      expect(fillSpy).toHaveBeenCalledWith("hello world");
    });

    /** A page whose ref scan (`evaluate`) finds no elements. */
    class EmptyRefsPage extends FakePage {
      async evaluate(_script: string): Promise<unknown> {
        return [];
      }
    }

    it("handles a browser_action snapshot message and returns the page snapshot", async () => {
      const page = new EmptyRefsPage();
      page.currentUrl = "http://example.com";
      const reply = await browserReply(125, page, { action: "snapshot" });
      expect(reply.ok).toBe(true);
      expect(reply.snapshot.tree).toBe("- heading: Hook Test Page");
    });

    it("handles a browser_action eval message and returns the script's result", async () => {
      const evaluateSpy = vi.fn((script: string) =>
        script.includes("data-mullion-ref") ? [] : 42,
      );
      class EvalPage extends FakePage {
        async evaluate(script: string) {
          return evaluateSpy(script);
        }
      }
      const reply = await browserReply(126, new EvalPage(), { action: "eval", script: "1 + 41" });
      expect(reply.ok).toBe(true);
      expect(reply.result).toBe(42);
      expect(evaluateSpy).toHaveBeenCalledWith("1 + 41");
    });

    it("handles a browser_action screenshot message and returns a base64 PNG", async () => {
      class ScreenshotPage extends EmptyRefsPage {
        async screenshot() {
          return Buffer.from("PNGDATA");
        }
      }
      const reply = await browserReply(127, new ScreenshotPage(), { action: "screenshot" });
      expect(reply.ok).toBe(true);
      expect(reply.screenshot).toBe(Buffer.from("PNGDATA").toString("base64"));
    });
  });
});

// Issue #3174 — the delivery protocol of the hook socket: the acknowledgement
// a retried `Stop` needs, and the at-most-once guarantee behind it.
//
// A `Stop` the socket refuses (Mullion or an agent host restarting, the
// session's token not registered again yet) is dropped by the
// fire-and-forget path, and a lost Stop leaves a finished headless Task
// Master worker looking unfinished until its budget expires. So the forwarder
// delivers a Stop with an explicit acknowledgement and retries it — which
// needs the socket to (a) say whether the delivery was accepted, and (b)
// recognise a retry of a delivery that already landed, so the same event
// never reaches the session twice.
//
// (Folded in from its own hooks-delivery.test.ts, which carried a private
// copy of this file's fixture.)
describe("hook delivery protocol (issue #3174)", () => {
  /** Collects every newline-terminated line the server writes back. */
  function collectReplies(socket: net.Socket): string[] {
    const replies: string[] = [];
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        replies.push(buffer.slice(0, newlineIndex));
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");
      }
    });
    return replies;
  }

  /** Handshakes (with `deliveryId`, when given), sends `messages`, and
   * waits until `count` replies have arrived (or the wait budget runs out). */
  async function deliver(
    token: string,
    deliveryId: string | undefined,
    messages: Record<string, unknown>[],
    count: number,
  ) {
    const socket = await handshake(app!, token, deliveryId ? { deliveryId } : {});
    const replies = collectReplies(socket);
    for (const message of messages) socket.write(`${JSON.stringify(message)}\n`);
    for (let i = 0; i < 100 && replies.length < count; i++) await settle(10);
    return { socket, acks: () => replies.map((line) => JSON.parse(line)) };
  }

  const done = { kind: "progress", phase: "done" };

  it("acknowledges a delivery connection and dispatches its message", async () => {
    const session = openSession(await boot());
    const dispatched = vi.spyOn(session, "emitHookEvent");

    const { socket, acks } = await deliver(session.hookToken, "delivery-1", [done], 2);

    expect(acks()).toEqual([{ ack: "accepted" }, { ack: "delivered" }]);
    expect(dispatched).toHaveBeenCalledTimes(1);
    socket.destroy();
  });

  it("does NOT dispatch a retried delivery a second time", async () => {
    const session = openSession(await boot());
    const dispatched = vi.spyOn(session, "emitHookEvent");

    for (const _attempt of [1, 2]) {
      const { socket, acks } = await deliver(session.hookToken, "delivery-2", [done], 2);
      // The retry is acknowledged — the client stops retrying — but the
      // session never sees the event twice.
      expect(acks()).toEqual([{ ack: "accepted" }, { ack: "delivered" }]);
      socket.destroy();
    }

    expect(dispatched).toHaveBeenCalledTimes(1);
  });

  it("acknowledges each message of a multi-message delivery separately", async () => {
    const session = openSession(await boot());
    const dispatched = vi.spyOn(session, "emitHookEvent");

    const { socket, acks } = await deliver(
      session.hookToken,
      "delivery-3",
      [done, { kind: "tool_done", tool: "Bash" }],
      3,
    );

    expect(acks()).toEqual([{ ack: "accepted" }, { ack: "delivered" }, { ack: "delivered" }]);
    expect(dispatched).toHaveBeenCalledTimes(2);
    socket.destroy();
  });

  it("refuses a delivery connection whose token does not resolve", async () => {
    await boot();
    const { socket, acks } = await deliver("not-a-live-token", "delivery-4", [], 1);

    expect(acks()).toEqual([{ ack: "refused" }]);
    await waitForClose(socket);
  });

  it("leaves an ordinary fire-and-forget connection unacknowledged", async () => {
    const session = openSession(await boot());

    const { socket, acks } = await deliver(session.hookToken, undefined, [done], 0);

    await settle();
    expect(acks()).toEqual([]);
    socket.destroy();
  });
});
