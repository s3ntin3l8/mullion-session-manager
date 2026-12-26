import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import path from "node:path";
import type * as ChildProcess from "node:child_process";
import { eq, ne } from "drizzle-orm";
import { hosts, projects, sessions, sessionUsage, tasks } from "../../src/db/schema.js";
import type * as GithubIntegration from "../../src/services/github-integration.js";
import type * as HostGit from "../../src/services/host-git.js";
import { seedHostResponse } from "../helpers/hosts.js";
import { POST, DELETE, PATCH } from "../helpers/inject.js";
import { fakeSessionBackend } from "../helpers/sessions-routes.js";

// Issue #4628 — a child session never gets more GitHub access than its parent.
// Never lets a real systemd-run fire (#1137).

const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

const github = vi.hoisted(() => ({ failToken: false }));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<typeof GithubIntegration>()),
  getToken: () => "user-token",
  resolveGitHubToken: async (_app: unknown, repo: { repo: string }, scope: string) => {
    if (github.failToken) throw new Error("mint failed");
    return `app:${scope}:${repo.repo}`;
  },
  resolveReviewerSessionReadToken: async (_app: unknown, repo: { repo: string }) =>
    `reviewer:${repo.repo}`,
}));
// Each project's repository is named after its directory.
vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<typeof HostGit>()),
  resolveRepoRef: async (_app: unknown, project: { cwd: string }) => ({
    owner: "o",
    repo: path.basename(project.cwd),
  }),
}));

