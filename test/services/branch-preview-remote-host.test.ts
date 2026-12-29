import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import path from "node:path";
import type * as RemoteHostClientModule from "../../src/services/remote-host-client.js";
import { previews, projects, sessions } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { seedHostResponse } from "../helpers/hosts.js";
import { POST } from "../helpers/inject.js";

// Issue #3428 — a REMOTE project's branch preview, through POST /api/previews:
// the dock controls, the branch, the stale worktree and the port all go to the
// project's agent (scripted below; a method the test does not script rejects
// like an unreachable host), and the dock session is targeted at that host.
// The project's cwd does not exist on this machine, so a stray local git or
// filesystem step would fail the flow rather than pass silently.
const agent = vi.hoisted(() => ({
  scripted: {} as Record<string, (...args: unknown[]) => unknown>,
  calls: [] as { method: string; args: unknown[] }[],
}));
vi.mock("../../src/services/remote-host-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof RemoteHostClientModule>();
  // A facet (client.sessions, client.config, client.git) is a nested fake whose calls are recorded as
  // "<facet>.<method>".
  const fake = (prefix: string): object =>
    new Proxy(
      {},
      {
        get: (_t, name: string) => {
          if (prefix === "" && ["sessions", "config", "git"].includes(name))
            return fake(`${name}.`);
          const method = prefix + name;
          return async (...args: unknown[]) => {
            agent.calls.push({ method, args });
            const fn = agent.scripted[method];
            if (!fn)
              throw new actual.HostUnreachableError(
                "scripted-agent",
                new Error(`${method} not scripted`),
              );
            return fn(...args);
          };
        },
      },
    );
  const client = fake("");
  return { ...actual, getRemoteHostClient: () => client };
});

const { buildApp } = await import("../../src/app.js");
const lifecycle = await import("../../src/services/session-lifecycle.js");
const sessionBackend = await import("../../src/services/session-backend.js");
const sessionBrowsers = await import("../../src/services/session-browsers.js");
const { HostRequestError } = await import("../../src/services/remote-host-client.js");
const { getOrCreateBranchPreview } = await import("../../src/services/branch-preview.js");
const { dockPreviewWorktreePath } = await import("../../src/services/git-worktree.js");
const { bindBranchPreview, upsertBranchPreview } =
  await import("../../src/services/preview-registry.js");

const REMOTE_CWD = "/remote/does-not-exist/repo";

