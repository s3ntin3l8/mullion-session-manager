import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import type { FastifyInstance } from "fastify";
import { projects, sessions } from "../../src/db/schema.js";
import {
  HOOK_TOKEN_RECHECK_INTERVAL_MS,
  recheckAdoptedHookTokensForApp,
} from "../../src/plugins/pty.js";
import { adoptedHookTokenIds } from "../../src/services/hook-token-adopt.js";

// Issue #3881 — on the PRIMARY, an interactive session that survived a
// restart gets its persisted hook token back at boot, without a browser
// reattaching it — but only when it has a `sessions` row that is not killed.
//
// Through the real boot path (`buildApp()`, primary role) and the real hook
// socket (src/plugins/hooks.ts). Only what would touch the machine is faked,
// the same way test/plugins/hooks-agent-adopted-recheck.test.ts does it:
// `node:child_process`'s `spawn` (so the systemd listing is canned and a real
// `systemd-run` can never fire), and a scope's dtach socket is a real
// `net.Server` at `<sessionsDir>/<id>.sock`.

const childState = vi.hoisted(() => ({ scopeListing: "", spawns: [] as string[] }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn((command: string, args: readonly string[] = []) => {
      childState.spawns.push([command, ...args].join(" "));
      const child = new EventEmitter() as EventEmitter & {
        stdout?: EventEmitter;
        kill: () => void;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
      };
      child.stdout = new EventEmitter();
      child.kill = () => {};
      child.exitCode = null;
      child.signalCode = null;
      setImmediate(() => {
        if (command === "systemctl" && args.includes("list-units")) {
          child.stdout?.emit("data", Buffer.from(childState.scopeListing));
        }
        child.emit("exit", 0);
        setImmediate(() => child.emit("close", 0));
      });
      return child;
    }),
  };
});

const { buildTestApp } = await import("../helpers/app.js");
const { deriveInstanceId } = await import("../../src/services/session-process.js");

const SWEEP_FINISHED = "boot sweep of surviving hook tokens finished";
const SWEEP_SKIPPED = "some surviving hook tokens could not be re-registered";

/** A well-formed, per-id hook token (48 lowercase hex characters). */
function tokenFor(id: number): string {
  return id.toString(16).padStart(2, "0").slice(-2).repeat(24);
}

function connect(socketPath: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

async function expectHandshakeAccepted(app: FastifyInstance, token: string): Promise<void> {
  const socket = await connect(app.pty.hookSocketPath);
  const line = new Promise<string>((resolve) => {
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline !== -1) resolve(buffer.slice(0, newline));
    });
  });
  socket.write(`${JSON.stringify({ token })}\n`);
  socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);
  // Only an ACCEPTED handshake ever gets a reply on the same connection.
  expect(JSON.parse(await line)).toHaveProperty("additionalContext");
  socket.destroy();
}

async function expectHandshakeRefused(app: FastifyInstance, token: string): Promise<void> {
  const socket = await connect(app.pty.hookSocketPath);
  // Bounded, so a regression that keeps the connection open fails fast
  // instead of burning the whole test timeout.
  const closed = Promise.race([
    new Promise<boolean>((resolve) => socket.once("close", () => resolve(true))),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000)),
  ]);
  socket.write(`${JSON.stringify({ token })}\n`);
  const wasClosed = await closed;
  socket.destroy();
  expect(wasClosed).toBe(true);
}

