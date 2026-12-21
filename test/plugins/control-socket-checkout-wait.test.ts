import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import {
  createControlSocketPtyMock,
  mockControlSocketChildProcess,
  cleanupControlSocketEnv,
  enableControlSocketAuthEnv,
  createRealSession,
  sessionScopeSocket,
  fullScopeSocket,
  waitForReply,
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
const { checkoutWaitClock, CHECKOUT_WAIT_MAX_MS, POLL_MAX_MS } =
  await import("../../src/plugins/control-socket-checkout-wait.js");
const { sessions } = await import("../../src/db/schema.js");

// A create onto a host with no checkout answers 202 and makes no session; the
// control socket's create ops wait for the clone job and re-submit it.
describe("control-socket create waits for a new host's checkout", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  const realClock = { ...checkoutWaitClock };
  let fakeNow = 0;

  beforeEach(() => {
    enableControlSocketAuthEnv();
    fakeNow = 1_000_000;
    checkoutWaitClock.now = () => fakeNow;
    checkoutWaitClock.sleep = async (ms) => {
      fakeNow += ms;
    };
  });

  afterEach(async () => {
    Object.assign(checkoutWaitClock, realClock);
    vi.restoreAllMocks();
    if (app) await app.close();
    app = null;
    ptyMock.spawnedPtys.length = 0;
    cleanupControlSocketEnv();
  });

  /** The first `preparing` creates answer 202; materialize polls answer `states`
   * in order (the last repeats); every other request is real. */
  async function setup(states: Array<Record<string, unknown>>, preparing = 1) {
    app = await buildApp();
    await app.ready();
    const { sessionId, hookToken } = await createRealSession(app!, ptyMock);
    const realInject = app.inject.bind(app) as (...a: unknown[]) => Promise<unknown>;
    let left = preparing;
    let polls = 0;
    let posts = 0;
    vi.spyOn(app, "inject").mockImplementation(((opts: { method?: string; url?: string }) => {
      if (opts.method === "POST" && opts.url === "/api/sessions") {
        posts += 1;
        if (left > 0) {
          left -= 1;
          return Promise.resolve({
            statusCode: 202,
            payload: JSON.stringify({ preparingCheckout: { projectId: 1, hostId: "win-host" } }),
          });
        }
      }
      if (opts.method === "GET" && opts.url?.includes("/materialize")) {
        const state = states[Math.min(polls, states.length - 1)];
        polls += 1;
        return Promise.resolve({ statusCode: 200, payload: JSON.stringify(state) });
      }
      return realInject(opts);
    }) as never);
    const sessionCount = () => app!.db.select().from(sessions).all().length;
    return { sessionId, hookToken, sessionCount, polls: () => polls, posts: () => posts };
  }

  it("spawn_child re-submits after the job completes and returns the session", async () => {
    const t = await setup([{ state: "cloning" }, { state: "done", cwd: "/srv/p" }]);
    const before = t.sessionCount();
    const socket = await sessionScopeSocket(app!, t.hookToken);
    socket.write(
      `${JSON.stringify({ id: 1, op: "sessions.spawn_child", body: { command: "bash", requestId: "w1" } })}\n`,
    );
    const reply = await waitForReply(socket);
    expect(reply.ok).toBe(true);
    const result = reply.result as { id: number; note: string };
    expect(typeof result.id).toBe("number");
    expect(result.note).toMatch(/^prepared a checkout on win-host first \(took \d+s\)$/);
    expect(t.sessionCount()).toBe(before + 1);
    expect(t.polls()).toBe(2);
    expect(t.posts()).toBe(2);
    socket.destroy();
  });

  it("sessions.create waits too", async () => {
    const t = await setup([{ state: "done", cwd: "/srv/p" }]);
    const before = t.sessionCount();
    const projectId = (app!.db.select().from(sessions).all()[0] as unknown as { projectId: number })
      .projectId;
    const socket = await fullScopeSocket(app!);
    socket.write(
      `${JSON.stringify({ id: 1, op: "sessions.create", body: { projectId, command: "bash" } })}\n`,
    );
    const reply = await waitForReply(socket);
    expect(reply.ok).toBe(true);
    expect((reply.result as { note: string }).note).toContain("prepared a checkout");
    expect(t.sessionCount()).toBe(before + 1);
    socket.destroy();
  });

  it("a failed job gives its detail and creates no session", async () => {
    const t = await setup([{ state: "failed", detail: "git clone: permission denied" }]);
    const before = t.sessionCount();
    const socket = await sessionScopeSocket(app!, t.hookToken);
    socket.write(
      `${JSON.stringify({ id: 1, op: "sessions.spawn_child", body: { command: "bash" } })}\n`,
    );
    const reply = await waitForReply(socket);
    expect(reply.ok).toBe(false);
    expect(String(reply.error)).toContain("win-host");
    expect(String(reply.error)).toContain("git clone: permission denied");
    expect(t.sessionCount()).toBe(before);
    socket.destroy();
  });

  it("a job still running at the deadline says the checkout is still being prepared", async () => {
    const t = await setup([{ state: "cloning" }]);
    const before = t.sessionCount();
    const start = fakeNow;
    const socket = await sessionScopeSocket(app!, t.hookToken);
    socket.write(
      `${JSON.stringify({ id: 1, op: "sessions.spawn_child", body: { command: "bash", requestId: "w2" } })}\n`,
    );
    const reply = await waitForReply(socket);
    expect(reply.ok).toBe(false);
    expect(String(reply.error)).toContain("still being prepared");
    expect(String(reply.error)).toContain("win-host");
    expect(String(reply.error)).toContain("same requestId");
    expect(fakeNow - start).toBeGreaterThanOrEqual(CHECKOUT_WAIT_MAX_MS);
    expect(t.sessionCount()).toBe(before);
    socket.destroy();
  });

  it("a forgotten job (idle) re-submits, which restarts it", async () => {
    const t = await setup([{ state: "idle" }], 2);
    // First submit 202 -> idle -> second submit 202 -> idle -> third succeeds.
    const socket = await sessionScopeSocket(app!, t.hookToken);
    socket.write(
      `${JSON.stringify({ id: 1, op: "sessions.spawn_child", body: { command: "bash" } })}\n`,
    );
    const reply = await waitForReply(socket);
    expect(reply.ok).toBe(true);
    expect(t.posts()).toBe(3);
    socket.destroy();
  });
});

// The socket clients must wait longer than the server does, or a slow clone
// makes the caller time out while the session is created behind its back.
describe("client socket timeout outlasts the server-side checkout wait", () => {
  it("pins the client constant to CHECKOUT_WAIT_MAX_MS", async () => {
    const client = await import("../../src/cli/client.mjs");
    expect(client.CHECKOUT_WAIT_MAX_MS).toBe(CHECKOUT_WAIT_MAX_MS);
    expect(client.CHECKOUT_POLL_MAX_MS).toBe(POLL_MAX_MS);
    expect(client.CHECKOUT_WAIT_SOCKET_TIMEOUT_MS).toBeGreaterThanOrEqual(
      CHECKOUT_WAIT_MAX_MS + POLL_MAX_MS + client.WAIT_SOCKET_SLACK_MS,
    );
  });
});
