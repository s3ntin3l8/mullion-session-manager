import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import Fastify, { type FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { hosts, projects, sessions, tasks } from "../../src/db/schema.js";
import { connectTestChannel, seedHostResponse } from "../helpers/hosts.js";

// Issue #4550 — every git and file route that takes `sessionId` also takes
// `hostId`: the project's checkout on that host, never another one.
const tmpDb = path.join(os.tmpdir(), `project-git-host-target-${process.pid}.db`);

const REMOTE = "/srv/named-host/repo";
const SHA = "abcdef1234"; // pragma: allowlist secret

interface Recorded {
  url: string;
  body: string;
}

type Call = { method: "GET" | "POST" | "PUT" | "DELETE"; path: string; body?: object | string };

/** Every route that reaches the host, by group. `{p}` is the project id. */
const GROUPS: Record<string, Call[]> = {
  "git reads": [
    { method: "GET", path: "/api/projects/{p}/git-status" },
    { method: "GET", path: "/api/projects/{p}/git-branches" },
    { method: "GET", path: "/api/projects/{p}/git-log" },
    { method: "GET", path: `/api/projects/{p}/git-commit/${SHA}` },
    { method: "GET", path: `/api/projects/{p}/git-commit/${SHA}/file?path=a.ts` },
    { method: "GET", path: "/api/projects/git-file-diff?projectId={p}&path=a.ts" },
  ],
  "git writes": [
    { method: "POST", path: "/api/projects/{p}/git-health" },
    { method: "POST", path: "/api/projects/{p}/git-repair" },
    { method: "POST", path: "/api/projects/{p}/git-repair", body: { confirm: true } },
    { method: "POST", path: "/api/projects/{p}/git-fetch" },
    { method: "POST", path: "/api/projects/{p}/git-pull" },
    { method: "POST", path: "/api/projects/{p}/git-branch-delete", body: { name: "old" } },
    { method: "POST", path: "/api/projects/{p}/git-checkout", body: { branch: "main" } },
    {
      method: "POST",
      path: "/api/projects/{p}/git-branch-create",
      body: { name: "new", from: "main" },
    },
    { method: "POST", path: "/api/projects/{p}/git-rebase", body: {} },
    { method: "POST", path: "/api/projects/{p}/git-branch-pull", body: { branch: "main" } },
    {
      method: "POST",
      path: "/api/projects/{p}/git-worktree-remove",
      body: { worktreePath: `${REMOTE}/.wt/x` },
    },
    { method: "POST", path: "/api/projects/{p}/git-worktree-prune" },
  ],
  "file reads": [
    { method: "GET", path: "/api/projects/{p}/files" },
    { method: "GET", path: "/api/projects/{p}/file?path=a.ts" },
    { method: "GET", path: "/api/projects/{p}/file/stat?path=a.ts" },
    { method: "GET", path: "/api/projects/{p}/files/search?q=a" },
    { method: "GET", path: "/api/projects/{p}/files/download?path=a.ts" },
  ],
  "file writes": [
    { method: "PUT", path: "/api/projects/{p}/file", body: { path: "a.ts", content: "x" } },
    { method: "POST", path: "/api/projects/{p}/files/mkdir", body: { path: "d" } },
    { method: "POST", path: "/api/projects/{p}/files/rename", body: { from: "a", to: "b" } },
    { method: "DELETE", path: "/api/projects/{p}/file?path=a.ts" },
    { method: "POST", path: "/api/projects/{p}/files/upload?path=a.ts", body: "raw" },
  ],
};
const ALL_CALLS = Object.values(GROUPS).flat();
/** These answer 204 for any remote checkout, without asking the host. */
const LOCAL_ONLY: Call[] = [
  { method: "GET", path: "/api/projects/{p}/git-branch?name=main" },
  { method: "POST", path: "/api/projects/{p}/git-branch-prune", body: { dryRun: true } },
];

describe("host-targeted git and file routes", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let agent: FastifyInstance | null = null;
  let disconnect: (() => void) | null = null;
  let recorded: Recorded[] = [];
  let localCwd: string;
  let requestCount = 0;
  let hostCount = 0;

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
    vi.restoreAllMocks();
    disconnect?.();
    disconnect = null;
    if (agent) await agent.close();
    agent = null;
    app.db.delete(tasks).run();
    app.db.delete(sessions).run();
    app.db.delete(projects).run();
    if (localCwd) fs.rmSync(localCwd, { recursive: true, force: true });
  });

  async function addHost(platform = "linux") {
    const res = await seedHostResponse(app, {
      name: `host-target-${++hostCount}`,
      baseUrl: "http://agent.invalid:1",
      token: "t".repeat(24),
    });
    const id = res.json().id as string;
    app.db.update(hosts).set({ platform }).where(eq(hosts.id, id)).run();
    return id;
  }

  function addProject(hostCwds: Record<string, string>) {
    localCwd = fs.mkdtempSync(path.join(os.tmpdir(), "host-target-"));
    fs.writeFileSync(path.join(localCwd, "a.ts"), "primary");
    return app.db
      .insert(projects)
      .values({ name: `p-${Math.random()}`, cwd: localCwd, hostCwds: JSON.stringify(hostCwds) })
      .returning({ id: projects.id })
      .get().id;
  }

  function addSession(projectId: number, hostId: string, cwd: string | null) {
    return app.db
      .insert(sessions)
      .values({ projectId, name: "s", command: "bash", cwd, hostId })
      .returning({ id: sessions.id })
      .get().id;
  }

  /** An agent for `hostId` that records what it is asked. */
  async function connectAgent(hostId: string) {
    recorded = [];
    agent = Fastify();
    agent.removeAllContentTypeParsers();
    agent.addContentTypeParser("*", { parseAs: "string" }, (_req, body, done) => done(null, body));
    agent.all("/internal/*", async (req) => {
      const url = decodeURIComponent(req.raw.url ?? "");
      const body = typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? "");
      recorded.push({ url, body });
      if (url.startsWith("/internal/git-branches")) {
        return { branches: [], worktrees: [], remoteBranches: [] };
      }
      if (url.startsWith("/internal/git-commit?")) return { detail: {} };
      if (url.startsWith("/internal/worktrees/compare-paths")) {
        const { target, candidates } = JSON.parse(body) as {
          target: string;
          candidates: { cwd: string | null }[];
        };
        return {
          generation: "g",
          stable: true,
          relations: candidates.map((c) => (c.cwd === target ? "inside" : "outside")),
        };
      }
      return {};
    });
    await agent.ready();
    disconnect = connectTestChannel(app, agent, hostId);
  }

  function send(call: Call, projectId: number, query: string) {
    let url = call.path.replace("{p}", String(projectId));
    let payload = call.body;
    // Body-only routes take the target in the body, the others in the query.
    const inBody = typeof payload === "object" && /\/(file|files\/mkdir|files\/rename)$/.test(url);
    if (query && inBody) {
      payload = { ...(payload as object), ...Object.fromEntries(new URLSearchParams(query)) };
      const sessionId = (payload as { sessionId?: unknown }).sessionId;
      if (sessionId !== undefined) (payload as { sessionId: number }).sessionId = Number(sessionId);
    } else if (query) {
      url += `${url.includes("?") ? "&" : "?"}${query}`;
    }
    return app.inject({
      method: call.method,
      url,
      remoteAddress: `10.1.${Math.floor(requestCount / 250)}.${++requestCount % 250}`,
      ...(payload === undefined ? {} : { payload }),
      ...(payload === "raw" ? { headers: { "content-type": "application/octet-stream" } } : {}),
    });
  }

  const label = (call: Call) => `${call.method} ${call.path}`;

  it.each(Object.keys(GROUPS))("%s reach the named host with its path", async (group) => {
    const hostId = await addHost();
    const projectId = addProject({ [hostId]: REMOTE });
    await connectAgent(hostId);
    for (const call of GROUPS[group]!) {
      recorded = [];
      const res = await send(call, projectId, `hostId=${hostId}`);
      expect([200, 201, 204], `${label(call)} ${res.body}`).toContain(res.statusCode);
      expect(
        recorded.some((r) => r.url.includes(REMOTE) || r.body.includes(REMOTE)),
        `${label(call)} -> ${JSON.stringify(recorded)}`,
      ).toBe(true);
      expect(JSON.stringify(recorded), label(call)).not.toContain(path.basename(localCwd));
    }
    expect(fs.readdirSync(localCwd)).toEqual(["a.ts"]);
  });

  it("refuses hostId together with sessionId on every route that takes both", async () => {
    const hostId = await addHost();
    const projectId = addProject({ [hostId]: REMOTE });
    await connectAgent(hostId);
    const sessionId = addSession(projectId, hostId, REMOTE);
    const calls = [...ALL_CALLS, ...LOCAL_ONLY].filter(
      // The prune takes no sessionId, and the removal's is its owner, in the body.
      (c) => !c.path.includes("git-worktree-"),
    );
    for (const call of calls) {
      const res = await send(call, projectId, `hostId=${hostId}&sessionId=${sessionId}`);
      expect(res.statusCode, `${label(call)} ${res.body}`).toBe(400);
    }
    const remove = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/git-worktree-remove?hostId=${hostId}`,
      payload: { worktreePath: `${REMOTE}/.wt/x`, sessionId },
    });
    expect(remove.statusCode).toBe(400);
    expect(recorded).toEqual([]);
  });

  it("answers 400 for an unknown host or one without a checkout, touching nothing", async () => {
    const hostId = await addHost();
    const bare = await addHost();
    const projectId = addProject({ [hostId]: REMOTE, gone: "/srv/gone" });
    await connectAgent(hostId);
    for (const target of ["nowhere", bare, "gone", "__proto__"]) {
      for (const call of [...ALL_CALLS, ...LOCAL_ONLY]) {
        const res = await send(call, projectId, `hostId=${target}`);
        expect(res.statusCode, `${target} ${label(call)} ${res.body}`).toBe(400);
      }
    }
    expect(recorded).toEqual([]);
    expect(fs.readdirSync(localCwd)).toEqual(["a.ts"]);
    expect(fs.readFileSync(path.join(localCwd, "a.ts"), "utf8")).toBe("primary");
  });

  it("answers 503 for an offline host, touching nothing", async () => {
    const offline = await addHost();
    const projectId = addProject({ [offline]: REMOTE });
    for (const call of ALL_CALLS) {
      const res = await send(call, projectId, `hostId=${offline}`);
      expect(res.statusCode, `${label(call)} ${res.body}`).toBe(503);
    }
    for (const call of LOCAL_ONLY) {
      expect((await send(call, projectId, `hostId=${offline}`)).statusCode).toBe(204);
    }
    expect(fs.readdirSync(localCwd)).toEqual(["a.ts"]);
    expect(fs.readFileSync(path.join(localCwd, "a.ts"), "utf8")).toBe("primary");
  });

  it("answers the same for the project's own host as for no hostId", async () => {
    const projectId = addProject({});
    for (const call of [
      { method: "GET", path: "/api/projects/{p}/git-status" },
      { method: "GET", path: "/api/projects/{p}/git-branches" },
      { method: "GET", path: "/api/projects/git-file-diff?projectId={p}&path=a.ts" },
      { method: "GET", path: "/api/projects/{p}/file?path=a.ts" },
      { method: "GET", path: "/api/projects/{p}/files" },
      { method: "PUT", path: "/api/projects/{p}/file", body: { path: "a.ts", content: "x" } },
    ] satisfies Call[]) {
      const bare = await send(call, projectId, "");
      const named = await send(call, projectId, "hostId=local");
      // A write's answer carries the file's new mtime, which differs per write.
      const stable = (body: string) => body.replace(/"mtimeMs":[\d.]+/, "");
      expect([named.statusCode, stable(named.body)], label(call)).toEqual([
        bare.statusCode,
        stable(bare.body),
      ]);
    }
  });

  it("guards a worktree removal by the sessions and tasks of the named host only", async () => {
    const hostId = await addHost();
    const other = await addHost();
    const worktreePath = `${REMOTE}/.wt/x`;
    const projectId = addProject({ [hostId]: REMOTE, [other]: REMOTE });
    await connectAgent(hostId);
    const elsewhere = addSession(projectId, other, worktreePath);
    app.db
      .insert(tasks)
      .values({ projectId, title: "t", status: "failed", sessionId: elsewhere, worktreePath })
      .run();
    const remove = () =>
      app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/git-worktree-remove?hostId=${hostId}`,
        remoteAddress: `10.2.0.${++requestCount % 250}`,
        payload: { worktreePath },
      });

    const free = await remove();
    expect(free.json()).not.toMatchObject({ reason: "sessions-active" });
    expect(recorded.some((r) => r.url.startsWith("/internal/git-worktree"))).toBe(true);

    const here = addSession(projectId, hostId, worktreePath);
    recorded = [];
    const held = await remove();
    expect(held.json()).toMatchObject({ removed: false, reason: "sessions-active" });
    expect(held.json().detail).toBe(String(here));
    expect(recorded.some((r) => r.url.startsWith("/internal/git-worktree"))).toBe(false);
  });

  it("matches an owner session's worktree by its Windows host's path rules", async () => {
    const hostId = await addHost("win32");
    const checkout = "C:\\Work\\Repo";
    const projectId = addProject({ [hostId]: checkout });
    await connectAgent(hostId);
    const sessionId = addSession(projectId, hostId, `${checkout}\\.wt\\x`);
    app.db
      .update(sessions)
      .set({ worktreeBranch: "x", worktreeRepoCwd: checkout, status: "killed" })
      .where(eq(sessions.id, sessionId))
      .run();

    const res = await send(
      {
        method: "POST",
        path: "/api/projects/{p}/git-worktree-remove",
        body: { worktreePath: "c:/work/repo/.wt/x", sessionId },
      },
      projectId,
      "",
    );
    // Past the path comparison: the route goes on to ask the host whether the
    // owner's process is gone.
    expect(res.statusCode, res.body).toBe(200);
    expect(recorded.map((r) => r.url)).toContain("/internal/sessions/liveness");
  });

  it.each([
    ["linux", REMOTE, `${REMOTE}/pkg`],
    ["linux", REMOTE, null],
    ["win32", "C:\\Work\\Repo", "c:\\work\\repo\\pkg"],
  ])(
    "refuses a checkout under a %s host's session (checkout %s, session %s)",
    async (platform, checkout, cwd) => {
      const hostId = await addHost(platform);
      const other = await addHost(platform);
      const projectId = addProject({ [hostId]: checkout, [other]: checkout });
      await connectAgent(hostId);
      addSession(projectId, other, cwd);
      const here = addSession(projectId, hostId, cwd);
      const res = await send(
        { method: "POST", path: "/api/projects/{p}/git-checkout", body: { branch: "main" } },
        projectId,
        `hostId=${hostId}`,
      );
      expect(res.json()).toEqual({ ok: false, reason: "sessions-active", detail: String(here) });
    },
  );
});
