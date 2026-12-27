import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import type * as ChildProcess from "node:child_process";
import { WebSocket as NodeWebSocket } from "ws";
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import { warmSqliteBinding } from "../helpers/app.js";
import { overrideDefaultRequestTimeoutForTests } from "../../src/services/remote-host-client.js";
import { connectTestChannel, seedHostResponse } from "../helpers/hosts.js";
import { projects, sessions } from "../../src/db/schema.js";
import type { ManagedBrowser } from "../../src/services/browser-manager.js";
import { pairedAgentEnv } from "../helpers/agent-identity.js";
import { uniqueSessionsDir } from "../helpers/sessions-dir.js";

const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual, { passthrough: ["git"] });
});

const { buildApp } = await import("../../src/app.js");

const primaryDb = path.join(
  os.tmpdir(),
  `multi-host-browser-${process.pid}-${crypto.randomBytes(4).toString("hex")}.db`,
);

type Built = Awaited<ReturnType<typeof buildAndListen>>;

async function buildAndListen(env: Record<string, string>) {
  const full: Record<string, string> = {
    SESSIONS_DIR: path.join(
      os.tmpdir(),
      `multi-host-browser-sessions-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
    ),
    ...env,
  };
  const prev: Record<string, string | undefined> = {};
  for (const key of Object.keys(full)) {
    prev[key] = process.env[key];
    process.env[key] = full[key];
  }
  try {
    const app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("no bound address");
    return { app, port: address.port };
  } finally {
    for (const key of Object.keys(full)) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  }
}

function fakeManagedBrowser(url: string): ManagedBrowser {
  const fakePage = {
    url: () => url,
    mainFrame: () => ({}),
    screenshot: vi.fn().mockResolvedValue(Buffer.from([0xff, 0xd8, 0xff])),
    title: vi.fn().mockResolvedValue("Test Page"),
    on: vi.fn(),
    off: vi.fn(),
  };
  const fakeBrowser = {
    once: vi.fn(),
    off: vi.fn(),
  };
  return {
    page: fakePage as unknown as ManagedBrowser["page"],
    browser: fakeBrowser as unknown as ManagedBrowser["browser"],
    onClosed: () => () => undefined,
  } as unknown as ManagedBrowser;
}

describe("Browser pane socket over the outbound channel (issue #3616)", () => {
  let agent: Built;
  let primary: Built;
  let hostId: string;
  let deadHostId: string;
  let sessionId: number;
  let deadSessionId: number;
  let restoreTimeout: (() => void) | undefined;

  function openPrimaryWs(urlPath: string): Promise<{
    ws: NodeWebSocket;
    messages: Array<Record<string, unknown>>;
    waitForMessage: (
      predicate: (m: Record<string, unknown>) => boolean,
    ) => Promise<Record<string, unknown>>;
    waitForClose: () => Promise<void>;
  }> {
    return new Promise((resolve, reject) => {
      const ws = new NodeWebSocket(`ws://127.0.0.1:${primary.port}${urlPath}`);
      const messages: Array<Record<string, unknown>> = [];
      const waiters: Array<{
        predicate: (m: Record<string, unknown>) => boolean;
        resolve: (m: Record<string, unknown>) => void;
      }> = [];
      const closeWaiters: Array<() => void> = [];
      let closed = false;

      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        const parsed = JSON.parse(String(data)) as Record<string, unknown>;
        messages.push(parsed);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].predicate(parsed)) {
            const w = waiters[i];
            waiters.splice(i, 1);
            w.resolve(parsed);
          }
        }
      });
      ws.on("close", () => {
        closed = true;
        for (const cb of closeWaiters.splice(0)) cb();
      });
      ws.on("error", reject);
      ws.on("open", () => {
        resolve({
          ws,
          messages,
          waitForMessage(predicate) {
            const existing = messages.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise((res) => waiters.push({ predicate, resolve: res }));
          },
          waitForClose() {
            if (closed) return Promise.resolve();
            return new Promise((res) => closeWaiters.push(res));
          },
        });
      });
    });
  }

  beforeAll(async () => {
    restoreTimeout = overrideDefaultRequestTimeoutForTests(15_000);
    fs.rmSync(primaryDb, { force: true });
    await warmSqliteBinding();
    agent = await buildAndListen({
      MULLION_ROLE: "agent",
      ...pairedAgentEnv(uniqueSessionsDir("multi-host-browser-agent")),
      BROWSER_ENABLED: "true",
    });
    primary = await buildAndListen({
      DATABASE_URL: `file:${primaryDb}`,
      BROWSER_ENABLED: "true",
    });

    const register = async (name: string) =>
      (
        await seedHostResponse(primary.app, {
          name,
          baseUrl: "http://127.0.0.1:1",
          token: "unused-token-1234567890",
        })
      ).json().id as string;

    hostId = await register("browser-agent");
    const { createAgentStreamHandlers } = await import("../../src/plugins/agent-channel-client.js");
    connectTestChannel(primary.app, agent.app, hostId, {
      streamHandlers: createAgentStreamHandlers(agent.app),
    });
    deadHostId = await register("dead-browser-agent");

    const project = primary.app.db
      .insert(projects)
      .values({ name: "browser-proj", cwd: "/work/p", hostId })
      .returning()
      .get();
    sessionId = primary.app.db
      .insert(sessions)
      .values({
        projectId: project.id,
        command: "bash",
        hostId,
        cwd: "/work/p",
      })
      .returning()
      .get().id;

    const deadProject = primary.app.db
      .insert(projects)
      .values({ name: "dead-browser-proj", cwd: "/work/dead", hostId: deadHostId })
      .returning()
      .get();
    deadSessionId = primary.app.db
      .insert(sessions)
      .values({
        projectId: deadProject.id,
        command: "bash",
        hostId: deadHostId,
        cwd: "/work/dead",
      })
      .returning()
      .get().id;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await primary.app.close();
    await agent.app.close();
    fs.rmSync(primaryDb, { force: true });
    restoreTimeout?.();
  });

  it("streams the initial {type:url} frame from the agent through the primary proxy", async () => {
    vi.spyOn(agent.app.browser, "getOrLaunch").mockResolvedValueOnce(
      fakeManagedBrowser("https://example.test/"),
    );

    const conn = await openPrimaryWs(`/ws/browser/${sessionId}`);
    const first = await conn.waitForMessage((m) => m.type === "url");
    expect(first).toEqual({ type: "url", url: "https://example.test/" });
    conn.ws.close();
    await conn.waitForClose();
  });

  it("sends an error frame and closes when the agent refuses the browser stream", async () => {
    const prevEnabled = agent.app.browserEnabled;
    agent.app.browserEnabled = false;
    try {
      const conn = await openPrimaryWs(`/ws/browser/${sessionId}`);
      const err = await conn.waitForMessage((m) => m.type === "error");
      expect(err).toEqual({
        type: "error",
        code: "attach_refused",
        message: `Host ${hostId} did not accept the browser socket: Browser feature is disabled`,
      });
      await conn.waitForClose();
    } finally {
      agent.app.browserEnabled = prevEnabled;
    }
  });

  it("sends an error frame and closes when the target host channel is down", async () => {
    const conn = await openPrimaryWs(`/ws/browser/${deadSessionId}`);
    const err = await conn.waitForMessage((m) => m.type === "error");
    expect(err).toEqual({
      type: "error",
      code: "attach_refused",
      message: "outbound channel is not connected (not falling back to the advertised URL)",
    });
    await conn.waitForClose();
  });
});
