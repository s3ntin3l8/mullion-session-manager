import { vi } from "vitest";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import type { getDb } from "../../src/db/client.js";
import type { PtyManager } from "../../src/services/pty-manager.js";
import { settings } from "../../src/db/schema.js";

// The shared fixture of the hooksPlugin suites (test/plugins/hooks.test.ts and
// the hooks-*.test.ts suites split out of it, #3704): a real listening hook
// socket and a raw net client, with node-pty and the systemd-run/dtach
// bootstrap child_process faked. See hooks.test.ts's header for why these
// suites drive a real socket instead of app.inject().
//
// The `vi.mock()` calls themselves stay in each suite (a factory is hoisted
// per file); they only call into what is exported here:
//
//   vi.mock("node-pty", () => fakeNodePty());
//   vi.mock("node:child_process", async (actual) =>
//     fakeChildProcess(await actual<typeof ChildProcess>()),
//   );

export class FakePty {
  dataListeners: Array<(data: string) => void> = [];
  exitListeners: Array<() => void> = [];
  onData(cb: (data: string) => void) {
    this.dataListeners.push(cb);
    return { dispose: () => {} };
  }
  onExit(cb: () => void) {
    this.exitListeners.push(cb);
    return { dispose: () => {} };
  }
  write() {}
  resize() {}
  kill() {}
}

/** The `node-pty` replacement: every spawn is a `FakePty`. */
export function fakeNodePty() {
  return { spawn: vi.fn(() => new FakePty()) };
}

/** The `node:child_process` replacement: the real module, with a `spawn`
 * whose child exits 0 on the next tick. */
export function fakeChildProcess(actual: typeof ChildProcess) {
  return {
    ...actual,
    spawn: vi.fn(() => {
      const ee = new EventEmitter() as EventEmitter & { stdout?: EventEmitter };
      setImmediate(() => ee.emit("exit", 0));
      return ee;
    }),
  };
}

/** Connects a raw net socket to `path`, resolving once actually connected. */
export function connect(path: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(path);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

/** Resolves once `socket` closes (server-initiated destroy, in every test
 * that uses it) — the thing every "was this connection rejected" assertion
 * in hooks.test.ts actually waits on. */
export function waitForClose(socket: net.Socket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.destroyed) {
      resolve();
      return;
    }
    socket.once("close", () => resolve());
  });
}

/** Resolves with the first complete newline-terminated line the server
 * writes back (issue #173's error-reply path) — used by hooks.test.ts's
 * "malformed message gets an error reply but stays open" tests, and by every
 * hooks-*.test.ts suite that reads a reply. */
export function waitForLine(socket: net.Socket): Promise<string> {
  return new Promise((resolve) => {
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex !== -1) resolve(buffer.slice(0, newlineIndex));
    });
  });
}

type SessionOpts = Parameters<PtyManager["getOrCreate"]>[0];

/** The suites' default session: id "1", a plain shell in /tmp, 80x24 —
 * `opts` overrides any of it. */
export function openSession(app: { pty: PtyManager }, opts: Partial<SessionOpts> = {}) {
  return app.pty.getOrCreate({
    id: "1",
    cwd: "/tmp",
    command: "bash",
    cols: 80,
    rows: 24,
    ...opts,
  });
}

/** Connects to the hook socket and writes the handshake line for `token`
 * (plus any extra handshake fields, e.g. a `deliveryId`). */
export async function handshake(
  app: { pty: PtyManager },
  token: string,
  extra: Record<string, unknown> = {},
): Promise<net.Socket> {
  const socket = await connect(app.pty.hookSocketPath);
  socket.write(`${JSON.stringify({ token, ...extra })}\n`);
  return socket;
}

/** Writes one message line and resolves with the parsed first reply line. */
export async function ask(socket: net.Socket, message: Record<string, unknown>) {
  const reply = waitForLine(socket);
  socket.write(`${JSON.stringify(message)}\n`);
  return JSON.parse(await reply);
}

/** Yields to the event loop (up to 50 turns) until `done()` holds — the
 * socket data event and the server's own handling are both async relative
 * to a write(). */
export async function pollUntil(done: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !done(); i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Each suite's afterEach: resets the stored settings, closes the test's app,
 * then sweeps the session state files it left behind. */
export async function closeHooksApp(
  app: { close(): Promise<unknown>; db?: ReturnType<typeof getDb> } | null,
): Promise<void> {
  try {
    if (app) {
      // Every `it()` in a suite shares one DB (test/setup.ts isolates per
      // file, not per test), so a test's `PATCH /api/settings` (say,
      // `sessions.injectAgentGuide: false`) would otherwise leak into
      // whichever test runs next and relies on the defaults (#3793).
      // Deleting the row puts every setting back to its default, as
      // test/helpers/sessions-routes.ts does for its suites. It goes through
      // the app's own connection (an app without a DB has nothing to reset),
      // and the `finally`s keep a failed reset from skipping the close or
      // the sweep.
      try {
        app.db?.delete(settings).run();
      } finally {
        await app.close();
      }
    }
  } finally {
    sweepSessionStateFiles();
  }
}

function sweepSessionStateFiles(): void {
  // A8 fix (pty-manager.ts) — Session.kill() now flushes its state file
  // synchronously (instead of relying on a 5s debounce timer that a fast
  // test never gave time to fire), so app.close() -> killAll() -> kill()
  // above now genuinely writes `<id>.state.json` to disk for every
  // tracked session, every time. These suites' tests all reuse session id
  // "1" (see openPendingPromote and friends) against the ONE SESSIONS_DIR
  // shared by the whole file (test/setup.ts sets it once per file, not
  // per test) — before the A8 fix, that state file was never actually
  // written within a fast test's lifetime, so each fresh buildApp()'s
  // brand-new Session("1") constructor found nothing to restore. Now that
  // writes genuinely land on disk, a later test's "fresh" session 1
  // restores the PREVIOUS test's promoteState/promoteSummary/etc. instead
  // of starting clean — sweeping the directory here restores the
  // isolation these tests always assumed, correctly, they had.
  if (process.env.SESSIONS_DIR && fs.existsSync(process.env.SESSIONS_DIR)) {
    for (const entry of fs.readdirSync(process.env.SESSIONS_DIR)) {
      if (entry.endsWith(".state.json")) {
        fs.rmSync(path.join(process.env.SESSIONS_DIR, entry), { force: true });
      }
    }
  }
}
