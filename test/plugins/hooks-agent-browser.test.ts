import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import type * as ChildProcess from "node:child_process";
import { seedAgentIdentity } from "../helpers/internal-routes.js";
import {
  ask,
  fakeChildProcess,
  fakeNodePty,
  handshake,
  openSession,
} from "../helpers/hooks-socket.js";

// Issue #2639 — an agent host has no database; its hook-socket browser serves
// exactly the target the primary sent at spawn, never one derived from the
// session's cwd. Same real-socket + faked node-pty/child_process setup as
// hooks.test.ts (test/helpers/hooks-socket.ts).
vi.mock("node-pty", () => fakeNodePty());
vi.mock("node:child_process", async (actual) =>
  fakeChildProcess(await actual<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");
const { rememberSessionBrowserTarget } =
  await import("../../src/services/session-browser-targets.js");
const { identityStatePath } = await import("../../src/services/agent-identity.js");

describe("hook-socket browser on an agent host (issue #2639)", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  const savedEnv = {
    MULLION_ROLE: process.env.MULLION_ROLE,
    MULLION_PRIMARY_URL: process.env.MULLION_PRIMARY_URL,
  };

  afterEach(async () => {
    if (app) await app.close();
    app = null;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    delete process.env.BROWSER_ENABLED;
  });

  async function agentSession(
    browserTarget?: { projectId: number; hostId: string; checkoutRoot: string; legacy: boolean },
    prepare?: (a: NonNullable<typeof app>) => void,
    opts: { remember?: boolean } = {},
  ) {
    process.env.MULLION_ROLE = "agent";
    // Issue #3618 — an agent boots only with a stored identity. Its own host
    // id matches the targets below unless a test wrote a different one.
    if (!fs.existsSync(identityStatePath(process.env.SESSIONS_DIR!))) seedAgentIdentity("agent-1");
    else process.env.MULLION_PRIMARY_URL = "http://127.0.0.1:1";
    process.env.BROWSER_ENABLED = "true";
    app = await buildApp();
    await app.ready();
    prepare?.(app);
    const session = openSession(app, { id: "321", cwd: "/work/p/sub", projectId: 7 });
    if (opts.remember !== false) rememberSessionBrowserTarget(app.pty, "321", browserTarget);
    const socket = await handshake(app, session.hookToken);
    const reply = await ask(socket, { kind: "browser_action", action: "get" });
    socket.destroy();
    return reply;
  }

  /** A `prepare` that serves every browser launch from `launch`, resolving
   * to a blank page. */
  function stubLaunch(launch: ReturnType<typeof vi.fn>) {
    return (a: NonNullable<typeof app>) => {
      launch.mockResolvedValue({
        page: {
          url: () => "about:blank",
          title: async () => "t",
          content: async () => "<html></html>",
          evaluate: async () => null,
          locator: () => ({ ariaSnapshot: async () => "- body", all: async () => [] }),
        },
        consoleLogs: [],
        pageErrors: [],
      });
      vi.spyOn(a.browser, "getOrLaunch").mockImplementation(
        launch as unknown as typeof a.browser.getOrLaunch,
      );
    };
  }

  it("drives the primary's target, not one derived from the session's cwd", async () => {
    const target = { projectId: 7, hostId: "agent-1", checkoutRoot: "/work/p", legacy: true };
    const launch = vi.fn();
    const reply = await agentSession(target, stubLaunch(launch));
    expect(reply.error).toBeUndefined();
    // The exact object the primary sent: the project root with the legacy
    // flag, not `{ checkoutRoot: "/work/p/sub", legacy: false }`.
    expect(launch).toHaveBeenCalledWith(target);
  });

  it("refuses a target that names another host once the agent knows its own id", async () => {
    const statePath = identityStatePath(process.env.SESSIONS_DIR!);
    fs.writeFileSync(
      statePath,
      JSON.stringify({ hostId: "agent-own", machineCredential: "c".repeat(32) }),
    );
    try {
      const reply = await agentSession({
        projectId: 7,
        hostId: "agent-1",
        checkoutRoot: "/work/p",
        legacy: true,
      });
      expect(reply.error).toMatch(/another host/);
    } finally {
      fs.rmSync(statePath, { force: true });
    }
  });

  it("keeps use_browser for a session whose agent restarted (#2672)", async () => {
    // The target was written by the previous agent process; this one never
    // saw the spawn (the session survived in dtach) and loads it from disk.
    const file = path.join(process.env.SESSIONS_DIR!, "browser-targets.json");
    const target = { projectId: 7, hostId: "agent-1", checkoutRoot: "/work/p", legacy: true };
    fs.writeFileSync(file, JSON.stringify({ "321": { target, savedAt: Date.now() } }));
    const launch = vi.fn();
    try {
      const reply = await agentSession(undefined, stubLaunch(launch), { remember: false });
      expect(reply.error).toBeUndefined();
      expect(launch).toHaveBeenCalledWith(target);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it("refuses a session whose primary sent no browser target", async () => {
    const reply = await agentSession(undefined);
    expect(reply.error).toMatch(/no browser target/);
  });
});