describe("branch previews on a remote host (#3428)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let n = 0;

  beforeAll(async () => {
    process.env.PREVIEW_BASE_HOST = "preview.example.com";
    app = await buildApp();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    agent.scripted = {};
    agent.calls = [];
  });
  afterAll(async () => {
    await app.close();
    delete process.env.PREVIEW_BASE_HOST;
  });

  async function remoteProject() {
    const hostRes = await seedHostResponse(app, {
      name: `bp-host-${++n}`,
      baseUrl: "http://127.0.0.1:1",
      token: "t".repeat(24),
    });
    const hostId = hostRes.json().id as string;
    const [row] = app.db
      .insert(projects)
      .values({ name: `bp-${n}`, cwd: REMOTE_CWD, hostId })
      .returning()
      .all();
    return { projectId: row.id, hostId };
  }

  /** The agent's happy path; a test overrides one step. */
  function scriptAgent(port = 41234) {
    agent.scripted = {
      "config.dock": () => [{ id: "web", title: "Web", command: "vite --port $PORT" }],
      "git.ensureBranch": () => true,
      "git.clearStalePreviewWorktree": (_cwd: unknown, name: unknown) => ({
        outcome: "absent",
        worktreePath: `${REMOTE_CWD}/.mullion-worktrees/${String(name)}`,
      }),
      "config.allocatePreviewPort": () => port,
    };
  }

  /** Stands in for the real create (no PTY may spawn): inserts the row it would. */
  function fakeCreate(hostId: string) {
    return vi.spyOn(lifecycle, "createSessionRecord").mockImplementation(async (_a, params) => {
      const row = app.db
        .insert(sessions)
        .values({
          projectId: params.projectId,
          command: params.command,
          kind: params.kind,
          hostId,
          status: "active",
        })
        .returning()
        .get();
      return { ok: true, row, project: {} as never };
    });
  }

  const start = (projectId: number, branch = "feat/x") =>
    app.inject({
      method: "POST",
      url: "/api/previews",
      payload: { kind: "project", projectId, branch },
    });

  /** A `vite` dock session row at `cwd`. */
  const dockSession = (
    projectId: number,
    cwd: string,
    hostId?: string,
    status: (typeof sessions.$inferInsert)["status"] = "active",
  ) =>
    app.db
      .insert(sessions)
      .values({ projectId, command: "vite", kind: "dock", cwd, hostId, status })
      .returning()
      .get();

  /** Every session the liveness check asks about answers `state`. */
  const livenessAll = (state: string) =>
    vi.spyOn(sessionBackend, "resolveBackend").mockReturnValue({
      liveness: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, state])),
    } as unknown as ReturnType<typeof sessionBackend.resolveBackend>);

  /** A remote project with the agent's happy path scripted (and, unless `create` is false, the create faked). */
  async function ready({ port, create = true }: { port?: number; create?: boolean } = {}) {
    const project = await remoteProject();
    scriptAgent(port);
    return { ...project, create: create ? fakeCreate(project.hostId) : undefined };
  }

  const calls = (method: string) => agent.calls.filter((c) => c.method === method);
  /** Asserts `res` is a `status` refusal with `code`, and returns it. */
  function refused<R extends { statusCode: number; json: () => unknown }>(
    res: R,
    status: number,
    code: string,
  ) {
    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({ code });
    return res;
  }
  const ROOTS = "cwd must be within this agent's PROJECTS_ROOTS";
  /** An agent method that rejects with HTTP `status`. */
  const rejects = (hostId: string, status: number, message: string) => () => {
    throw new HostRequestError(hostId, status, message);
  };
  const nameOfBranch = (branch: string) =>
    path.basename(dockPreviewWorktreePath(REMOTE_CWD, branch));

  it("prepares the branch, worktree and port on the agent and targets the session there", async () => {
    const { projectId, hostId, create } = await ready({ port: 41234 });
    // A port already bound to a branch preview on this host is passed as taken.
    const other = upsertBranchPreview(app, projectId, "feat/other");
    const holder = app.db
      .insert(sessions)
      .values({ projectId, command: "x", kind: "dock", hostId, status: "active" })
      .returning()
      .get();
    bindBranchPreview(app, other.slug, { sessionId: holder.id, upstreamPort: 40001 });

    const res = await start(projectId);

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ branch: "feat/x", upstreamPort: 41234 });
    expect(calls("config.dock")[0].args).toEqual([REMOTE_CWD]);
    expect(calls("git.ensureBranch")[0].args).toEqual([REMOTE_CWD, "feat/x", {}]);
    // The directory's name: the agent resolves it under its own checkout.
    expect(calls("git.clearStalePreviewWorktree")[0].args).toEqual([
      REMOTE_CWD,
      path.basename(dockPreviewWorktreePath(REMOTE_CWD, "feat/x")),
    ]);
    expect([...(calls("config.allocatePreviewPort")[0].args[0] as Set<number>)]).toContain(40001);
    const params = create!.mock.calls[0][1];
    expect(params.target).toBeUndefined();
    expect(params).toMatchObject({
      projectId,
      hostId,
      kind: "dock",
      command: "vite --port $PORT",
      worktree: { branch: "feat/x" },
      // #3555 — the port travels as `previewPort`, never as `env.PORT` (a
      // reserved key createSessionRecord refuses).
      previewPort: 41234,
    });
    expect(params.env?.PORT).toBeUndefined();
  });

  // #3555 — the session create is the REAL createSessionRecord here (its
  // reserved-env-key check included); only the agent is scripted, so the
  // spawn the agent receives is what a real one would get.
  it("starts the preview through the real session create, the agent spawning it with PORT", async () => {
    const { projectId } = await ready({ port: 41235, create: false });
    agent.scripted["git.checkoutBranchWorktree"] = (_cwd: unknown, branch: unknown) => ({
      worktreePath: `${REMOTE_CWD}/.mullion-worktrees/${nameOfBranch(String(branch))}`,
      branch,
    });
    agent.scripted["sessions.spawn"] = () => ({ ok: true });

    const res = await start(projectId, "feat/real");

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ branch: "feat/real", upstreamPort: 41235 });
    const spawned = calls("sessions.spawn");
    expect(spawned).toHaveLength(1);
    const opts = spawned[0].args[0] as { env?: Record<string, string>; command: string };
    expect(opts.env).toMatchObject({ PORT: "41235" });
    expect(opts.command).toBe("vite --port $PORT");
    // Persisted with the session, so a reattach replays the same PORT.
    const row = app.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, res.json().sessionId as number))
      .get();
    expect(JSON.parse(row!.env!)).toMatchObject({ PORT: "41235" });
  });

  it("fast-forwards a PR's head branch on the agent", async () => {
    const { projectId } = await ready();
    const { getOrCreateBranchPreview } = await import("../../src/services/branch-preview.js");
    await getOrCreateBranchPreview(app, projectId, "feat/pr", { fastForward: true });
    expect(calls("git.ensureBranch").map((c) => c.args[2])).toEqual([{ fastForward: true }, {}]);
  });

  it("refuses a branch the agent's checkout and origin don't have", async () => {
    const { projectId, create } = await ready();
    agent.scripted["git.ensureBranch"] = () => false;
    refused(await start(projectId, "feat/nowhere"), 404, "unknown_branch");
    expect(create).not.toHaveBeenCalled();
  });

  it("answers an unreachable host as host_unavailable, never as an unknown branch", async () => {
    const { projectId, create } = await ready();
    delete agent.scripted["git.ensureBranch"];
    refused(await start(projectId), 503, "host_unavailable");
    expect(create).not.toHaveBeenCalled();
  });

  it("answers an agent without the routes as host_unsupported, with the update hint", async () => {
    const { projectId, hostId } = await ready();
    agent.scripted["git.ensureBranch"] = rejects(hostId, 404, "Not Found");
    const res = refused(await start(projectId), 409, "host_unsupported");
    expect(res.json().message).toMatch(/update/i);
  });

  it("answers an agent that rejects the request as host_refused, not as a retryable outage", async () => {
    const { projectId, hostId } = await ready();
    agent.scripted["git.ensureBranch"] = rejects(hostId, 400, ROOTS);
    const res = refused(await start(projectId), 409, "host_refused");
    expect(res.json().message).toMatch(/PROJECTS_ROOTS/);
  });

  it("says why the session could not start on the project's host", async () => {
    const { projectId } = await ready({ create: false });
    vi.spyOn(lifecycle, "createSessionRecord").mockResolvedValue({
      ok: false,
      reason: "spawn-failed",
      detail: "cwd does not exist",
    } as never);
    const res = refused(await start(projectId), 502, "start_failed");
    expect(res.json().message).toContain("spawn-failed: cwd does not exist");
  });

  it("works for a remote project whose cwd is stored as ~/…", async () => {
    const { projectId, hostId, create } = await ready();
    app.db.update(projects).set({ cwd: "~/code/repo" }).where(eq(projects.id, projectId)).run();
    const agentPath = `/home/agent/code/repo/.mullion-worktrees/${path.basename(
      dockPreviewWorktreePath("~/code/repo", "feat/x"),
    )}`;
    // A live session the agent recorded at its own expanded path refuses ...
    const live = dockSession(projectId, agentPath, hostId);
    livenessAll("alive");
    expect((await start(projectId)).json()).toMatchObject({ code: "worktree_busy" });
    expect(create).not.toHaveBeenCalled();
    // ... and once it is gone the preview starts, the agent naming the path.
    app.db.update(sessions).set({ status: "killed" }).where(eq(sessions.id, live.id)).run();
    const res = await start(projectId);
    expect(res.statusCode).toBe(201);
    expect(calls("git.clearStalePreviewWorktree").at(-1)!.args[0]).toBe("~/code/repo");
  });

  it("answers an agent rejecting the dock read (cwd outside its roots) as host_refused", async () => {
    const { projectId, hostId } = await ready();
    agent.scripted["config.dock"] = rejects(hostId, 400, ROOTS);
    refused(await start(projectId), 409, "host_refused");
    expect(calls("git.ensureBranch")).toHaveLength(0);
  });

  /** A live session at `sessionCwd` on the host, for a project whose cwd is `projectCwd`. */
  async function occupied(projectCwd: string, sessionCwd: string) {
    const { projectId, hostId } = await ready();
    app.db.update(projects).set({ cwd: projectCwd }).where(eq(projects.id, projectId)).run();
    dockSession(projectId, sessionCwd, hostId);
    livenessAll("alive");
    return (await start(projectId)).json() as { code?: string; branch?: string };
  }
  const nameOf = (branch: string) => path.basename(dockPreviewWorktreePath("/x", branch));

  const wtIn = (root: string) => `${root}.mullion-worktrees${root.at(-1)}${nameOf("feat/x")}`;
  for (const [title, projectCwd, busy, free] of [
    [
      "treats a session in the home directory's preview worktree as an occupant of a bare ~ project",
      "~",
      wtIn("/home/agent/"),
    ],
    [
      "matches a Windows checkout's preview worktree by win32 rules, and not another checkout's",
      "C:\\work\\proj",
      wtIn("c:\\Work\\proj\\"),
      wtIn("D:\\other\\"),
    ],
    [
      "matches a UNC checkout's preview worktree by win32 rules",
      "\\\\srv\\share\\proj",
      wtIn("\\\\srv\\share\\proj\\"),
      wtIn("\\\\srv\\share\\other\\"),
    ],
  ])
    it(title, async () => {
      expect(await occupied(projectCwd, busy)).toMatchObject({ code: "worktree_busy" });
      if (free) expect(await occupied(projectCwd, free)).toMatchObject({ branch: "feat/x" });
    });

  describe("GET /api/projects/:id/dock/controls on an agent host", () => {
    const list = (projectId: number) =>
      app.inject({ method: "GET", url: `/api/projects/${projectId}/dock/controls` });

    it("lists the agent's configured controls", async () => {
      const { projectId } = await ready({ create: false });
      const res = await list(projectId);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([
        expect.objectContaining({ id: "web", command: "vite --port $PORT", running: null }),
      ]);
    });

    it("keeps an outage a 503, but tells a rejecting or outdated agent apart", async () => {
      const { projectId, hostId } = await ready({ create: false });
      delete agent.scripted["config.dock"];
      const down = await list(projectId);
      expect(down.statusCode).toBe(503);
      expect(down.json().message).toMatch(/is unreachable/);

      agent.scripted["config.dock"] = rejects(hostId, 400, ROOTS);
      const rejected = refused(await list(projectId), 409, "host_refused");
      expect(rejected.json().message).toMatch(/PROJECTS_ROOTS/);

      agent.scripted["config.dock"] = rejects(hostId, 404, "Not Found");
      const old = refused(await list(projectId), 409, "host_unsupported");
      expect(old.json().updateHint).toBeTruthy();
    });
  });

  it("does not hand two concurrent creates on one host the same port", async () => {
    const { projectId } = await ready();
    // The agent's allocator: the lowest of two ports not in `taken`, answered
    // after a delay, as a round trip would.
    agent.scripted["config.allocatePreviewPort"] = async (taken: unknown) => {
      await new Promise((r) => setTimeout(r, 20));
      return [43000, 43001].find((p) => !(taken as Set<number>).has(p)) ?? null;
    };
    const [a, b] = await Promise.all([start(projectId, "feat/a"), start(projectId, "feat/b")]);
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    expect(new Set([a.json().upstreamPort, b.json().upstreamPort])).toEqual(
      new Set([43000, 43001]),
    );
  });

  it("answers an unreadable dock config as host_unavailable", async () => {
    const { projectId } = await ready();
    delete agent.scripted["config.dock"];
    refused(await start(projectId), 503, "host_unavailable");
    expect(calls("git.ensureBranch")).toHaveLength(0);
  });

  it("refuses when the agent has no free port, or can't be asked for one", async () => {
    const { projectId, create } = await ready();
    agent.scripted["config.allocatePreviewPort"] = () => null;
    expect((await start(projectId)).json()).toMatchObject({ code: "start_failed" });
    delete agent.scripted["config.allocatePreviewPort"];
    expect((await start(projectId)).json()).toMatchObject({ code: "host_unavailable" });
    expect(create).not.toHaveBeenCalled();
  });

  describe("a leftover preview worktree on the agent", () => {
    it("is cleared there and its browsers released when no live session runs in it", async () => {
      const { projectId, hostId } = await ready();
      const wt = dockPreviewWorktreePath(REMOTE_CWD, "feat/x");
      dockSession(projectId, wt, hostId);
      livenessAll("dead");
      const release = vi.spyOn(sessionBrowsers, "closeCheckoutBrowsers").mockResolvedValue();
      agent.scripted["git.clearStalePreviewWorktree"] = () => ({
        outcome: "removed",
        worktreePath: wt,
      });
      const lifecycleWorktree = await import("../../src/services/git-worktree.js");
      // A dead session's tracked entry for the path goes too.
      const deadTracked = dockSession(projectId, wt, hostId, "exited");
      lifecycleWorktree.trackPreviewWorktree(deadTracked.id, {
        worktreePath: wt,
        branch: "feat/x",
        worktreeRefresh: false,
        parentCwd: REMOTE_CWD,
        projectId,
      } as never);
      expect((await start(projectId)).statusCode).toBe(201);
      expect(release.mock.calls.map((c) => c.slice(1))).toEqual([[projectId, hostId, wt]]);
      expect(lifecycleWorktree.getPreviewWorktree(deadTracked.id)).toBeUndefined();
    });

    it("is refused, and not touched, while a live session runs in it", async () => {
      const { projectId, hostId, create } = await ready();
      const wt = dockPreviewWorktreePath(REMOTE_CWD, "feat/x");
      dockSession(projectId, wt, hostId);
      livenessAll("alive");
      refused(await start(projectId), 409, "worktree_busy");
      expect(calls("git.clearStalePreviewWorktree")).toHaveLength(0);
      expect(create).not.toHaveBeenCalled();
    });

    it("is refused while a live session of ANOTHER project row on this checkout runs in it", async () => {
      const { projectId, hostId, create } = await ready();
      const [twin] = app.db
        .insert(projects)
        .values({ name: `twin-${projectId}`, cwd: REMOTE_CWD, hostId })
        .returning()
        .all();
      const wt = dockPreviewWorktreePath(REMOTE_CWD, "feat/x");
      dockSession(twin.id, wt);
      livenessAll("alive");
      expect((await start(projectId)).json()).toMatchObject({ code: "worktree_busy" });
      expect(calls("git.clearStalePreviewWorktree")).toHaveLength(0);
      expect(create).not.toHaveBeenCalled();
    });

    it("is refused when the agent could not remove it", async () => {
      const { projectId, create } = await ready();
      agent.scripted["git.clearStalePreviewWorktree"] = () => ({ outcome: "not-removed" });
      const res = await start(projectId);
      expect(res.json()).toMatchObject({ code: "worktree_busy" });
      expect(create).not.toHaveBeenCalled();
    });

    it("maps the agent's invalid-path outcome (a 200) to an invalid branch", async () => {
      const { projectId } = await ready();
      agent.scripted["git.clearStalePreviewWorktree"] = () => ({ outcome: "invalid-path" });
      refused(await start(projectId), 400, "invalid_branch");
    });
  });

  it("binds the preview row to the remote session and port", async () => {
    const { projectId, hostId } = await ready({ port: 42000 });
    const res = await start(projectId, "feat/bound");
    const [row] = app.db.select().from(previews).where(eq(previews.slug, res.json().slug)).all();
    expect(row.upstreamPort).toBe(42000);
    const [bound] = app.db.select().from(sessions).where(eq(sessions.id, row.sessionId!)).all();
    expect(bound.hostId).toBe(hostId);
  });

  it("gives a preview control started directly a port beside the running branch preview", async () => {
    const { projectId, hostId } = await remoteProject();
    const row = upsertBranchPreview(app, projectId, "feat/x");
    const owner = app.db
      .insert(sessions)
      .values({ projectId, command: "vite", kind: "dock", hostId, status: "active" })
      .returning()
      .get();
    bindBranchPreview(app, row.slug, { sessionId: owner.id, upstreamPort: 41111 });
    scriptAgent(41222);
    agent.scripted["config.dock"] = () => [
      { id: "web", title: "Web", command: "vite", preview: true },
    ];
    agent.scripted["sessions.spawn"] = () => ({});
    const start = () =>
      POST(app, "/api/sessions", {
        projectId,
        command: "vite",
        kind: "dock",
        dockControlId: "web",
      });

    const first = await start();
    expect(first.statusCode).toBe(201);
    // Allocated on the project's host, outside the branch preview's port.
    const takenBy = () =>
      agent.calls.filter((c) => c.method === "config.allocatePreviewPort").at(-1)!.args[0];
    expect([...(takenBy() as Iterable<number>)]).toContain(41111);
    const stored = app.db.select().from(sessions).where(eq(sessions.id, first.json().id)).get()!;
    expect(JSON.parse(stored.env!)).toMatchObject({ PORT: "41222" });

    // The next allocation also avoids the port that direct start holds.
    scriptAgent(41333);
    await getOrCreateBranchPreview(app, projectId, "feat/y").catch(() => undefined);
    expect([...(takenBy() as Iterable<number>)]).toContain(41222);
  });
});
