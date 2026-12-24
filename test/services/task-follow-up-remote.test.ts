// Issue #4323 — follow-ups filed by a worker on an agent host: the agent's hook
// socket forwards the report on its events stream, the primary's subscription
// records it for a session that host owns, and a remote project's scene names
// are read through its host before the rule approves.
import { describe, it, expect, vi, afterEach } from "vitest";
import type * as ChildProcess from "node:child_process";
import type * as HostGit from "../../src/services/host-git.js";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { WebSocket as NodeWebSocket } from "ws";
import { eq } from "drizzle-orm";
import {
  closeHooksApp,
  fakeChildProcess,
  fakeNodePty,
  handshake,
  openSession,
} from "../helpers/hooks-socket.js";
import { agentAuth, createInternalAgentEnv } from "../helpers/internal-routes.js";

vi.mock("node-pty", () => fakeNodePty());
vi.mock("node:child_process", async (actual) =>
  fakeChildProcess(await actual<typeof ChildProcess>()),
);

class FakeStream extends EventEmitter {
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readyState = 1;
  send() {}
  close() {}
  terminate() {}
}

const streams = new Map<string, FakeStream>();
const sceneNames = vi.fn<(cwd: string) => Promise<string[] | undefined>>();

vi.mock("../../src/services/remote-host-client.js", async (actual) => ({
  ...(await actual<object>()),
  getRemoteHostClient: (_app: unknown, hostId: string) => ({
    streams: {
      events: () => {
        const stream = new FakeStream();
        streams.set(hostId, stream);
        return stream;
      },
    },
    files: { sceneNames },
  }),
}));
// The capability gate needs a negotiated channel; only its outcome matters here.
vi.mock("../../src/services/host-git.js", async (actual) => ({
  ...(await actual<typeof HostGit>()),
  viaRemote: async (_app: unknown, hostId: string, fn: (client: unknown) => Promise<unknown>) => {
    const { getRemoteHostClient } = await import("../../src/services/remote-host-client.js");
    try {
      return { ok: true, value: await fn(getRemoteHostClient(_app as never, hostId)) };
    } catch {
      return { ok: false, reason: "unreachable", detail: "down" };
    }
  },
}));

const { buildApp } = await import("../../src/app.js");
const { hosts, projects, sessions, tasks, taskIssueOrigins } =
  await import("../../src/db/schema.js");
const { upsertIssueTask } = await import("../../src/services/task-watcher.js");

type App = Awaited<ReturnType<typeof buildApp>>;

let app: App | null = null;

const url = (n: number) => `https://github.com/o/r/issues/${n}`;
const CLEAN =
  "## Scope\n\n- [ ] one thing\n\nAcceptance criteria: it works.\n\nOut of scope: more.";

async function report(hookToken: string, n: number) {
  const socket = await handshake(app!, hookToken);
  const closed = new Promise((resolve) => socket.once("close", resolve));
  socket.end(`${JSON.stringify({ kind: "issue_created", url: url(n) })}\n`);
  socket.resume();
  await closed;
}

describe("agent host", () => {
  const env = createInternalAgentEnv();

  afterEach(async () => {
    await closeHooksApp(app);
    app = null;
    env.teardown();
  });

  it("forwards a session's report on the events stream", async () => {
    env.setup();
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as { port: number };
    const ws = new NodeWebSocket(`ws://127.0.0.1:${port}/internal/ws/events`, {
      headers: agentAuth(app),
    });
    const frames: unknown[] = [];
    ws.on("message", (data) => frames.push(JSON.parse(data.toString("utf8"))));
    await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));

    const { hookToken } = openSession(app, { id: "41" });
    // The server side of the stream may still be attaching when "open" fires.
    await vi.waitFor(async () => {
      await report(hookToken, 7);
      expect(frames).toContainEqual({ type: "issue_created", sessionId: 41, url: url(7) });
    });
    ws.close();
  });

  it("serves a checkout's scene names, inside its projects roots only", async () => {
    env.setup();
    const repo = path.join(env.projectsRoot, "git-repo");
    fs.mkdirSync(path.join(repo, "visual"));
    fs.writeFileSync(
      path.join(repo, "visual", "scenes.json"),
      JSON.stringify({ scenes: [{ name: "board" }] }),
    );
    app = await buildApp();
    const ask = (cwd: string) =>
      app!.inject({
        method: "POST",
        url: "/internal/scene-names",
        headers: agentAuth(app!),
        payload: { cwd },
      });
    expect((await ask(repo)).json()).toEqual({ sceneNames: ["board"] });
    expect((await ask(path.dirname(env.projectsRoot))).statusCode).toBeGreaterThanOrEqual(400);
  });
});

