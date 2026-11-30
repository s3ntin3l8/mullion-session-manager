import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import type { Socket } from "node:net";
import fs from "node:fs";
import crypto from "node:crypto";
import { vi } from "vitest";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import { WebSocket as NodeWebSocket } from "ws";
import { overrideDefaultRequestTimeoutForTests } from "../../src/services/remote-host-client.js";
import { redeemPairingCode } from "../../src/services/agent-pairing-redeem.js";
import { identityStatePath, loadAgentIdentity } from "../../src/services/agent-identity.js";
import { connectTestChannel, seedHostResponse } from "../helpers/hosts.js";
import { AGENT_CHANNEL_AUTH_HEADER } from "../../src/services/agent-channel-tunnel.js";

// Two real buildApp() instances in one process — one "agent" (a remote
// host), one "primary" — proving the whole proxy chain end-to-end: register
// the agent as a host, spawn a session through it, attach through the
// primary's own /ws/terminal and confirm bytes actually flow, then tear the
// agent down and confirm the reconciler skips it instead of mass-killing
// its sessions (issue #26 landmine #1). Faked node-pty/child_process the
// same combined way as test/helpers/internal-routes.ts, since both roles here
// exercise PtyManager.
const fakePtyChildren: FakePty[] = [];

class FakePty {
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
  emitData(chunk: string) {
    for (const cb of this.dataListeners) cb(chunk);
  }
}

vi.mock("node-pty", () => ({
  spawn: vi.fn(() => {
    const child = new FakePty();
    fakePtyChildren.push(child);
    return child;
  }),
}));

// Perf audit finding B8(2) — PtyManager.isMasterAliveBatch replies with
// `systemctl --user list-units ... crs-session-*.scope`, one call for the
// whole batch, instead of one `is-active` spawn per id. Tracked here (same
// approach as test/helpers/internal-routes.ts's own mock) by recording every
// unit name a fake `systemd-run -u <unit>` spawn below "activates", so
// list-units' fake reply matches whichever sessions this file has actually
// spawned so far — this file's own `reconcileExitedSessions` calls need a
// real per-unit answer, not the `is-active` branch's blanket "always
// active" shortcut (which has no equivalent for list-units: an empty/
// generic reply would report every id as not-alive and mass-flip this
// file's real local sessions to "exited").
const activeScopeUnits = new Set<string>();

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn((file: string, args: string[] = [], options?: unknown) => {
      // `git` (issue #345's dock-preview-worktree describe block below) is
      // passed straight through to the real implementation, same as
      // test/helpers/internal-routes.ts's identical carve-out — that suite
      // asserts on real git output, and a real temp repo is cheap here too.
      // No other describe block in this file spawns git.
      if (file === "git") {
        return actual.spawn(file, args, options as ChildProcess.SpawnOptions);
      }
      const ee = new EventEmitter() as EventEmitter & { stdout?: EventEmitter };
      if (file === "systemctl" && args[1] === "is-active") {
        ee.stdout = new EventEmitter();
        setImmediate(() => {
          ee.emit("exit", 0);
          setImmediate(() => {
            ee.stdout?.emit("data", Buffer.from("active\n"));
            ee.emit("close", 0);
          });
        });
        return ee;
      }
      if (file === "systemctl" && args[1] === "list-units") {
        ee.stdout = new EventEmitter();
        setImmediate(() => {
          ee.emit("exit", 0);
          setImmediate(() => {
            const lines = [...activeScopeUnits]
              .map((unit) => `${unit} loaded active running ${unit}`)
              .join("\n");
            ee.stdout?.emit("data", Buffer.from(lines ? `${lines}\n` : ""));
            ee.emit("close", 0);
          });
        });
        return ee;
      }
      if (file === "systemd-run") {
        // args: ["--user", "--scope", "--collect", "-u", unitName, "--", ...]
        const unitIndex = args.indexOf("-u");
        if (unitIndex !== -1 && args[unitIndex + 1]) {
          activeScopeUnits.add(`${args[unitIndex + 1]}.scope`);
        }
        setImmediate(() => ee.emit("exit", 0));
        return ee;
      }
      if (file === "systemctl" && args[1] === "stop") {
        const unit = args[2];
        if (unit) activeScopeUnits.delete(unit);
        setImmediate(() => ee.emit("exit", 0));
        return ee;
      }
      ee.stdout = new EventEmitter();
      setImmediate(() => ee.emit("close", 0));
      return ee;
    }),
  };
});

const { buildApp } = await import("../../src/app.js");

// The primary DB still records a per-host token for a seeded host row; the
// agent itself never reads it (issue #3618).
const AGENT_TOKEN = "integration-agent-token";
const primaryDb = path.join(
  os.tmpdir(),
  `multi-host-primary-${process.pid}-${crypto.randomBytes(4).toString("hex")}.db`,
);

// Issue #1634 — every describe below makes real loopback round trips through
// RemoteHostClient, whose 5s default budget a fully parallel local run's
// event-loop lag can blow through (transient 503s). Widen the default for this
// file only; the production constant is untouched.
let restoreRequestTimeout: (() => void) | undefined;
beforeAll(() => {
  restoreRequestTimeout = overrideDefaultRequestTimeoutForTests(15_000);
});
afterAll(() => {
  restoreRequestTimeout?.();
});

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition never became true");
}

async function buildAndListen(env: Record<string, string>, port = 0) {
  // Every call builds a genuinely separate, real buildApp() instance — two
  // (or more) of them would otherwise default to the SAME SESSIONS_DIR
  // (test/setup.ts sets it once per file), so their hooksPlugin listeners
  // (registered for both primary and agent roles) would collide on the same
  // hooks.sock path. A fresh scratch dir per call, ahead of the caller's own
  // env so an explicit override still wins, keeps every instance isolated
  // regardless of how many this file ends up building.
  const withSessionsDir: Record<string, string> = {
    // mkdtempSync (atomic, owner-only): an agent's seeded identity is
    // written here (CodeQL js/insecure-temporary-file).
    SESSIONS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), `multi-host-sessions-${process.pid}-`)),
    ...env,
  };
  // Issue #3618 — an agent boots only with a stored machine identity. One
  // that is not paired against a real primary here gets a seeded identity
  // and an unreachable primary URL (port 1 fails fast); the test reaches it
  // over connectTestChannel instead.
  if (withSessionsDir.MULLION_ROLE === "agent" && !withSessionsDir.MULLION_PRIMARY_URL) {
    fs.mkdirSync(withSessionsDir.SESSIONS_DIR, { recursive: true });
    fs.writeFileSync(
      identityStatePath(withSessionsDir.SESSIONS_DIR),
      JSON.stringify({ hostId: "seeded-agent-host", machineCredential: "a1".repeat(32) }),
      // Owner-only, like the real identity file (js/insecure-temporary-file).
      { mode: 0o600 },
    );
    withSessionsDir.MULLION_PRIMARY_URL = "http://127.0.0.1:1";
  }
  const prev: Record<string, string | undefined> = {};
  for (const key of Object.keys(withSessionsDir)) {
    prev[key] = process.env[key];
    process.env[key] = withSessionsDir[key];
  }
  const app = await buildApp();
  for (const key of Object.keys(withSessionsDir)) {
    if (prev[key] === undefined) delete process.env[key];
    else process.env[key] = prev[key];
  }
  await app.listen({ port, host: "127.0.0.1" });
  const address = app.server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected a real bound address");
  }
  return { app, port: address.port };
}