describe("the primary re-registers surviving interactive sessions' hook tokens (issue #3881)", () => {
  let sessionsDir: string;
  const servers = new Map<number, net.Server>();
  const alive = new Set<number>();

  function writeListing(): void {
    const instanceId = deriveInstanceId(sessionsDir);
    childState.scopeListing = [...alive]
      .map(
        (id) =>
          `crs-session-${instanceId}-${id}.scope loaded active running dtach -n ${path.join(sessionsDir, `${id}.sock`)} /bin/bash -lc agent`,
      )
      .join("\n");
  }

  /** A scope that survived the restart: its token file, a live socket, a listing row. */
  async function addAliveScope(id: number): Promise<void> {
    fs.writeFileSync(path.join(sessionsDir, `${id}.token`), tokenFor(id));
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path.join(sessionsDir, `${id}.sock`), () => resolve());
    });
    servers.set(id, server);
    alive.add(id);
    writeListing();
  }

  async function killScope(id: number): Promise<void> {
    alive.delete(id);
    writeListing();
    const server = servers.get(id);
    servers.delete(id);
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    // The listing is cached for a few hundred ms (OWNED_SCOPES_TTL_MS).
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  function insertRow(
    app: FastifyInstance,
    id: number,
    status: "active" | "killed",
    hostId: string | null = null,
  ): void {
    const [project] = app.db
      .insert(projects)
      .values({ name: `p${id}`, cwd: `/work/p${id}` })
      .returning()
      .all();
    app.db
      .insert(sessions)
      .values({ id, projectId: project.id, command: "claude", status, hostId })
      .run();
  }

  /** Builds the primary app, lets `seed` fill the DB, then readies it and waits for the sweep. */
  async function bootPrimary(
    seed: (app: FastifyInstance) => void,
  ): Promise<{ app: FastifyInstance; warn: ReturnType<typeof vi.spyOn> }> {
    const app = await buildTestApp();
    seed(app);
    const info = vi.spyOn(app.log, "info");
    const warn = vi.spyOn(app.log, "warn");
    await app.ready();
    await vi.waitFor(
      () => expect(info.mock.calls.some((call) => call.includes(SWEEP_FINISHED))).toBe(true),
      { timeout: 10_000, interval: 20 },
    );
    return { app, warn };
  }

  beforeEach(() => {
    sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-primary-sessions-"));
    process.env.SESSIONS_DIR = sessionsDir;
    childState.scopeListing = "";
    childState.spawns = [];
  });

  afterEach(async () => {
    delete process.env.SESSIONS_DIR;
    for (const server of servers.values()) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    servers.clear();
    alive.clear();
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  });

  it("accepts the token of a live scope with an active row, without any attach or create", async () => {
    await addAliveScope(101);
    const attach = vi.fn();
    const { app } = await bootPrimary((built) => {
      insertRow(built, 101, "active");
      vi.spyOn(built.pty, "getOrCreate").mockImplementation(attach);
    });

    await expectHandshakeAccepted(app, tokenFor(101));
    expect(attach).not.toHaveBeenCalled();
    expect(app.pty.get("101")).toBeUndefined();
    expect(childState.spawns.some((spawn) => spawn.includes("systemd-run"))).toBe(false);
  });

  it("refuses the token of a live scope whose row is killed, and says why", async () => {
    await addAliveScope(102);
    const { app, warn } = await bootPrimary((built) => insertRow(built, 102, "killed"));

    await expectHandshakeRefused(app, tokenFor(102));
    const skip = warn.mock.calls.find((call: unknown[]) => call.includes(SWEEP_SKIPPED));
    expect(skip?.[0]).toEqual({ skipped: [{ sessionId: "102", reason: "not-allowed" }] });
    // Ids and reasons only — never a token value.
    expect(JSON.stringify(warn.mock.calls)).not.toContain(tokenFor(102));
  });

  it("refuses the token of a live scope with no sessions row", async () => {
    await addAliveScope(103);
    const { app, warn } = await bootPrimary(() => {});

    await expectHandshakeRefused(app, tokenFor(103));
    const skip = warn.mock.calls.find((call: unknown[]) => call.includes(SWEEP_SKIPPED));
    expect(skip?.[0]).toEqual({ skipped: [{ sessionId: "103", reason: "not-allowed" }] });
  });

  it("registers nothing when the sessions row query fails (fails closed)", async () => {
    await addAliveScope(107);
    const app = await buildTestApp();
    insertRow(app, 107, "active");
    const error = vi.spyOn(app.log, "error");
    // Fail only qualifyingLocalSessionIds's own query (selection `{ id, hostId }`):
    // other onReady hooks read the DB too and must keep working.
    const select = app.db.select.bind(app.db);
    vi.spyOn(app.db, "select").mockImplementation(((fields?: Record<string, unknown>) => {
      if (fields && Object.keys(fields).sort().join(",") === "hostId,id") {
        throw new Error("row query failed");
      }
      return fields ? select(fields as never) : select();
    }) as typeof app.db.select);
    await app.ready();
    await vi.waitFor(
      () =>
        expect(
          error.mock.calls.some((call) =>
            call.includes("boot adoption of surviving hook tokens failed"),
          ),
        ).toBe(true),
      { timeout: 10_000, interval: 20 },
    );

    await expectHandshakeRefused(app, tokenFor(107));
    expect(adoptedHookTokenIds()).not.toContain("107");
  });

  it("forgets a primary-adopted token once its scope reports dead", async () => {
    await addAliveScope(104);
    const { app } = await bootPrimary((built) => insertRow(built, 104, "active"));
    await expectHandshakeAccepted(app, tokenFor(104));
    expect(adoptedHookTokenIds()).toContain("104");

    await killScope(104);
    const result = await recheckAdoptedHookTokensForApp(app);

    expect(result.forgotten).toContain("104");
    await expectHandshakeRefused(app, tokenFor(104));
  });

  it("refuses the token of a live local scope whose row lives on another host", async () => {
    await addAliveScope(105);
    const { app } = await bootPrimary((built) => insertRow(built, 105, "active", "remote-host"));

    await expectHandshakeRefused(app, tokenFor(105));
  });

  it("re-checks primary-adopted tokens on its own timer", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await addAliveScope(106);
      const { app } = await bootPrimary((built) => insertRow(built, 106, "active"));
      const info = vi.spyOn(app.log, "info");
      await killScope(106);

      await vi.advanceTimersByTimeAsync(HOOK_TOKEN_RECHECK_INTERVAL_MS);
      await vi.waitFor(
        () =>
          expect(
            info.mock.calls.some((call) =>
              call.includes("forgot the hook tokens of adopted sessions whose scope died"),
            ),
          ).toBe(true),
        { timeout: 10_000, interval: 20 },
      );
      await expectHandshakeRefused(app, tokenFor(106));
    } finally {
      vi.useRealTimers();
    }
  });
});