describe("primary", () => {
  afterEach(async () => {
    app?.db.delete(taskIssueOrigins).run();
    app?.db.delete(tasks).run();
    app?.db.delete(sessions).run();
    app?.db.delete(projects).run();
    app?.db.delete(hosts).where(eq(hosts.origin, "manual")).run();
    await app?.close();
    app = null;
    streams.clear();
    sceneNames.mockReset();
  });

  /** Two agent hosts, and a running worker task on the first one. */
  async function boot() {
    app = await buildApp();
    await app.ready();
    await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskMaster: { autoApproveFollowUps: true } },
    });
    for (const id of ["host-a", "host-b"]) {
      app.db.insert(hosts).values({ id, name: id, origin: "manual", approvedAt: new Date() }).run();
      app.agentChannels.set(id, {
        carriedOperations: ["channel-requests", "channel-streams"],
        close: () => {},
      } as never);
    }
    app.reconfigureRemoteEventSubscriptions();
    await vi.waitFor(() => expect(streams.size).toBe(2));
    const projectId = app.db
      .insert(projects)
      .values({ name: "p", cwd: "/srv/p", hostId: "host-a" })
      .returning()
      .get().id;
    const sessionId = app.db
      .insert(sessions)
      .values({ projectId, name: "t · worker", command: "bash" })
      .returning()
      .get().id;
    const originId = app.db
      .insert(tasks)
      .values({ projectId, title: "origin", status: "in_progress", sessionId })
      .returning()
      .get().id;
    return { projectId, sessionId, originId };
  }

  function arrive(hostId: string, sessionId: number, n: number, issueUrl = url(n)) {
    const frame = { type: "issue_created", sessionId, url: issueUrl };
    streams.get(hostId)!.emit("message", Buffer.from(JSON.stringify(frame)), false);
  }

  const origins = () => app!.db.select().from(taskIssueOrigins).all();

  function ingest(projectId: number, n: number, body = CLEAN) {
    upsertIssueTask(
      app!,
      projectId,
      {
        number: n,
        title: "fix(tasks): follow up",
        body,
        htmlUrl: url(n),
        authorLogin: "bot[bot]",
        authorAssociation: "NONE",
        createdAt: new Date().toISOString(),
      },
      "bot[bot]",
    );
    return row(n);
  }

  const row = (n: number) => app!.db.select().from(tasks).where(eq(tasks.issueNumber, n)).get()!;

  it("records a report from the session's host, and approves the follow-up", async () => {
    const { projectId, sessionId, originId } = await boot();
    sceneNames.mockResolvedValue(["board"]);
    arrive("host-a", sessionId, 7);
    expect(origins()).toEqual([expect.objectContaining({ originTaskId: originId })]);
    ingest(projectId, 7, `${CLEAN}\n<!-- visual-expect: board -->`);
    await vi.waitFor(() =>
      expect(row(7)).toMatchObject({ status: "ready", originTaskId: originId }),
    );
    expect(sceneNames).toHaveBeenCalledWith("/srv/p");
  });

  it("applies the visual-expect rule with the host's scene names", async () => {
    const { projectId, sessionId } = await boot();
    sceneNames.mockResolvedValue(["board"]);
    arrive("host-a", sessionId, 7);
    ingest(projectId, 7, `${CLEAN}\n<!-- visual-expect: nope -->`);
    await vi.waitFor(() => expect(row(7).proposalLintFindings).toContain("nope"));
    expect(row(7)).toMatchObject({ status: "backlog", proposalState: "proposed" });
  });

  it("leaves the proposal waiting when the project's host cannot be reached", async () => {
    const { projectId, sessionId, originId } = await boot();
    sceneNames.mockRejectedValue(new Error("down"));
    arrive("host-a", sessionId, 7);
    ingest(projectId, 7);
    await vi.waitFor(() => expect(sceneNames).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(row(7)).toMatchObject({
      status: "backlog",
      proposalState: "proposed",
      originTaskId: originId,
    });
  });

  it("does not approve a body that changed while the host was answering", async () => {
    const { projectId, sessionId } = await boot();
    let answer = (_names: string[]) => {};
    sceneNames.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    sceneNames.mockResolvedValue([]);
    arrive("host-a", sessionId, 7);
    ingest(projectId, 7);
    ingest(projectId, 7, `${CLEAN}\nedited`);
    answer([]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(row(7)).toMatchObject({ status: "backlog", proposalState: "proposed" });
  });

  it("drops a report naming another host's session, or no GitHub issue", async () => {
    const { sessionId } = await boot();
    arrive("host-b", sessionId, 7);
    arrive("host-a", sessionId + 1000, 7);
    arrive("host-a", sessionId, 7, "https://example.com/nope");
    expect(origins()).toEqual([]);
  });
});