describe("multi-host proxy (issue #26)", () => {
  let agent: Awaited<ReturnType<typeof buildAndListen>>;
  let primary: Awaited<ReturnType<typeof buildAndListen>>;
  let hostId: string;
  let projectId: number;

  // #819/#822 SSH-agent follow-up (Hermes review, PR #828) — the
  // "sshAuthSock: null" assertions below assume MULLION_SSH_AUTH_SOCK is
  // unset in the ambient process env; buildAndListen() only snapshots/
  // restores the keys its own `env` argument sets, so this var (not passed
  // to either call) would otherwise leak in from whatever the actual
  // process env happens to be — save/restore explicitly instead.
  let prevSshAuthSock: string | undefined;
  // Issue #820 PR5d — resolveSshAuthSock's ambient tier reads this
  // process's own SSH_AUTH_SOCK too; same leak risk and same save/restore
  // treatment as MULLION_SSH_AUTH_SOCK above.
  let prevAmbientSshAuthSock: string | undefined;

  beforeAll(async () => {
    fs.rmSync(primaryDb, { force: true });
    prevSshAuthSock = process.env.MULLION_SSH_AUTH_SOCK;
    delete process.env.MULLION_SSH_AUTH_SOCK;
    prevAmbientSshAuthSock = process.env.SSH_AUTH_SOCK;
    delete process.env.SSH_AUTH_SOCK;

    agent = await buildAndListen({
      MULLION_ROLE: "agent",
      PROJECTS_ROOTS: os.tmpdir(),
    });
    primary = await buildAndListen({ DATABASE_URL: `file:${primaryDb}` });

    const hostRes = await seedHostResponse(primary.app, {
      name: "integration-agent",
      baseUrl: `http://127.0.0.1:${agent.port}`,
      token: AGENT_TOKEN,
    });
    hostId = hostRes.json().id;
    const { createAgentStreamHandlers } = await import("../../src/plugins/agent-channel-client.js");
    connectTestChannel(primary.app, agent.app, hostId, {
      streamHandlers: createAgentStreamHandlers(agent.app),
    });

    const projectRes = await primary.app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "remote", cwd: "/tmp/remote-project", hostId },
    });
    projectId = projectRes.json().id;

    // Hermes review, PR #922 — Fastify 5.12.1's listen() already awaits
    // ready() internally, so a post-listen app.ready() is a no-op. The real
    // cross-process readiness the test depends on is the primary's HTTP proxy
    // to the agent: app.inject into the primary's route handler still
    // triggers the real loopback fetch to the agent (which can lag behind
    // listen() under parallel test pressure), unlike a bare app.ready().
    // Probe via the non-rate-limited ping route (discover carries a
    // max:10/minute rate limit that waitUntil would exhaust).
    await waitUntil(async () => {
      const res = await primary.app.inject({
        method: "POST",
        url: `/api/hosts/${hostId}/ping`,
      });
      return res.statusCode === 200 && res.json().online === true;
    }, 5_000);
  });

  afterAll(async () => {
    await primary.app.close();
    await agent.app.close();
    fs.rmSync(primaryDb, { force: true });
    if (prevSshAuthSock === undefined) delete process.env.MULLION_SSH_AUTH_SOCK;
    else process.env.MULLION_SSH_AUTH_SOCK = prevSshAuthSock;
    if (prevAmbientSshAuthSock === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = prevAmbientSshAuthSock;
  });

  it("discovers, spawns, lists as alive, attaches, and streams bytes through the proxy", async () => {
    const before = fakePtyChildren.length;

    const created = await primary.app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "bash" },
    });
    expect(created.statusCode).toBe(201);
    const sessionId = created.json().id as number;
    await waitUntil(() => fakePtyChildren.length > before);

    await waitUntil(async () => {
      const list = await primary.app.inject({
        method: "GET",
        url: `/api/sessions?projectId=${projectId}`,
      });
      return list.json()[0]?.alive === true;
    });

    // Issue #1720 / roadmap 8.6 — the session is listed with the HOST it
    // actually lives on, not the primary's own. This is the cross-topology
    // claim a macOS primary depends on: the enrollment protocol is
    // agent-dials-primary and carries no OS assumption, so a session an
    // agent runs shows up in the primary's list under the AGENT's host id.
    {
      const list = await primary.app.inject({
        method: "GET",
        url: `/api/sessions?projectId=${projectId}`,
      });
      const item = list.json()[0];
      expect(item?.alive).toBe(true);
      expect(item?.hostId).toBe(hostId);
    }

    const ws = new WebSocket(`ws://127.0.0.1:${primary.port}/ws/terminal?sessionId=${sessionId}`);

    // attachSocketToSession forwards pty output as binary Buffer frames
    // (see terminal.ts), which Node's global WebSocket surfaces as a Blob
    // by default. Collected from before "open" rather than a single
    // once-listener set up later: getScrollback() now always sends a
    // backlog frame on attach (even content-less sessions get a screen-mode
    // preamble — see pty-manager.ts, issue #83), and relaying it through two
    // WS hops (agent -> primary -> browser) means it can land anywhere
    // relative to when a test sets up a listener. A once-listener attached
    // after the fact can race and capture that backlog frame instead of the
    // "hello through the proxy" data frame this test cares about.
    const messages: string[] = [];
    ws.addEventListener("message", (event) => {
      if (event.data instanceof Blob) {
        void event.data.text().then((text) => messages.push(text));
      } else {
        messages.push(String(event.data));
      }
    });

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("close", () => reject(new Error("closed instead of opening")), {
        once: true,
      });
      ws.addEventListener("error", () => reject(new Error("ws error")), { once: true });
    });

    const agentPty = fakePtyChildren[fakePtyChildren.length - 1];
    // The client's 'open' event only proves the browser<->primary leg
    // finished; proxyToRemoteAttach's primary<->agent leg (and so its
    // forwarding listeners) may still be mid-handshake. Wait for the
    // agent's own PtyManager to show a live subscriber on this session —
    // i.e. attachSocketToSession has actually run on the agent side —
    // before emitting, so this doesn't race and hang on an unattached
    // FakePty.
    await waitUntil(() => (agent.app.pty.get(String(sessionId))?.subscriberCount ?? 0) > 0);

    agentPty.emitData("hello through the proxy");
    await waitUntil(() => messages.includes("hello through the proxy"));
    expect(messages).toContain("hello through the proxy");

    ws.close();
  });

  it("prompts a remote session and reports its event head and in-flight turn back to the primary (#1962)", async () => {
    const before = fakePtyChildren.length;
    const created = await primary.app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "claude" },
    });
    expect(created.statusCode).toBe(201);
    const id = String(created.json().id);
    await waitUntil(() => fakePtyChildren.length > before);
    const { resolveBackend } = await import("../../src/services/session-backend.js");
    const backend = resolveBackend(primary.app, hostId);
    const liveOf = async () =>
      (await backend.liveStatus([id], 30_000, undefined, { fresh: true }))[id];

    // Quiet: the agent reports its own event counter, and no turn in flight.
    const quiet = await liveOf();
    expect(quiet).toMatchObject({
      alive: true,
      agentTurnInFlight: false,
      eventSeqHead: expect.any(Number),
    });

    // The prompt runs on the AGENT, and its reply carries the agent's event
    // head right after the turn began — the counter the primary's `wait`
    // guard has to compare against (the primary has no such session).
    const outcome = await backend.prompt(id, { text: "run the build", submit: true });
    expect(outcome).toMatchObject({
      ok: true,
      outputOffset: expect.any(Number),
      afterSeq: expect.any(Number),
    });
    if (!outcome.ok) throw new Error("expected the prompt to be delivered");
    expect(outcome.afterSeq).toBe(agent.app.pty.get(id)?.eventSeqHead);
    expect(primary.app.pty.get(id)).toBeUndefined();

    // A fresh read now sees the prompted turn in flight (the `agent_busy`
    // refusal reads this), with the head the prompt reply reported.
    const busy = await liveOf();
    expect(busy?.agentTurnInFlight).toBe(true);
    expect(busy?.eventSeqHead).toBe(outcome.afterSeq);
  });

  it("terminates a remote session through the proxy and marks it killed", async () => {
    const created = await primary.app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "bash" },
    });
    const sessionId = created.json().id as number;

    const deleted = await primary.app.inject({
      method: "DELETE",
      url: `/api/sessions/${sessionId}`,
    });
    expect(deleted.statusCode).toBe(204);

    const list = await primary.app.inject({
      method: "GET",
      url: `/api/sessions?projectId=${projectId}`,
    });
    expect(list.json()).toContainEqual(
      expect.objectContaining({ id: sessionId, status: "killed", alive: false }),
    );
  });

  it("discovers this agent's own PROJECTS_ROOTS through the primary's proxy", async () => {
    const res = await primary.app.inject({
      method: "GET",
      url: `/api/projects/discover?hostId=${hostId}`,
    });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.json())).toBe(true);
  });

  // Issue #247 / roadmap 7.4 — the whole point of this being pull-based is
  // that it works identically for this static-token host today and, once
  // #245 lands, a self-registered one; nothing here is registration-mode
  // specific.
  // Issue #820 PR5d — the agent fixture no longer reports null here: with
  // MULLION_SSH_AUTH_SOCK and ambient SSH_AUTH_SOCK both unset (this
  // describe block's own beforeAll), the agent role falls back to its
  // bridge-materialized socket (resolveSshAuthSock's tier 3), which
  // sshAgentPlugin has genuinely bound by the time this request runs.
  it("pulls this agent's own effective config through the primary's proxy", async () => {
    const res = await primary.app.inject({
      method: "GET",
      url: `/api/hosts/${hostId}/config`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      role: "agent",
      projectsRoots: [os.tmpdir()],
    });
    expect(body.sshAuthSock).toEqual({
      path: path.join(path.dirname(agent.app.pty.hookSocketPath), "ssh-agent.sock"),
      present: true,
      source: "bridge",
    });
    expect(typeof body.version).toBe("string");
  });

  // #873 PR-B — the primary no longer reports null here either: it now
  // materializes its own local bridge socket the same way the agent fixture
  // above does (sshAgentPlugin registers for both roles as of PR-B), so an
  // unconfigured, no-ambient primary falls back to that bridge tier too.
  it("resolves the local host's own config directly, with no proxying", async () => {
    const res = await primary.app.inject({
      method: "GET",
      url: "/api/hosts/local/config",
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ role: "primary" });
    expect(body.sshAuthSock).toEqual({
      path: path.join(path.dirname(primary.app.pty.hookSocketPath), "ssh-agent.sock"),
      present: true,
      source: "bridge",
    });
  });

  // Issue #522 — these five routes always 500'd on the agent (no app.db
  // there), so every assertion below (even the 404/400 ones) is real proof:
  // before the fix, every one of these calls never got past the crash.
  describe("browser-cookies and dev-server-status for a remote-hosted project (issue #522)", () => {
    it("list runs locally against the primary's own DB, not proxied to the (DB-less) agent", async () => {
      const res = await primary.app.inject({
        method: "GET",
        url: `/api/projects/${projectId}/browser-cookies`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([]);
    });

    it("delete runs locally — 404 for an unknown profile id, not a 500 from the dead agent route", async () => {
      const res = await primary.app.inject({
        method: "DELETE",
        url: `/api/projects/${projectId}/browser-cookies/999999`,
      });
      expect(res.statusCode).toBe(404);
    });

    it("import 400s for a remote-hosted project, pointing at Upload instead of proxying to the agent", async () => {
      const res = await primary.app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/browser-cookies/import`,
        payload: {
          browser: "chrome",
          profilePath: "/home/x/.config/google-chrome/Default",
          label: "l",
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(/use Upload instead/);
    });

    it("upload runs locally — a malformed cookie DB 400s from the local parse, not a 500 from the agent", async () => {
      const res = await primary.app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/browser-cookies/upload`,
        payload: {
          browser: "chrome",
          fileBase64: Buffer.from("not a sqlite database").toString("base64"),
          label: "l",
        },
      });
      // Proves the local readBrowserCookiesFromBuffer path actually ran
      // (it rejects anything without a SQLite header) rather than the old
      // RemoteHostClient proxy call landing on the agent's dead route.
      expect(res.statusCode).toBe(400);
    });

    it("dev-server-status resolves without a devServerUrl configured, without proxying to the agent", async () => {
      const res = await primary.app.inject({
        method: "GET",
        url: `/api/projects/${projectId}/dev-server-status`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ online: false });
    });

    it("agent's own /internal/dev-server-status probes its own loopback by port+scheme, with no project lookup", async () => {
      const net = await import("node:net");
      // pingDevServer (for http:) waits for a response starting "HTTP/"
      // before it resolves true — a bare TCP accept-and-close isn't enough.
      const server = net.createServer((socket) => {
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("expected a real bound address");
      }
      try {
        // Hits the agent directly (not through the primary) — primary and
        // agent share this test process, so a passing result seen only
        // through the primary wouldn't prove the agent did the probing.
        const res = await agent.app.inject({
          method: "GET",
          url: `/internal/dev-server-status?port=${address.port}&scheme=http`,
          headers: { [AGENT_CHANNEL_AUTH_HEADER]: agent.app.agentChannelRequestToken },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ online: true });
      } finally {
        server.close();
      }
    });

    // Hermes review, PR #533 — the tests above never actually drove the
    // primary -> agent dev-server-status wiring end to end (the no-
    // devServerUrl case short-circuits locally, and the direct-agent-hit
    // case bypasses the primary's own resolveDevServerTarget + dispatch
    // entirely). These three set a real devServerUrl on the remote project
    // and go through the primary's own route, proving the whole chain: the
    // primary resolves port(+scheme) from devServerUrl, dispatches to the
    // agent, and the agent's probe result comes back unchanged.
    describe("dev-server-status through the primary, with a real devServerUrl set on the remote project", () => {
      async function withScratchServer<T>(
        respond: (socket: Socket) => void,
        run: (port: number) => Promise<T>,
      ): Promise<T> {
        const net = await import("node:net");
        const server = net.createServer(respond);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (address === null || typeof address === "string") {
          throw new Error("expected a real bound address");
        }
        try {
          return await run(address.port);
        } finally {
          server.close();
        }
      }

      afterEach(async () => {
        // Leaves the shared `projectId` project's devServerUrl unset again,
        // so it doesn't bleed into later tests in the parent describe block
        // that assume no devServerUrl is configured.
        await primary.app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}`,
          payload: { devServerUrl: null },
        });
      });

      it("a full http:// devServerUrl resolves to port+scheme and dispatches to the agent's real loopback probe", async () => {
        await withScratchServer(
          (socket) => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"),
          async (port) => {
            await primary.app.inject({
              method: "PATCH",
              url: `/api/projects/${projectId}`,
              payload: { devServerUrl: `http://127.0.0.1:${port}` },
            });
            const res = await primary.app.inject({
              method: "GET",
              url: `/api/projects/${projectId}/dev-server-status`,
            });
            expect(res.statusCode).toBe(200);
            expect(res.json()).toEqual({ online: true });
          },
        );
      });

      it("a bare-port devServerUrl (the common case) resolves the same way as a full URL", async () => {
        await withScratchServer(
          (socket) => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"),
          async (port) => {
            await primary.app.inject({
              method: "PATCH",
              url: `/api/projects/${projectId}`,
              payload: { devServerUrl: String(port) },
            });
            const res = await primary.app.inject({
              method: "GET",
              url: `/api/projects/${projectId}/dev-server-status`,
            });
            expect(res.statusCode).toBe(200);
            expect(res.json()).toEqual({ online: true });
          },
        );
      });

      it("an https:// devServerUrl forwards the scheme, so the agent takes the TCP-only probe path", async () => {
        // pingDevServer's https: branch resolves true on a bare TCP accept
        // (no HTTP response needed — see pingDevServer's own comment on why
        // TLS makes an inline request unworkable). A server that never
        // responds with "HTTP/" would fail this test under the http: path,
        // which is exactly what proves the scheme was actually forwarded and
        // not silently dropped to http.
        await withScratchServer(
          () => {},
          async (port) => {
            await primary.app.inject({
              method: "PATCH",
              url: `/api/projects/${projectId}`,
              payload: { devServerUrl: `https://127.0.0.1:${port}` },
            });
            const res = await primary.app.inject({
              method: "GET",
              url: `/api/projects/${projectId}/dev-server-status`,
            });
            expect(res.statusCode).toBe(200);
            expect(res.json()).toEqual({ online: true });
          },
        );
      });

      it("an unreachable agent-side dev server port reports offline rather than 500ing the primary's route", async () => {
        await primary.app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}`,
          // Port 1 is privileged/unbound in this test environment — nothing
          // is listening, so the agent's own pingDevServer resolves false.
          payload: { devServerUrl: "http://127.0.0.1:1" },
        });
        const res = await primary.app.inject({
          method: "GET",
          url: `/api/projects/${projectId}/dev-server-status`,
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ online: false });
      });

      it("an unreachable AGENT (not just its dev server) reports offline, not a 500 — proves the new try/catch", async () => {
        // A dead-port host, same construction as this file's own "skips
        // reconciling a host once it's gone" test below — this is the one
        // case that actually exercises the try/catch added around the
        // remote dispatch (RemoteHostClient throws HostUnreachableError
        // before any HTTP response comes back at all, unlike the sibling
        // test above where the agent responds fine and its own probe just
        // resolves false).
        const deadPortHost = await seedHostResponse(primary.app, {
          name: "dev-server-status-dead-host",
          baseUrl: "http://127.0.0.1:1",
          token: "t",
        });
        const deadProject = await primary.app.inject({
          method: "POST",
          url: "/api/projects",
          payload: {
            allowDuplicate: true,
            name: "dev-server-status-dead-project",
            cwd: "/x",
            hostId: deadPortHost.json().id,
          },
        });
        const deadProjectId = deadProject.json().id as number;
        // POST /api/projects doesn't persist devServerUrl even though its
        // own schema accepts it (a create-time no-op — PATCH is the only
        // write path today) — set it the same way the earlier tests in this
        // describe block do.
        await primary.app.inject({
          method: "PATCH",
          url: `/api/projects/${deadProjectId}`,
          payload: { devServerUrl: "5173" },
        });
        const res = await primary.app.inject({
          method: "GET",
          url: `/api/projects/${deadProjectId}/dev-server-status`,
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ online: false });
      });
    });
  });

  it("skips reconciling a host once it's gone, instead of flipping its sessions to exited", async () => {
    const { reconcileExitedSessions } = await import("../../src/services/session-reconciler.js");

    const created = await primary.app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "bash" },
    });
    const sessionId = created.json().id as number;

    // Point at a now-dead port (the agent already stopped listening once
    // afterAll's app.close() below would run — simulate the same
    // "unreachable mid-lifetime" case here by hitting a closed local port
    // instead of tearing down the shared `agent` other tests still use).
    const deadPortHost = await seedHostResponse(primary.app, {
      name: "dead",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const deadProject = await primary.app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        name: "dead-project",
        cwd: "/x",
        hostId: deadPortHost.json().id,
      },
    });
    const { sessions } = await import("../../src/db/schema.js");
    const [orphan] = primary.app.db
      .insert(sessions)
      .values({ projectId: deadProject.json().id, command: "bash" })
      .returning()
      .all();

    await reconcileExitedSessions(primary.app);

    const list = await primary.app.inject({ method: "GET", url: "/api/sessions" });
    const rows = list.json() as Array<{ id: number; status: string }>;
    // The unreachable host's session is untouched (still active) ...
    expect(rows.find((s) => s.id === orphan.id)?.status).toBe("active");
    // ... while the reachable agent's session from this describe block's
    // earlier test still reconciles normally alongside it in the same
    // reconcileExitedSessions() call.
    expect(rows.find((s) => s.id === sessionId)?.status).toBe("active");
  });
});

// Issue #345 — dock-preview worktrees on a remote host, end-to-end against
// two real listening apps (same harness as the describe block above), with
// a real git repo under the agent's own PROJECTS_ROOTS.
//
// Filesystem assertions alone can't tell "the closure routed over HTTP to
// the agent" apart from "the local fallback ran git in-process" — both real
// buildApp() instances here share this process's git-worktree.ts module, so
// they share its module-level previewWorktrees/pathOps/removingPaths
// singletons AND the temp filesystem (see git-worktree.ts's own doc comment
// on why those are process-wide, not app-scoped). The directory would
// appear and disappear identically either way. So this test asserts the
// MECHANISM — spying on RemoteHostClient.prototype's resolve* methods —
// alongside the filesystem outcome, not the filesystem outcome alone.
describe("multi-host dock-preview worktrees (issue #345)", () => {
  let agent: Awaited<ReturnType<typeof buildAndListen>>;
  let primary: Awaited<ReturnType<typeof buildAndListen>>;
  let hostId: string;
  let projectId: number;
  let repoRoot: string;
  let cwd: string;

  beforeAll(async () => {
    const { execFileSync } = await import("node:child_process");
    const { gitEnv } = await import("../../src/services/git-env.js");
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "multi-host-dock-preview-"));
    cwd = path.join(repoRoot, "real-repo");
    fs.mkdirSync(cwd, { recursive: true });
    const run = (args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
    run(["init", "-b", "main"]);
    fs.writeFileSync(path.join(cwd, "a.txt"), "a\n");
    run(["add", "-A"]);
    run(["commit", "-m", "initial", "--no-verify"]);

    agent = await buildAndListen({
      MULLION_ROLE: "agent",
      PROJECTS_ROOTS: repoRoot,
    });
    primary = await buildAndListen({
      DATABASE_URL: `file:${path.join(os.tmpdir(), `multi-host-dock-preview-primary-${process.pid}-${crypto.randomBytes(4).toString("hex")}.db`)}`,
    });

    const hostRes = await seedHostResponse(primary.app, {
      name: "integration-dock-preview-agent",
      baseUrl: `http://127.0.0.1:${agent.port}`,
      token: AGENT_TOKEN,
    });
    hostId = hostRes.json().id;
    const { createAgentStreamHandlers } = await import("../../src/plugins/agent-channel-client.js");
    connectTestChannel(primary.app, agent.app, hostId, {
      streamHandlers: createAgentStreamHandlers(agent.app),
    });

    const projectRes = await primary.app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "dock-preview-remote", cwd, hostId },
    });
    projectId = projectRes.json().id;
  });

  afterAll(async () => {
    await primary.app.close();
    await agent.app.close();
    fs.rmSync(repoRoot, { recursive: true, force: true });
  });

  it("creates the preview worktree on the AGENT (via RemoteHostClient, not local git), and cleans it up on DELETE", async () => {
    const remoteHostClientModule = await import("../../src/services/remote-host-client.js");
    const checkoutSpy = vi.spyOn(
      remoteHostClientModule.RemoteHostClient.prototype,
      "resolveCheckoutBranchWorktree",
    );
    const removeSpy = vi.spyOn(
      remoteHostClientModule.RemoteHostClient.prototype,
      "resolveRemoveWorktree",
    );

    const created = await primary.app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "bash", worktree: { branch: "main" } },
    });
    expect(created.statusCode).toBe(201);
    const session = created.json();
    const sessionId = session.id as number;
    const worktreePath = session.cwd as string;

    expect(checkoutSpy).toHaveBeenCalledWith(cwd, "main", { copyWorktreeInclude: true });
    expect(worktreePath).toMatch(/\.mullion-worktrees\/dock-preview-main-/);
    expect(session.previewBranch).toBe("main");
    // The worktree exists on disk under the agent's own PROJECTS_ROOTS
    // (repoRoot) — created there because /internal/git-worktree/checkout
    // ran on the agent, not because a local fallback happened to write to
    // the same shared temp filesystem.
    expect(worktreePath.startsWith(repoRoot)).toBe(true);
    expect(fs.existsSync(worktreePath)).toBe(true);

    const deleted = await primary.app.inject({
      method: "DELETE",
      url: `/api/sessions/${sessionId}`,
    });
    expect(deleted.statusCode).toBe(204);

    expect(removeSpy).toHaveBeenCalledWith(worktreePath, cwd);
    expect(fs.existsSync(worktreePath)).toBe(false);
    // The primary checkout — which shares "main" with the (now-removed)
    // detached preview — is untouched.
    const { execFileSync } = await import("node:child_process");
    const { gitEnv } = await import("../../src/services/git-env.js");
    expect(
      execFileSync("git", ["status", "--porcelain"], {
        cwd,
        stdio: "pipe",
        env: gitEnv(),
      }).toString(),
    ).toBe("");

    checkoutSpy.mockRestore();
    removeSpy.mockRestore();
  });
});