const { buildApp } = await import("../../src/app.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const { createSessionRecord } = await import("../../src/services/session-lifecycle.js");
const { recoverLocalSessionGithubAuth } = await import("../../src/services/session-github-auth.js");
const { decideSessionGithubRole } = await import("../../src/services/session-github-role.js");
const { attachParamsFromRow } = await import("../../src/services/session-adopt.js");

type Role = "manual" | "worker" | "reviewer";

const expected = (role: Role, repo: string) =>
  ({
    manual: { mode: "manual", token: "user-token" },
    worker: { mode: "task", token: `app:session-work:${repo}` },
    reviewer: { mode: "task", token: `reviewer:${repo}` },
  })[role];

describe("GitHub access of child sessions (issue #4628)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const spawn = vi.fn();

  beforeAll(async () => {
    app = await buildApp();
  });
  afterAll(async () => {
    await app.close();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    spawn.mockReset();
    github.failToken = false;
    app.db.delete(tasks).run();
    app.db.delete(sessions).run();
    app.db.delete(projects).run();
    app.db.delete(hosts).where(ne(hosts.id, "local")).run();
  });

  function fakeBackends() {
    spawn.mockResolvedValue({});
    vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation(() =>
      fakeSessionBackend({ spawn }),
    );
  }

  async function addHost(): Promise<string> {
    const res = await seedHostResponse(app, {
      name: "remote",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const hostId = res.json().id as string;
    app.hostHeartbeatTracker?.recordSuccess(hostId);
    return hostId;
  }

  async function project(cwd: string, hostId?: string): Promise<number> {
    const res = await POST(app, "/api/projects", {
      allowDuplicate: true,
      createDir: hostId === undefined,
      name: cwd.split("/").pop(),
      cwd,
    });
    const id = res.json().id as number;
    if (hostId) app.db.update(projects).set({ hostId }).where(eq(projects.id, id)).run();
    return id;
  }

  /** A parent as its own spawn path leaves it: a worker or reviewer comes from
   * Task Master's call, an ordinary session from the route. */
  async function parentSession(projectId: number, role: Role): Promise<number> {
    if (role === "manual") {
      const res = await POST(app, "/api/sessions", { projectId, command: "bash" });
      expect(res.statusCode).toBe(201);
      return res.json().id as number;
    }
    const [task] = app.db
      .insert(tasks)
      .values({ projectId, issueNumber: 1, title: "t", status: "in_progress" })
      .returning()
      .all();
    const result = await createSessionRecord(app, {
      projectId,
      command: "bash",
      taskId: task.id,
      taskRole: role,
    });
    if (!result.ok) throw new Error(result.reason);
    app.db
      .update(tasks)
      .set(role === "worker" ? { sessionId: result.row.id } : { reviewSessionId: result.row.id })
      .where(eq(tasks.id, task.id))
      .run();
    return result.row.id;
  }

  async function spawnChild(projectId: number, parentSessionId: number): Promise<number> {
    const res = await POST(app, "/api/sessions", {
      projectId,
      command: "bash",
      parentSessionId,
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as number;
  }

  const lastAuth = () => spawn.mock.calls.at(-1)![0].githubAuth;
  const row = (id: number) => app.db.select().from(sessions).where(eq(sessions.id, id)).all()[0];

  const roles: Role[] = ["worker", "reviewer", "manual"];

  describe.each(["local", "remote"])("on the %s host", (where) => {
    it.each(roles)("a child of a %s session gets its parent's access", async (role) => {
      const hostId = where === "remote" ? await addHost() : undefined;
      fakeBackends();
      const projectId = await project("/tmp/gh-own", hostId);
      const parentId = await parentSession(projectId, role);

      const childId = await spawnChild(projectId, parentId);

      expect(lastAuth()).toMatchObject(expected(role, "gh-own"));
      expect(row(childId).githubRole).toBe(role);
    });
  });

  it.each(roles)("a child of a %s session keeps the role after a restart", async (role) => {
    fakeBackends();
    const projectId = await project("/tmp/gh-own");
    const childId = await spawnChild(projectId, await parentSession(projectId, role));

    // The primary restarted: only the database is left.
    const auth = await recoverLocalSessionGithubAuth(app, String(childId));

    expect(auth).toMatchObject(expected(role, "gh-own"));
  });

  it.each(roles)(
    "keeps the %s role when the parent has ended and the task finished",
    async (role) => {
      fakeBackends();
      const projectId = await project("/tmp/gh-own");
      const parentId = await parentSession(projectId, role);
      const childId = await spawnChild(projectId, parentId);

      expect((await DELETE(app, `/api/sessions/${parentId}`)).statusCode).toBeLessThan(300);
      app.db.delete(tasks).run();

      expect(row(childId).parentSessionId).toBeNull();
      const auth = await recoverLocalSessionGithubAuth(app, String(childId));
      expect(auth).toMatchObject(expected(role, "gh-own"));
    },
  );

  it.each(["worker", "reviewer"] as const)(
    "gives a coordinator's %s child in another project that project's token",
    async (role) => {
      fakeBackends();
      const coordinator = await project("/tmp/gh-coordinator");
      const target = await project("/tmp/gh-target");
      await PATCH(app, `/api/projects/${coordinator}`, { allowCrossProjectSpawn: true });

      await spawnChild(target, await parentSession(coordinator, role));

      expect(lastAuth()).toMatchObject(expected(role, "gh-target"));
    },
  );

  it("keeps a restricted child on the task chain when no token can be resolved", async () => {
    fakeBackends();
    const projectId = await project("/tmp/gh-own");
    const parentId = await parentSession(projectId, "worker");
    github.failToken = true;

    await spawnChild(projectId, parentId);

    expect(lastAuth()).toEqual({ mode: "task" });
  });

  it("a child that is restored keeps its role", async () => {
    fakeBackends();
    const projectId = await project("/tmp/gh-own");
    const childId = await spawnChild(projectId, await parentSession(projectId, "worker"));
    app.db
      .update(sessions)
      .set({ status: "exited", interruptedAt: new Date(), parentSessionId: null })
      .where(eq(sessions.id, childId))
      .run();

    const res = await POST(app, `/api/sessions/${childId}/restore`, {});

    expect(res.statusCode).toBe(201);
    expect(row(res.json().id).githubRole).toBe("worker");
    expect(lastAuth()).toMatchObject(expected("worker", "gh-own"));
  });

  it("a relaunch from the row stays on the task chain, except for a manual child", async () => {
    fakeBackends();
    const projectId = await project("/tmp/gh-own");
    const restricted = await spawnChild(projectId, await parentSession(projectId, "reviewer"));
    const manual = await spawnChild(projectId, await parentSession(projectId, "manual"));
    const size = { cols: 80, rows: 24 };
    const [projectRow] = app.db.select().from(projects).all();

    expect(attachParamsFromRow(app, row(restricted), projectRow, size).githubAuthMode).toBe("task");
    expect(attachParamsFromRow(app, row(manual), projectRow, size).githubAuthMode).toBeUndefined();
  });

  describe("rows from before the role was stored", () => {
    it("derives a child's role from its parent, and is strict about an unknown one", async () => {
      fakeBackends();
      const projectId = await project("/tmp/gh-own");
      const parentId = await parentSession(projectId, "worker");
      app.db.update(sessions).set({ githubRole: null }).run();

      expect(decideSessionGithubRole(app, { parentSessionId: parentId })).toBe("worker");
      expect(decideSessionGithubRole(app, { parentSessionId: 999_999 })).toBe("reviewer");
      // A parent chain that loops has no origin either.
      app.db.update(sessions).set({ parentSessionId: parentId, taskId: null }).run();
      app.db.delete(tasks).run();
      expect(decideSessionGithubRole(app, row(parentId))).toBe("reviewer");
    });

    it("uses the usage row once the task has moved on, else the read-only role", async () => {
      fakeBackends();
      const projectId = await project("/tmp/gh-own");
      const id = await parentSession(projectId, "worker");
      app.db.update(sessions).set({ githubRole: null }).run();
      app.db.delete(tasks).run();

      expect(decideSessionGithubRole(app, row(id))).toBe("worker");
      app.db.delete(sessionUsage).run();
      expect(decideSessionGithubRole(app, row(id))).toBe("reviewer");
    });
  });
});
