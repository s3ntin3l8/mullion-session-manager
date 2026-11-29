import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type * as ChildProcess from "node:child_process";
import { eq, ne } from "drizzle-orm";
import { hosts, projects, sessions } from "../../src/db/schema.js";
import { connectTestChannel, seedHostResponse } from "../helpers/hosts.js";

// Issue #3620 — a Dock start of a branch on another host ("Run on: macbook").
// The remote agent is scripted at the HTTP level (global fetch), so the
// request crosses the real RemoteHostClient and the real backend: the branch
// is ensured on that host before the checkout, and when the checkout fails,
// git's stderr reaches the 502 instead of a bare "Failed to create worktree".
// Never lets a real systemd-run fire (#1137).
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");

const tmpDb = path.join(os.tmpdir(), `dock-remote-checkout-${process.pid}.db`);
const LOCAL_CWD = "/tmp/proj";
const REMOTE_CWD = "/Users/dev/proj";
const AGENT = "http://agent.invalid:1";

interface AgentCall {
  path: string;
  body: Record<string, unknown>;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Dock start of a branch on another host (#3620)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let agent: FastifyInstance | null = null;
  let disconnect: (() => void) | null = null;
  let calls: AgentCall[];
  let routes: Record<string, (body: Record<string, unknown>) => Response>;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    app = await buildApp();
  });
  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });
  afterEach(async () => {
    disconnect?.();
    disconnect = null;
    if (agent) {
      await agent.close();
      agent = null;
    }
    vi.restoreAllMocks();
    app.db.delete(sessions).run();
    app.db.delete(projects).run();
    app.db.delete(hosts).where(ne(hosts.id, "local")).run();
  });

  /** The agent: each scripted path answers; anything else is a 404 (an agent
   * without the route). */
  async function stubAgent(hostId: string) {
    calls = [];
    agent = Fastify();
    agent.post("/internal/*", async (req, reply) => {
      const urlPath = (req.raw.url ?? "").split("?")[0]!;
      const body = (req.body as Record<string, unknown> | undefined) ?? {};
      calls.push({ path: urlPath, body });
      const route = routes[urlPath];
      const res = route ? route(body) : json(404, { message: "Not Found" });
      return reply
        .code(res.status)
        .type(res.headers.get("content-type") ?? "application/json")
        .send(await res.text());
    });
    await agent.ready();
    disconnect = connectTestChannel(app, agent, hostId);
  }

  async function setup() {
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        createDir: true,
        name: `p-${Math.random()}`,
        cwd: LOCAL_CWD,
      },
    });
    const projectId = project.json().id as number;
    const hostRes = await seedHostResponse(app, { name: "macbook", baseUrl: AGENT, token: "t" });
    const hostId = hostRes.json().id as string;
    app.hostHeartbeatTracker?.recordSuccess(hostId);
    app.hostCapacityTracker?.record(hostId, {
      platform: "darwin",
      logicalCores: 8,
      loadAverage1m: 0.2,
      memory: { totalBytes: 1000, freeBytes: 500 },
      sessions: { tracked: 0, alive: 0 },
    });
    app.db
      .update(projects)
      .set({ hostCwds: JSON.stringify({ [hostId]: REMOTE_CWD }) })
      .where(eq(projects.id, projectId))
      .run();
    await stubAgent(hostId);
    return { projectId, hostId };
  }

  const dockStart = (projectId: number, hostId: string, branch: string) =>
    app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: {
        projectId,
        command: "make dev",
        kind: "dock",
        dockControlId: "dev",
        worktree: { branch },
        targetHostId: hostId,
      },
    });

  const call = (p: string) => calls.find((c) => c.path === p)?.body;
  const paths = () => calls.map((c) => c.path).filter((p) => p.includes("git-"));

  it("answers a branch neither the host nor origin has with git's reason", async () => {
    const { projectId, hostId } = await setup();
    routes = {
      "/internal/git-ensure-branch": () => json(200, { ok: false }),
      "/internal/git-worktree/checkout": (body) =>
        body.reportFailure === true
          ? json(200, {
              failed: true,
              detail: "fatal: invalid reference: feat-tasks-mode",
              command: `git worktree add --detach ${REMOTE_CWD}/.mullion-worktrees/dock-preview-x feat-tasks-mode`,
            })
          : json(200, null),
    };
    const warn = vi.spyOn(app.log, "warn");

    const res = await dockStart(projectId, hostId, "feat-tasks-mode");

    expect(res.statusCode).toBe(502);
    expect(res.json().message).toBe(
      "feat-tasks-mode is not in macbook's clone and could not be fetched from origin — fatal: invalid reference: feat-tasks-mode",
    );
    // Ensured first, then checked out, on the Mac's own checkout.
    expect(paths()).toEqual(["/internal/git-ensure-branch", "/internal/git-worktree/checkout"]);
    expect(call("/internal/git-ensure-branch")).toMatchObject({
      cwd: REMOTE_CWD,
      branch: "feat-tasks-mode",
    });
    expect(call("/internal/git-worktree/checkout")).toMatchObject({
      cwd: REMOTE_CWD,
      branch: "feat-tasks-mode",
      reportFailure: true,
    });
    // The primary's own log line names the host, checkout, branch and command.
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        hostId,
        host: "macbook",
        cwd: REMOTE_CWD,
        branch: "feat-tasks-mode",
        command: expect.stringContaining("git worktree add --detach"),
        stderr: "fatal: invalid reference: feat-tasks-mode",
      }),
      expect.any(String),
    );
    expect(app.db.select().from(sessions).all()).toHaveLength(0);
  });

  it("fetches a branch that is only on origin before checking it out", async () => {
    const { projectId, hostId } = await setup();
    routes = {
      "/internal/git-ensure-branch": () => json(200, { ok: true }),
      // The checkout itself fails here for another reason, which is enough to
      // see the order without spawning a session.
      "/internal/git-worktree/checkout": () =>
        json(200, { failed: true, detail: "fatal: disk full", command: "git worktree add" }),
    };
    const res = await dockStart(projectId, hostId, "pushed");
    expect(paths()).toEqual(["/internal/git-ensure-branch", "/internal/git-worktree/checkout"]);
    expect(res.statusCode).toBe(502);
    expect(res.json().message).toBe("could not check out pushed on macbook — fatal: disk full");
  });

  it("still checks out on an agent too old for ensure-branch or git's reason", async () => {
    const { projectId, hostId } = await setup();
    routes = { "/internal/git-worktree/checkout": () => json(200, null) };
    const res = await dockStart(projectId, hostId, "pushed");
    expect(paths()).toEqual(["/internal/git-ensure-branch", "/internal/git-worktree/checkout"]);
    expect(res.statusCode).toBe(502);
    expect(res.json().message).toBe(
      "could not check out pushed on macbook (the host did not report git's reason)",
    );
  });
});