// Issue #245 / roadmap 7.1 — agent-initiated registration, end-to-end
// against two real listening apps (same harness as the describe block
// above). A separate describe block since these builds need a paired
// identity plus MULLION_PRIMARY_URL, which the static-token describe block
// above deliberately never sets (proving, just by not crashing/behaving any
// differently there, that agentEnrollmentPlugin is a true no-op for a
// manual-token-only agent). Issue #3577: the identity comes from a pairing
// code, not from an enrollment token in the environment.
describe("agent-initiated registration (issue #245 / roadmap 7.1)", () => {
  const enrollmentPrimaryDb = path.join(
    os.tmpdir(),
    `multi-host-enrollment-primary-${process.pid}-${crypto.randomBytes(4).toString("hex")}.db`,
  );

  // Reserves a real, currently-free port and immediately releases it, so
  // the caller can pass the SAME number as both this agent's actual listen
  // port and its MULLION_AGENT_ADVERTISE_URL — buildAndListen always binds
  // to an OS-assigned port (0), which isn't known until *after* buildApp()
  // has already read env into app.config, so the two can't otherwise be
  // made to agree. Same small unavoidable reserve-then-rebind race any test
  // needing a *known* port ahead of time accepts.
  async function reserveFreePort(): Promise<number> {
    const net = await import("node:net");
    return new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const address = srv.address();
        srv.close(() => {
          if (address === null || typeof address === "string") {
            reject(new Error("expected a real bound address"));
          } else {
            resolve(address.port);
          }
        });
      });
    });
  }

  let primary: Awaited<ReturnType<typeof buildAndListen>>;
  const agentSessionsDirs: string[] = [];

  beforeAll(async () => {
    fs.rmSync(enrollmentPrimaryDb, { force: true });
    primary = await buildAndListen({
      DATABASE_URL: `file:${enrollmentPrimaryDb}`,
    });
  });

  afterAll(async () => {
    await primary.app.close();
    fs.rmSync(enrollmentPrimaryDb, { force: true });
    for (const dir of agentSessionsDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Issue #3577 — the only enrollment path: pair the agent first. */
  async function pairAgent(opts: { label: string; advertiseUrl?: string }): Promise<string> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "multi-host-agent-sessions-"));
    agentSessionsDirs.push(dir);
    const res = await primary.app.inject({
      method: "POST",
      url: "/api/host-pairings",
      payload: { label: opts.label },
    });
    expect(res.statusCode).toBe(200);
    await redeemPairingCode({
      primaryUrl: `http://127.0.0.1:${primary.port}`,
      code: (res.json() as { code: string }).code,
      sessionsDir: dir,
      name: opts.label,
      advertiseUrl: opts.advertiseUrl,
    });
    return dir;
  }

  it(
    "a paired agent self-registers on boot, with zero manual steps",
    { timeout: 30_000 },
    async () => {
      const agentPort = await reserveFreePort();
      const sessionsDir = await pairAgent({
        label: "self-reg-1",
        advertiseUrl: `http://127.0.0.1:${agentPort}`,
      });
      const agent = await buildAndListen(
        {
          MULLION_ROLE: "agent",
          MULLION_PRIMARY_URL: `http://127.0.0.1:${primary.port}`,
          SESSIONS_DIR: sessionsDir,
          MULLION_AGENT_ADVERTISE_URL: `http://127.0.0.1:${agentPort}`,
          PROJECTS_ROOTS: os.tmpdir(),
        },
        agentPort,
      );
      try {
        // waitUntil's file-local default is 1s — fast on a warm dev laptop,
        // but the agent's full boot + enrollment handshake can blow past that
        // on a cold CI runner (vitest's own 20s default then trips before
        // waitUntil's "condition never became true" error ever surfaces,
        // making the failure look like a vitest timeout rather than the
        // real "registration took too long" signal). 10s here is a
        // deliberate trade-off: registerWithRetry is unbounded (loops until
        // the `stopped` flag fires, see src/plugins/agent-enrollment.ts),
        // so this is just "long enough for the happy path on a slow CI
        // runner" — anything beyond 10s is a real bug, not a flake. Stays
        // well under the 30s per-test timeout above.
        await waitUntil(async () => {
          const res = await primary.app.inject({ method: "GET", url: "/api/hosts" });
          const hosts = res.json() as Array<{ id: string; baseUrl: string | null }>;
          const match = Array.isArray(hosts)
            ? hosts.find((h) => h.id !== "local" && h.baseUrl === `http://127.0.0.1:${agentPort}`)
            : undefined;
          return match !== undefined && primary.app.agentChannels.has(match.id);
        }, 10_000);

        const hostsRes = await primary.app.inject({ method: "GET", url: "/api/hosts" });
        const enrolled = (hostsRes.json() as Array<{ id: string; baseUrl: string | null }>).find(
          (h) => h.id !== "local" && h.baseUrl === `http://127.0.0.1:${agentPort}`,
        )!;
        const discoverRes = await primary.app.inject({
          method: "GET",
          url: `/api/projects/discover?hostId=${enrolled.id}`,
        });
        expect(discoverRes.statusCode).toBe(200);
      } finally {
        await agent.app.close();
      }
    },
  );

  // The credential-separation invariant (D1 in the plan): the machine
  // credential is an OUTBOUND enrollment credential, never a skeleton key for
  // the fleet's /internal/* APIs. Must be a test, not a convention.
  it("rejects the stored machine credential as an inbound /internal/* bearer token", async () => {
    const agentPort = await reserveFreePort();
    const sessionsDir = await pairAgent({
      label: "ws-reg-1",
      advertiseUrl: `http://127.0.0.1:${agentPort}`,
    });
    const agent = await buildAndListen(
      {
        MULLION_ROLE: "agent",
        MULLION_PRIMARY_URL: `http://127.0.0.1:${primary.port}`,
        SESSIONS_DIR: sessionsDir,
        MULLION_AGENT_ADVERTISE_URL: `http://127.0.0.1:${agentPort}`,
        PROJECTS_ROOTS: os.tmpdir(),
      },
      agentPort,
    );
    try {
      await waitUntil(() => agent.app.agentSession !== undefined);
      const stored = loadAgentIdentity(identityStatePath(sessionsDir))!;
      // Race-free regardless of whether this agent has already completed its
      // own registration in the background: the machine credential is never a
      // valid inbound credential, only an outbound enrollment one.
      const res = await agent.app.inject({
        method: "GET",
        url: "/internal/discover",
        headers: { authorization: `Bearer ${stored.machineCredential}` },
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await agent.app.close();
    }
  });

  // Issue #3618 — the registered session no longer authenticates anything
  // inbound: the agent accepts /internal/* only from its outbound channel.
  it("rejects the agent's own current session id as an inbound /internal/* bearer token", async () => {
    const agentPort = await reserveFreePort();
    const sessionsDir = await pairAgent({
      label: "ws-reg-1",
      advertiseUrl: `http://127.0.0.1:${agentPort}`,
    });
    const agent = await buildAndListen(
      {
        MULLION_ROLE: "agent",
        MULLION_PRIMARY_URL: `http://127.0.0.1:${primary.port}`,
        SESSIONS_DIR: sessionsDir,
        MULLION_AGENT_ADVERTISE_URL: `http://127.0.0.1:${agentPort}`,
        PROJECTS_ROOTS: os.tmpdir(),
      },
      agentPort,
    );
    try {
      await waitUntil(() => agent.app.agentSession !== undefined);
      const { sessionId } = agent.app.agentSession!;
      const res = await agent.app.inject({
        method: "GET",
        url: "/internal/discover",
        headers: { authorization: `Bearer ${sessionId}` },
      });
      expect(res.statusCode).toBe(401);
      // The channel replay token is what does work.
      const ok = await agent.app.inject({
        method: "GET",
        url: "/internal/discover",
        headers: { [AGENT_CHANNEL_AUTH_HEADER]: agent.app.agentChannelRequestToken },
      });
      expect(ok.statusCode).toBe(200);
    } finally {
      await agent.app.close();
    }
  });

  it("a host row seeded with a per-host token is still reached over its channel (regression)", async () => {
    // An agent never paired against this primary (buildAndListen seeds an
    // identity for an unreachable one): the primary reaches it only over the
    // channel.
    const agent = await buildAndListen({
      MULLION_ROLE: "agent",
      PROJECTS_ROOTS: os.tmpdir(),
    });
    let disconnect: (() => void) | undefined;
    try {
      const created = await seedHostResponse(primary.app, {
        name: "manual-regression",
        baseUrl: `http://127.0.0.1:${agent.port}`,
        token: "manual-static-token",
      });
      expect(created.statusCode).toBe(201);
      const hostId = created.json().id as string;
      disconnect = connectTestChannel(primary.app, agent.app, hostId);

      const res = await primary.app.inject({
        method: "GET",
        url: `/api/projects/discover?hostId=${hostId}`,
      });
      expect(res.statusCode).toBe(200);

      // No session was ever established for this one.
      const rejectedRes = await agent.app.inject({
        method: "GET",
        url: "/internal/discover",
        headers: { authorization: "Bearer wrong-token" },
      });
      expect(rejectedRes.statusCode).toBe(401);
    } finally {
      disconnect?.();
      await agent.app.close();
    }
  });

  // The real WS terminal attach, end to end through the primary's own
  // /ws/terminal proxy and the agent's outbound channel.
  it("a paired host's WS terminal attach succeeds through the primary's own /ws/terminal proxy (end to end)", async () => {
    const agentPort = await reserveFreePort();
    const sessionsDir = await pairAgent({
      label: "ws-reg-1",
      advertiseUrl: `http://127.0.0.1:${agentPort}`,
    });
    const agent = await buildAndListen(
      {
        MULLION_ROLE: "agent",
        MULLION_PRIMARY_URL: `http://127.0.0.1:${primary.port}`,
        SESSIONS_DIR: sessionsDir,
        MULLION_AGENT_ADVERTISE_URL: `http://127.0.0.1:${agentPort}`,
        PROJECTS_ROOTS: os.tmpdir(),
      },
      agentPort,
    );
    try {
      await waitUntil(() => agent.app.agentSession !== undefined);
      const hostsRes = await primary.app.inject({ method: "GET", url: "/api/hosts" });
      const hostId = (hostsRes.json() as Array<{ id: string; baseUrl: string | null }>).find(
        (h) => h.baseUrl === `http://127.0.0.1:${agentPort}`,
      )!.id;
      // agentSession is set when registration returns, but the primary
      // reaches the agent only over its outbound channel, which connects a
      // moment later — under CI load the session create below raced it and
      // got a 502. Wait for the host to answer a ping first, the same
      // readiness probe the "end-to-end" suite's beforeAll uses.
      await waitUntil(async () => {
        const res = await primary.app.inject({
          method: "POST",
          url: `/api/hosts/${hostId}/ping`,
        });
        return res.statusCode === 200 && res.json().online === true;
      }, 5_000);

      const projectRes = await primary.app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          allowDuplicate: true,
          name: "ws-attach-session-host",
          cwd: "/tmp/remote-ws-project",
          hostId,
        },
      });
      expect(projectRes.statusCode).toBe(201);
      const projectId = projectRes.json().id as number;

      const before = fakePtyChildren.length;
      const created = await primary.app.inject({
        method: "POST",
        url: "/api/sessions",
        payload: { projectId, command: "bash" },
      });
      expect(created.statusCode).toBe(201);
      const sessionId = created.json().id as number;
      await waitUntil(() => fakePtyChildren.length > before);

      const ws = new WebSocket(`ws://127.0.0.1:${primary.port}/ws/terminal?sessionId=${sessionId}`);
      const outcome = await new Promise<"open" | "close">((resolve) => {
        ws.addEventListener("open", () => resolve("open"), { once: true });
        ws.addEventListener("close", () => resolve("close"), { once: true });
        ws.addEventListener("error", () => resolve("close"), { once: true });
      });
      // internal.ts's onRequest fires before the upgrade completes, so
      // "open" proves the replayed upgrade carried the channel token.
      expect(outcome).toBe("open");
      ws.close();
    } finally {
      await agent.app.close();
    }
  });

  // /internal/ws/attach runs `${SHELL} -lc "<command>"` for any request
  // bearing a valid credential (docs/multi-host.md), so this connects
  // directly to the agent's own WS endpoint to prove a session-id bearer —
  // bare or with signature headers — closes the connection before any PTY is
  // spawned (issue #3618).
  it("a paired agent rejects /internal/ws/attach presenting its session id, without spawning a session", async () => {
    const agentPort = await reserveFreePort();
    const sessionsDir = await pairAgent({
      label: "ws-reg-1",
      advertiseUrl: `http://127.0.0.1:${agentPort}`,
    });
    const agent = await buildAndListen(
      {
        MULLION_ROLE: "agent",
        MULLION_PRIMARY_URL: `http://127.0.0.1:${primary.port}`,
        SESSIONS_DIR: sessionsDir,
        MULLION_AGENT_ADVERTISE_URL: `http://127.0.0.1:${agentPort}`,
        PROJECTS_ROOTS: os.tmpdir(),
      },
      agentPort,
    );
    try {
      await waitUntil(() => agent.app.agentSession !== undefined);
      const { sessionId } = agent.app.agentSession!;
      const before = fakePtyChildren.length;

      const query = "id=s-forged&cwd=%2Ftmp&command=bash&cols=80&rows=24";
      const requestTarget = `/internal/ws/attach?${query}`;

      const attempt = async (headers: Record<string, string>) => {
        const ws = new NodeWebSocket(`ws://127.0.0.1:${agentPort}${requestTarget}`, { headers });
        return new Promise<"open" | "close">((resolve) => {
          ws.once("open", () => resolve("open"));
          ws.once("close", () => resolve("close"));
          ws.once("unexpected-response", () => resolve("close"));
          ws.once("error", () => resolve("close"));
        });
      };
      expect(await attempt({ authorization: `Bearer ${sessionId}` })).toBe("close");
      expect(
        await attempt({
          authorization: `Bearer ${sessionId}`,
          "x-request-signature": "0".repeat(64),
          "x-request-timestamp": String(Date.now()),
          "x-request-nonce": "ws-nonce-3618",
        }),
      ).toBe("close");

      // Neither attempt reached attachSocketToSession's getOrCreate — no
      // new PTY was ever spawned.
      expect(fakePtyChildren.length).toBe(before);
    } finally {
      await agent.app.close();
    }
  });
});

