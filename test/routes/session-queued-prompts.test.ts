import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import fs from "node:fs";
import { agentAuth, pairedAgentEnv } from "../helpers/agent-identity.js";
import { uniqueSessionsDir } from "../helpers/sessions-dir.js";
import {
  type FakePty,
  createControlSocketPtyMock,
  mockControlSocketChildProcess,
  cleanupControlSocketEnv,
  enableControlSocketAuthEnv,
  waitUntil,
  TEST_TOKEN,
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
const { sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const { messageState } = await import("../../src/plugins/control-socket-support.js");
const { MAX_PROMPT_BYTES } = await import("../../src/services/hook-adapters/shared.js");
const { connectTestChannel, seedHostResponse } = await import("../helpers/hosts.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const { HUMAN_TYPING_QUIET_MS } = await import("../../src/services/human-typing.js");

const auth = { authorization: `Bearer ${TEST_TOKEN}` };
const writes = (pty: FakePty) => pty.writeSpy.mock.calls.map(([d]) => d as string);

describe("queued prompts for a session (#3978)", () => {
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

  /** A session running `command`, and the handles a test drives it with. */
  async function session(command = "claude") {
    app = await buildApp();
    await app.ready();
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: auth,
      payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/sessions",
      headers: auth,
      payload: { projectId: project.json().id, command },
    });
    const id = created.json().id as number;
    await waitUntil(() => ptyMock.spawnedPtys.length > 0);
    const pty = ptyMock.spawnedPtys[ptyMock.spawnedPtys.length - 1]!;
    const live = app.pty.get(String(id))!;
    const url = `/api/sessions/${id}/queued-prompts`;
    return {
      id,
      pty,
      live,
      url,
      idle: () => live.emitHookEvent({ kind: "progress", phase: "done" }),
      busy: () => live.beginAgentTurn(),
      post: (payload: unknown, headers: Record<string, string> = auth) =>
        app!.inject({ method: "POST", url, headers, payload: payload as object }),
      list: async () =>
        (await app!.inject({ method: "GET", url, headers: auth })).json().messages as Array<{
          id: string;
          status: string;
          text: string;
          source: string;
        }>,
      tick: () => messageState(app!).queue.tick(),
    };
  }

  it("types a prompt into an idle session at once, without the agent-message frame", async () => {
    const s = await session();
    s.idle();
    const res = await s.post({ text: "please run the tests" });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ source: "human", status: "queued" });
    await waitUntil(() => writes(s.pty).some((w) => w.includes("please run the tests")));
    const typed = writes(s.pty).join("");
    expect(typed).not.toContain("Message from");
    await waitUntil(() => s.live.agentTurnInFlight);
    expect((await s.list())[0]).toMatchObject({ status: "delivered", source: "human" });
  });

  it("holds a prompt for a busy session and types it once the turn ends", async () => {
    const s = await session();
    s.busy();
    const res = await s.post({ text: "after your turn" });
    await s.tick();
    expect(writes(s.pty).join("")).not.toContain("after your turn");
    expect((await s.list())[0]!.status).toBe("queued");
    expect(res.json().notBefore).toBeUndefined();

    s.idle();
    s.live.tick(Date.now() + 10_000);
    await s.tick();
    await waitUntil(() => writes(s.pty).some((w) => w.includes("after your turn")));
  });

  it("waits while the human has typed in that terminal in the last 10 s", async () => {
    const s = await session();
    s.idle();
    s.live.lastGenuineUserInputAt = Date.now() - (HUMAN_TYPING_QUIET_MS - 5_000);
    await s.post({ text: "queued behind typing" });
    await s.tick();
    expect(writes(s.pty).join("")).not.toContain("queued behind typing");
    expect((await s.list())[0]!.status).toBe("queued");

    s.live.lastGenuineUserInputAt = Date.now() - (HUMAN_TYPING_QUIET_MS + 1_000);
    await s.tick();
    await waitUntil(() => writes(s.pty).some((w) => w.includes("queued behind typing")));
  });

  it("an automated terminal-protocol write does not hold a prompt as human typing", async () => {
    const s = await session();
    s.idle();
    s.live.write("\u001b]11;rgb:0000/0000/0000\u001b\\");
    expect(s.live.lastGenuineUserInputAt).toBeNull();
    await s.post({ text: "after a theme push" });
    await s.tick();
    await waitUntil(() => writes(s.pty).some((w) => w.includes("after a theme push")));
  });

  it("a genuine keystroke stamps the typing signal", async () => {
    const s = await session();
    s.live.write("h");
    expect(s.live.lastGenuineUserInputAt).not.toBeNull();
  });

  it("holds a prompt until the remote terminal's typing quiet period elapses", async ({
    onTestFinished,
  }) => {
    const primary = (app = await buildApp());
    const { id: hostId } = (await seedHostResponse(primary, { name: "mac", token: "t" })).json();
    const project = await primary.inject({
      method: "POST",
      url: "/api/projects",
      headers: auth,
      payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
    });
    const { id } = primary.db
      .insert(sessions)
      .values({
        projectId: project.json().id,
        name: "remote",
        command: "claude",
        cwd: "/tmp",
        hostId,
      })
      .returning({ id: sessions.id })
      .get();
    const agentDir = uniqueSessionsDir("queued-prompts");
    onTestFinished(() => fs.rmSync(agentDir, { recursive: true, force: true }));
    for (const [key, value] of Object.entries({
      ...pairedAgentEnv(agentDir),
      MULLION_ROLE: "agent",
      PROJECTS_ROOTS: "/tmp",
    })) {
      vi.stubEnv(key, value);
    }
    let agent;
    try {
      agent = await buildApp();
      await agent.ready();
    } finally {
      vi.unstubAllEnvs();
    }
    const disconnect = connectTestChannel(primary, agent, hostId);
    try {
      const spawned = await agent.inject({
        method: "POST",
        url: "/internal/sessions",
        headers: agentAuth(agent),
        payload: { id: String(id), cwd: "/tmp", command: "claude", cols: 80, rows: 24 },
      });
      expect(spawned.statusCode).toBe(201);
      await waitUntil(() => ptyMock.spawnedPtys.length > 0);
      const pty = ptyMock.spawnedPtys[0]!;
      const live = agent.pty.get(String(id))!;
      expect(primary.pty.get(String(id))).toBeUndefined();
      live.emitHookEvent({ kind: "progress", phase: "done" });
      live.write("h");
      const queue = messageState(primary).queue;
      const { id: messageId } = queue.enqueue({
        source: "human",
        targetSessionId: id,
        text: "queued on remote",
        ttlMs: 60_000,
      })!;
      await queue.tick();
      expect(writes(pty)).toEqual(["h"]);
      expect(queue.get(messageId)?.status).toBe("queued");

      live.lastGenuineUserInputAt = Date.now() - HUMAN_TYPING_QUIET_MS;
      await queue.tick();
      expect(writes(pty).join("")).toContain("queued on remote");
      expect(writes(pty).at(-1)).toBe("\r");
      expect(queue.get(messageId)?.status).toBe("delivered");
    } finally {
      disconnect();
      await agent.close();
    }
  });

  it("never types over a permission dialog", async () => {
    const s = await session();
    s.live.emitHookEvent({ kind: "permission_request", tool: "Bash", summary: "rm -rf x" });
    const res = await s.post({ text: "y" });
    expect(res.statusCode).toBe(202);
    await s.tick();
    await s.tick();
    expect(writes(s.pty).join("")).not.toContain("y\r");
    expect(writes(s.pty)).toEqual([]);
    expect((await s.list())[0]!.status).toBe("queued");
  });

  it("ends a remote prompt refused after typing as refused, not requeued", async () => {
    const s = await session();
    const hostRes = await seedHostResponse(app!, {
      name: "mac",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const hostId = hostRes.json().id as string;
    app!.db.update(sessions).set({ hostId }).where(eq(sessions.id, s.id)).run();
    const prompt = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      error: "agent_typed_not_submitted: the session is awaiting_permission — NOT submitted",
    });
    const backend = {
      prompt,
      waitOutput: vi.fn(),
      liveStatus: vi.fn(async () => ({ [String(s.id)]: { alive: true } })),
    };
    const real = sessionBackendModule.resolveBackend;
    vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation(((
      a: Parameters<typeof real>[0],
      h: string,
    ) => (h === hostId ? backend : real(a, h))) as unknown as typeof real);
    s.idle();
    await s.post({ text: "typed remotely" });
    await s.tick();
    await waitUntil(() => prompt.mock.calls.length > 0);
    await s.tick();
    // One attempt only: retrying would type the text over its copy in the input box.
    expect(prompt).toHaveBeenCalledTimes(1);
    expect((await s.list())[0]).toMatchObject({ status: "refused" });
    vi.restoreAllMocks();
  });

  it("lists prompts of any source and edits or deletes a waiting one", async () => {
    const s = await session();
    s.busy();
    messageState(app!).queue.enqueue({
      source: "system",
      targetSessionId: s.id,
      text: "from the system",
      ttlMs: 60_000,
      notBefore: Date.now() + 3_600_000, // stays put, so it does not hold up the human's own
    });
    const a = (await s.post({ text: "first" })).json();
    const b = (await s.post({ text: "second", ttlSeconds: 3600 })).json();
    expect(b.expiresAt - b.createdAt).toBe(3_600_000);
    expect(a.expiresAt - a.createdAt).toBe(24 * 3_600_000);
    const listed = await s.list();
    expect(listed[0]).toMatchObject({ notBefore: expect.any(Number) });
    expect(listed.map((m) => [m.source, m.text])).toEqual([
      ["system", "from the system"],
      ["human", "first"],
      ["human", "second"],
    ]);

    const edited = await app!.inject({
      method: "PATCH",
      url: `${s.url}/${a.id}`,
      headers: auth,
      payload: { text: "first, edited" },
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().text).toBe("first, edited");

    const del = await app!.inject({ method: "DELETE", url: `${s.url}/${b.id}`, headers: auth });
    expect(del.statusCode).toBe(204);
    const again = await app!.inject({ method: "DELETE", url: `${s.url}/${b.id}`, headers: auth });
    expect(again.statusCode).toBe(409);
    expect((await s.list()).find((m) => m.id === b.id)!.status).toBe("cancelled");

    // Once typed, an edit is refused.
    s.idle();
    s.live.tick(Date.now() + 10_000);
    await waitUntil(() => {
      void s.tick();
      return writes(s.pty).join("").includes("first, edited");
    });
    await waitUntil(
      () =>
        messageState(app!)
          .queue.listFor(s.id)
          .find((m) => m.id === a.id)!.status === "delivered",
    );
    const late = await app!.inject({
      method: "PATCH",
      url: `${s.url}/${a.id}`,
      headers: auth,
      payload: { text: "too late" },
    });
    expect(late.statusCode).toBe(409);
  });

  it("answers 404 for an unknown session or prompt, and for another session's prompt", async () => {
    const s = await session();
    s.busy();
    expect(
      (
        await app!.inject({
          method: "GET",
          url: "/api/sessions/9999/queued-prompts",
          headers: auth,
        })
      ).statusCode,
    ).toBe(404);
    const missing = await app!.inject({
      method: "POST",
      url: "/api/sessions/9999/queued-prompts",
      headers: auth,
      payload: { text: "x" },
    });
    expect(missing.statusCode).toBe(404);
    const unknown = await app!.inject({ method: "DELETE", url: `${s.url}/nope`, headers: auth });
    expect(unknown.statusCode).toBe(404);
    const queued = (await s.post({ text: "mine" })).json();
    const other = await app!.inject({
      method: "DELETE",
      url: `/api/sessions/${s.id + 1}/queued-prompts/${queued.id}`,
      headers: auth,
    });
    expect(other.statusCode).toBe(404);
  });

  it("answers 409 for a session that is gone", async () => {
    const s = await session();
    app!.db.update(sessions).set({ status: "exited" }).where(eq(sessions.id, s.id)).run();
    expect((await s.post({ text: "x" })).statusCode).toBe(409);
  });

  it("answers 501 for an agent without prompt framing", async () => {
    const s = await session("bash");
    const res = await s.post({ text: "x" });
    expect(res.statusCode).toBe(501);
    expect(await s.list()).toEqual([]);
  });

  it("rejects text that is too long, empty or not typeable, and a bad ttl", async () => {
    const s = await session();
    expect((await s.post({ text: "a".repeat(MAX_PROMPT_BYTES + 1) })).statusCode).toBe(413);
    expect((await s.post({ text: "\u0007\u0001" })).statusCode).toBe(400);
    expect((await s.post({})).statusCode).toBe(400);
    expect((await s.post({ text: "x", ttlSeconds: 0 })).statusCode).toBe(400);
    expect((await s.post({ text: "x", ttlSeconds: 8 * 24 * 3600 })).statusCode).toBe(400);
    expect(await s.list()).toEqual([]);
  });

  it("is not reachable with a session's own token, nor without credentials", async () => {
    const s = await session();
    const hook = { authorization: `Bearer ${s.live.hookToken}` };
    expect((await s.post({ text: "x" }, hook)).statusCode).toBe(401);
    expect((await s.post({ text: "x" }, {})).statusCode).toBe(401);
    const patch = await app!.inject({
      method: "PATCH",
      url: `${s.url}/x`,
      headers: hook,
      payload: { text: "x" },
    });
    expect(patch.statusCode).toBe(401);
    expect((await app!.inject({ method: "GET", url: s.url, headers: hook })).statusCode).toBe(401);
    expect(await s.list()).toEqual([]);
  });
});
