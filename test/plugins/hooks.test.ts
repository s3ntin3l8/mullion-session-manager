import { describe, it, expect, afterEach, vi } from "vitest";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import {
  closeHooksApp,
  connect,
  fakeChildProcess,
  fakeNodePty,
  waitForClose,
  waitForLine,
} from "../helpers/hooks-socket.js";
import { projects, sessions } from "../../src/db/schema.js";
import type { ManagedBrowser } from "../../src/services/browser-manager.js";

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

describe("hooksPlugin (issue #172)", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;

  afterEach(async () => {
    await closeHooksApp(app);
    app = null;
  });

  it("listens on app.pty.hookSocketPath once ready", async () => {
    app = await buildApp();
    await app.ready();

    const socket = await connect(app.pty.hookSocketPath);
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
    app = await buildApp();
    await app.ready();
    const session = app.pty.getOrCreate({
      id: "1",
      cwd: "/tmp",
      command: "bash",
      cols: 80,
      rows: 24,
    });

    const socket = await connect(app.pty.hookSocketPath);
    socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);

    // No close event fires for a valid handshake — assert the connection is
    // still alive after giving the (mocked, synchronous-ish) server loop a
    // moment to have destroyed it if it were going to.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(socket.destroyed).toBe(false);
    socket.destroy();
  });

  it("closes the connection on an unknown/forged token", async () => {
    app = await buildApp();
    await app.ready();

    const socket = await connect(app.pty.hookSocketPath);
    socket.write(`${JSON.stringify({ token: "forged-token" })}\n`);

    await waitForClose(socket);
    expect(socket.destroyed).toBe(true);
  });

  it("closes the connection on a malformed (non-JSON) handshake line", async () => {
    app = await buildApp();
    await app.ready();

    const socket = await connect(app.pty.hookSocketPath);
    socket.write("not json at all\n");

    await waitForClose(socket);
    expect(socket.destroyed).toBe(true);
  });

  it("closes the connection on a handshake object with no string token field", async () => {
    app = await buildApp();
    await app.ready();

    const socket = await connect(app.pty.hookSocketPath);
    socket.write(`${JSON.stringify({ notToken: 123 })}\n`);

    await waitForClose(socket);
    expect(socket.destroyed).toBe(true);
  });

  it("closes the connection on an oversized line with no terminator", async () => {
    app = await buildApp();
    await app.ready();

    const warnSpy = vi.spyOn(app.log, "warn");

    const socket = await connect(app.pty.hookSocketPath);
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

  it("a token stops resolving (and a fresh connection using it is closed) once its session is killed", async () => {
    app = await buildApp();
    await app.ready();
    const session = app.pty.getOrCreate({
      id: "1",
      cwd: "/tmp",
      command: "bash",
      cols: 80,
      rows: 24,
    });
    const token = session.hookToken;
    app.pty.kill("1");

    const socket = await connect(app.pty.hookSocketPath);
    socket.write(`${JSON.stringify({ token })}\n`);

    await waitForClose(socket);
    expect(socket.destroyed).toBe(true);
  });

  it("unlinks the socket file on close (onClose cleanup)", async () => {
    app = await buildApp();
    await app.ready();
    const socketPath = app.pty.hookSocketPath;

    await app.close();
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
    async function handshakedSocket(app_: Awaited<ReturnType<typeof buildApp>>) {
      const session = app_.pty.getOrCreate({
        id: "1",
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
      });
      const socket = await connect(app_.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      return socket;
    }

    it("accepts a well-formed message with no error reply and keeps the connection open", async () => {
      app = await buildApp();
      await app.ready();
      const socket = await handshakedSocket(app);

      const replies: string[] = [];
      socket.on("data", (chunk: Buffer) => replies.push(chunk.toString("utf8")));
      socket.write(`${JSON.stringify({ kind: "notification", title: "hi", body: "there" })}\n`);

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(replies).toEqual([]);
      expect(socket.destroyed).toBe(false);
      socket.destroy();
    });

    it("replies with a JSON error for a malformed message but keeps the connection open", async () => {
      app = await buildApp();
      await app.ready();
      const socket = await handshakedSocket(app);

      socket.write(`${JSON.stringify({ kind: "notification", title: "missing body" })}\n`);
      const replyLine = await waitForLine(socket);

      const reply = JSON.parse(replyLine);
      expect(reply).toHaveProperty("error");
      expect(socket.destroyed).toBe(false);
      socket.destroy();
    });

    it("survives a malformed message and still accepts a well-formed one afterward", async () => {
      app = await buildApp();
      await app.ready();
      const socket = await handshakedSocket(app);

      socket.write("not json\n");
      await waitForLine(socket);

      // The connection is still alive — a second, well-formed message after
      // the error reply produces no further error line.
      const repliesAfter: string[] = [];
      socket.on("data", (chunk: Buffer) => repliesAfter.push(chunk.toString("utf8")));
      socket.write(`${JSON.stringify({ kind: "progress", phase: "thinking" })}\n`);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(repliesAfter).toEqual([]);
      expect(socket.destroyed).toBe(false);
      socket.destroy();
    });

    it("accepts an unrecognized kind (extensibility) with no error reply", async () => {
      app = await buildApp();
      await app.ready();
      const socket = await handshakedSocket(app);

      const replies: string[] = [];
      socket.on("data", (chunk: Buffer) => replies.push(chunk.toString("utf8")));
      socket.write(`${JSON.stringify({ kind: "some_future_kind", extra: "field" })}\n`);

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(replies).toEqual([]);
      socket.destroy();
    });
  });

  describe("routing into the notification event model (issue #176)", () => {
    it("a real notification message flips SessionInfo.attention and appears in app.pty.listEvents()", async () => {
      app = await buildApp();
      await app.ready();
      const session = app.pty.getOrCreate({
        id: "1",
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
      });
      expect(session.toInfo().attention).toBe(false);

      const socket = await connect(app.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      socket.write(
        `${JSON.stringify({ kind: "notification", title: "Build done", body: "0 errors" })}\n`,
      );

      // Poll rather than a fixed sleep: the socket data event and this
      // process's own event emission are both async relative to write().
      for (let i = 0; i < 50 && !session.toInfo().attention; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      expect(session.toInfo().attention).toBe(true);
      const events = app.pty.listEvents();
      expect(
        events.some((e) => e.kind === "attention" && e.payload.signal === "hookNotification"),
      ).toBe(true);
      socket.destroy();
    });

    it("a real review_gate waiting message appears as its own event kind", async () => {
      app = await buildApp();
      await app.ready();
      const session = app.pty.getOrCreate({
        id: "1",
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
      });

      const socket = await connect(app.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      socket.write(
        `${JSON.stringify({ kind: "review_gate", state: "waiting", prompt: "Deploy?" })}\n`,
      );

      for (let i = 0; i < 50 && session.getEvents().length === 0; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      const events = session.getEvents();
      expect(events.some((e) => e.kind === "review_gate" && e.payload.state === "waiting")).toBe(
        true,
      );
      socket.destroy();
    });
  });

  describe("github_token (issue #2246)", () => {
    async function ask(hookToken: string): Promise<Record<string, unknown>> {
      const socket = await connect(app!.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: hookToken })}\n`);
      const replyPromise = waitForLine(socket);
      socket.write(`${JSON.stringify({ kind: "github_token" })}\n`);
      const reply = JSON.parse(await replyPromise);
      socket.destroy();
      return reply;
    }

    it("answers with the session's own token, and a second session cannot read it", async () => {
      app = await buildApp();
      await app.ready();
      const spawn = (id: string, githubAuth?: { mode: "manual" | "task"; token?: string }) =>
        app!.pty.getOrCreate({ id, cwd: "/tmp", command: "bash", cols: 80, rows: 24, githubAuth });
      const a = spawn("2246", { mode: "task", token: "ghs_session_a" });
      const b = spawn("2247", { mode: "manual" });

      expect(await ask(a.hookToken)).toEqual({
        token: "ghs_session_a",
        username: "x-access-token",
        hostFirst: false,
      });
      // b has an entry with no token: its own actionable message, not a's token.
      const reply = await ask(b.hookToken);
      expect(reply.token).toBeUndefined();
      expect(String(reply.error)).toMatch(/Settings/);
      expect(reply.hostFirst).toBe(true);
      expect(JSON.stringify(reply)).not.toContain("ghs_session_a");
    });

    it("recovers a local session's credential from the DB after a primary restart", async () => {
      app = await buildApp();
      await app.ready();
      const [projectRow] = app.db
        .insert(projects)
        .values({ name: "recover-p", cwd: "/tmp", hostId: "local" })
        .returning()
        .all();
      app.db
        .insert(sessions)
        .values({ id: 2249, projectId: projectRow.id, command: "bash", status: "active" })
        .run();
      const session = app.pty.getOrCreate({
        id: "2249",
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
        projectId: projectRow.id,
      });
      // No store entry (as after a restart) and no GitHub connected: a manual
      // session is recovered as such, and told what to do.
      const reply = await ask(session.hookToken);
      expect(String(reply.error)).toMatch(/connect GitHub/);
      expect(reply.hostFirst).toBe(true);
    });

    it("replies at once with an actionable error when there is no entry", async () => {
      app = await buildApp();
      await app.ready();
      const session = app.pty.getOrCreate({
        id: "2248",
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
      });
      const reply = await ask(session.hookToken);
      expect(String(reply.error)).toMatch(/connect GitHub/);
    });
  });

  describe("browser_action (Feature 3.7)", () => {
    it("handles browser_action hook message and executes browser actions locally", async () => {
      process.env.BROWSER_ENABLED = "true";
      try {
        app = await buildApp();
        await app.ready();

        const [projectRow] = app.db
          .insert(projects)
          .values({ name: "test-p", cwd: "/tmp", hostId: "local" })
          .returning()
          .all();

        const session = app.pty.getOrCreate({
          id: "123",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
          projectId: projectRow.id,
        });

        app.db
          .insert(sessions)
          .values({ id: 123, projectId: projectRow.id, command: "bash", status: "active" })
          .run();

        class FakePage extends EventEmitter {
          currentUrl = "about:blank";
          // The spy takes the same (url, opts) pair the real page.goto()
          // does — goto() forwards both.
          gotoSpy = vi.fn(async (url: string, _opts?: unknown) => {
            this.currentUrl = url;
          });
          url() {
            return this.currentUrl;
          }
          async title() {
            return "Hook Test Page";
          }
          async goto(url: string, opts?: unknown) {
            return this.gotoSpy(url, opts);
          }
          async evaluate() {
            return null;
          }
          locator() {
            return {
              ariaSnapshot: async () => "- heading: Hook Test Page",
              all: async () => [],
            };
          }
        }

        const fakePage = new FakePage();
        const fakeManaged = {
          projectId: projectRow.id,
          page: fakePage,
          consoleLogs: [{ type: "log", text: "hook console test", timestamp: Date.now() }],
          pageErrors: [],
        };
        vi.spyOn(app.browser, "getOrLaunch").mockResolvedValue(
          fakeManaged as unknown as ManagedBrowser,
        );

        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);

        const replyPromise = waitForLine(socket);
        socket.write(
          `${JSON.stringify({
            kind: "browser_action",
            action: "navigate",
            url: "http://google.com",
          })}\n`,
        );

        const reply = JSON.parse(await replyPromise);
        expect(reply.ok).toBe(true);
        expect(reply.url).toBe("http://google.com");
        expect(reply.console[0].text).toBe("hook console test");

        socket.destroy();
      } finally {
        delete process.env.BROWSER_ENABLED;
      }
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
      process.env.BROWSER_ENABLED = "true";
      try {
        app = await buildApp();
        await app.ready();

        const [projectRow] = app.db
          .insert(projects)
          .values({ name: "test-p", cwd: "/tmp", hostId: "local" })
          .returning()
          .all();

        const session = app.pty.getOrCreate({
          id: "124",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
          projectId: projectRow.id,
        });

        app.db
          .insert(sessions)
          .values({ id: 124, projectId: projectRow.id, command: "bash", status: "active" })
          .run();

        class FakePage extends EventEmitter {
          currentUrl = "about:blank";
          fillSpy = vi.fn(async (_value: string) => {});
          // The spy takes the same (url, opts) pair the real page.goto()
          // does — goto() forwards both.
          gotoSpy = vi.fn(async (url: string, _opts?: unknown) => {
            this.currentUrl = url;
          });
          url() {
            return this.currentUrl;
          }
          async title() {
            return "Hook Test Page";
          }
          async goto(url: string, opts?: unknown) {
            return this.gotoSpy(url, opts);
          }
          async evaluate() {
            return null;
          }
          locator() {
            return {
              ariaSnapshot: async () => "- heading: Hook Test Page",
              all: async () => [],
              fill: (value: string) => this.fillSpy(value),
            };
          }
        }

        const fakePage = new FakePage();
        const fakeManaged = {
          projectId: projectRow.id,
          page: fakePage,
          consoleLogs: [],
          pageErrors: [],
        };
        vi.spyOn(app.browser, "getOrLaunch").mockResolvedValue(
          fakeManaged as unknown as ManagedBrowser,
        );

        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);

        const replyPromise = waitForLine(socket);
        socket.write(
          `${JSON.stringify({
            kind: "browser_action",
            action: "fill",
            ref: "e1",
            value: "hello world",
          })}\n`,
        );

        const reply = JSON.parse(await replyPromise);
        expect(reply.ok).toBe(true);
        expect(fakePage.fillSpy).toHaveBeenCalledWith("hello world");

        socket.destroy();
      } finally {
        delete process.env.BROWSER_ENABLED;
      }
    });

    it("handles a browser_action snapshot message and returns the page snapshot", async () => {
      process.env.BROWSER_ENABLED = "true";
      try {
        app = await buildApp();
        await app.ready();

        const [projectRow] = app.db
          .insert(projects)
          .values({ name: "test-p", cwd: "/tmp", hostId: "local" })
          .returning()
          .all();

        const session = app.pty.getOrCreate({
          id: "125",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
          projectId: projectRow.id,
        });

        app.db
          .insert(sessions)
          .values({ id: 125, projectId: projectRow.id, command: "bash", status: "active" })
          .run();

        class FakePage extends EventEmitter {
          currentUrl = "http://example.com";
          url() {
            return this.currentUrl;
          }
          async title() {
            return "Hook Test Page";
          }
          async goto() {}
          async evaluate() {
            return [];
          }
          locator() {
            return {
              ariaSnapshot: async () => "- heading: Hook Test Page",
              all: async () => [],
            };
          }
        }

        const fakePage = new FakePage();
        const fakeManaged = {
          projectId: projectRow.id,
          page: fakePage,
          consoleLogs: [],
          pageErrors: [],
        };
        vi.spyOn(app.browser, "getOrLaunch").mockResolvedValue(
          fakeManaged as unknown as ManagedBrowser,
        );

        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);

        const replyPromise = waitForLine(socket);
        socket.write(`${JSON.stringify({ kind: "browser_action", action: "snapshot" })}\n`);

        const reply = JSON.parse(await replyPromise);
        expect(reply.ok).toBe(true);
        expect(reply.snapshot.tree).toBe("- heading: Hook Test Page");

        socket.destroy();
      } finally {
        delete process.env.BROWSER_ENABLED;
      }
    });

    it("handles a browser_action eval message and returns the script's result", async () => {
      process.env.BROWSER_ENABLED = "true";
      try {
        app = await buildApp();
        await app.ready();

        const [projectRow] = app.db
          .insert(projects)
          .values({ name: "test-p", cwd: "/tmp", hostId: "local" })
          .returning()
          .all();

        const session = app.pty.getOrCreate({
          id: "126",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
          projectId: projectRow.id,
        });

        app.db
          .insert(sessions)
          .values({ id: 126, projectId: projectRow.id, command: "bash", status: "active" })
          .run();

        class FakePage extends EventEmitter {
          currentUrl = "about:blank";
          evaluateSpy = vi.fn((script: string) => {
            if (script.includes("data-mullion-ref")) return [];
            return 42;
          });
          url() {
            return this.currentUrl;
          }
          async title() {
            return "Hook Test Page";
          }
          async goto() {}
          async evaluate(script: string) {
            return this.evaluateSpy(script);
          }
          locator() {
            return {
              ariaSnapshot: async () => "- heading: Hook Test Page",
              all: async () => [],
            };
          }
        }

        const fakePage = new FakePage();
        const fakeManaged = {
          projectId: projectRow.id,
          page: fakePage,
          consoleLogs: [],
          pageErrors: [],
        };
        vi.spyOn(app.browser, "getOrLaunch").mockResolvedValue(
          fakeManaged as unknown as ManagedBrowser,
        );

        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);

        const replyPromise = waitForLine(socket);
        socket.write(
          `${JSON.stringify({ kind: "browser_action", action: "eval", script: "1 + 41" })}\n`,
        );

        const reply = JSON.parse(await replyPromise);
        expect(reply.ok).toBe(true);
        expect(reply.result).toBe(42);
        expect(fakePage.evaluateSpy).toHaveBeenCalledWith("1 + 41");

        socket.destroy();
      } finally {
        delete process.env.BROWSER_ENABLED;
      }
    });

    it("handles a browser_action screenshot message and returns a base64 PNG", async () => {
      process.env.BROWSER_ENABLED = "true";
      try {
        app = await buildApp();
        await app.ready();

        const [projectRow] = app.db
          .insert(projects)
          .values({ name: "test-p", cwd: "/tmp", hostId: "local" })
          .returning()
          .all();

        const session = app.pty.getOrCreate({
          id: "127",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
          projectId: projectRow.id,
        });

        app.db
          .insert(sessions)
          .values({ id: 127, projectId: projectRow.id, command: "bash", status: "active" })
          .run();

        class FakePage extends EventEmitter {
          currentUrl = "about:blank";
          screenshotBuffer = Buffer.from("PNGDATA");
          url() {
            return this.currentUrl;
          }
          async title() {
            return "Hook Test Page";
          }
          async goto() {}
          async evaluate() {
            return [];
          }
          async screenshot() {
            return this.screenshotBuffer;
          }
          locator() {
            return {
              ariaSnapshot: async () => "- heading: Hook Test Page",
              all: async () => [],
            };
          }
        }

        const fakePage = new FakePage();
        const fakeManaged = {
          projectId: projectRow.id,
          page: fakePage,
          consoleLogs: [],
          pageErrors: [],
        };
        vi.spyOn(app.browser, "getOrLaunch").mockResolvedValue(
          fakeManaged as unknown as ManagedBrowser,
        );

        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);

        const replyPromise = waitForLine(socket);
        socket.write(`${JSON.stringify({ kind: "browser_action", action: "screenshot" })}\n`);

        const reply = JSON.parse(await replyPromise);
        expect(reply.ok).toBe(true);
        expect(reply.screenshot).toBe(Buffer.from("PNGDATA").toString("base64"));

        socket.destroy();
      } finally {
        delete process.env.BROWSER_ENABLED;
      }
    });
  });
});