describe("graceful agent deregistration (issue #248 / roadmap 7.3)", () => {
  const deregisterPrimaryDb = path.join(
    os.tmpdir(),
    `multi-host-deregister-primary-${process.pid}-${crypto.randomBytes(4).toString("hex")}.db`,
  );

  async function reserveFreePort(): Promise<number> {
    const net = await import("node:net");
    return new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const address = srv.address();
        srv.close(() => {
          if (address === null || typeof address === "string") {
            reject(new Error("expected a real bound address"));
          } else {
            resolve(address.port);
          }
        });
      });
    });
  }

  let primary: Awaited<ReturnType<typeof buildAndListen>>;
  const agentSessionsDirs: string[] = [];

  /** Issue #3577 — the only enrollment path: pair the agent first. */
  async function pairAgent(opts: { label: string; advertiseUrl?: string }): Promise<string> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "multi-host-agent-sessions-"));
    agentSessionsDirs.push(dir);
    const res = await primary.app.inject({
      method: "POST",
      url: "/api/host-pairings",
      payload: { label: opts.label },
    });
    expect(res.statusCode).toBe(200);
    await redeemPairingCode({
      primaryUrl: `http://127.0.0.1:${primary.port}`,
      code: (res.json() as { code: string }).code,
      sessionsDir: dir,
      name: opts.label,
      advertiseUrl: opts.advertiseUrl,
    });
    return dir;
  }

  beforeAll(async () => {
    fs.rmSync(deregisterPrimaryDb, { force: true });
    primary = await buildAndListen({
      DATABASE_URL: `file:${deregisterPrimaryDb}`,
    });
  });

  afterAll(async () => {
    await primary.app.close();
    fs.rmSync(deregisterPrimaryDb, { force: true });
    for (const dir of agentSessionsDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a self-registered agent's SIGTERM-equivalent shutdown (app.close()) reflects as offline without waiting on the heartbeat sweep", async () => {
    const agentPort = await reserveFreePort();
    const sessionsDir = await pairAgent({
      label: "deregister-1",
      advertiseUrl: `http://127.0.0.1:${agentPort}`,
    });
    const agent = await buildAndListen(
      {
        MULLION_ROLE: "agent",
        MULLION_PRIMARY_URL: `http://127.0.0.1:${primary.port}`,
        SESSIONS_DIR: sessionsDir,
        MULLION_AGENT_ADVERTISE_URL: `http://127.0.0.1:${agentPort}`,
        PROJECTS_ROOTS: os.tmpdir(),
      },
      agentPort,
    );
    await waitUntil(() => agent.app.agentSession !== undefined);
    const hostId = agent.app.agentSession!.hostId;

    // server.ts's real shutdown path is `await app.close()` — this
    // exercises the exact same onClose hook chain, including the awaitable
    // deregister call.
    await agent.app.close();

    await waitUntil(async () => {
      const res = await primary.app.inject({ method: "GET", url: "/api/hosts" });
      const host = (res.json() as Array<{ id: string; health: string }>).find(
        (h) => h.id === hostId,
      );
      return host?.health === "offline";
    });
  });

  it("does not delete the host row or terminate its projects — status-only, sessions survive the restart", async () => {
    const agentPort = await reserveFreePort();
    const sessionsDir = await pairAgent({
      label: "ws-reg-1",
      advertiseUrl: `http://127.0.0.1:${agentPort}`,
    });
    const agent = await buildAndListen(
      {
        MULLION_ROLE: "agent",
        MULLION_PRIMARY_URL: `http://127.0.0.1:${primary.port}`,
        SESSIONS_DIR: sessionsDir,
        MULLION_AGENT_ADVERTISE_URL: `http://127.0.0.1:${agentPort}`,
        PROJECTS_ROOTS: os.tmpdir(),
      },
      agentPort,
    );
    await waitUntil(() => agent.app.agentSession !== undefined);
    const hostId = agent.app.agentSession!.hostId;

    const created = await primary.app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "survives-deregister", cwd: os.tmpdir(), hostId },
    });
    expect(created.statusCode).toBe(201);

    await agent.app.close();

    const hostsRes = await primary.app.inject({ method: "GET", url: "/api/hosts" });
    expect((hostsRes.json() as Array<{ id: string }>).some((h) => h.id === hostId)).toBe(true);

    const projectsRes = await primary.app.inject({ method: "GET", url: "/api/projects" });
    expect(
      (projectsRes.json() as Array<{ name: string }>).some((p) => p.name === "survives-deregister"),
    ).toBe(true);
  });

  it("an agent that never registered has no deregistration path and degrades to heartbeat-only detection with no error", async () => {
    const agent = await buildAndListen({
      MULLION_ROLE: "agent",
      PROJECTS_ROOTS: os.tmpdir(),
    });
    const created = await seedHostResponse(primary.app, {
      name: "manual-deregister-regression",
      baseUrl: `http://127.0.0.1:${agent.port}`,
      token: "manual-static-token-deregister",
    });
    const hostId = created.json().id as string;

    // No agentSession was ever established — nothing to deregister with.
    expect(agent.app.agentSession).toBeUndefined();

    // Must resolve cleanly (no hang, no throw) even though there's no
    // session credential to present.
    await expect(agent.app.close()).resolves.toBeUndefined();

    // No status jump — the row is untouched, still whatever the heartbeat
    // tracker last said (pending, since no sweep has targeted it yet in
    // this test).
    const hostsRes = await primary.app.inject({ method: "GET", url: "/api/hosts" });
    const host = (hostsRes.json() as Array<{ id: string; health: string }>).find(
      (h) => h.id === hostId,
    );
    expect(host?.health).toBe("pending");
  });
});
