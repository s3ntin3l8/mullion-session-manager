import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";
import type { SessionBackend } from "../../src/services/session-backend.js";
import { seedHostResponse } from "../helpers/hosts.js";

// The per-task host choice (`tasks.hostOverride`, Task Details → Host):
// through the claim, the PATCH route, the placement preview and host
// deletion. Same fakes as task-claim-capability.test.ts.
vi.mock("node-pty", () => ({
  spawn: vi.fn(() => ({
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn((command: string, args?: readonly string[], options?: object) => {
      if (command === "git") return actual.spawn(command, args, options);
      const ee = new EventEmitter() as EventEmitter & { stdout?: EventEmitter };
      setImmediate(() => {
        ee.emit("exit", 0);
        ee.stdout = new EventEmitter();
        setImmediate(() => ee.emit("close", 0));
      });
      return ee;
    }),
  };
});

vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { claimTask } = await import("../../src/services/task-claim.js");
const { dispatchClaimedTask } = await import("../../src/services/task-claim-dispatch.js");
const { tasks, projects, sessions } = await import("../../src/db/schema.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const hostGitModule = await import("../../src/services/host-git.js");

const tmpDb = path.join(os.tmpdir(), `task-host-override-test-${process.pid}.db`);
const MAC_CWD = "/Users/me/proj";
const LINUX_CWD = "/srv/proj";
const NO_CAPS = { capabilities: [], clis: null, mullionVersion: null };

describe("a task's host choice (hostOverride)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MAX_CONCURRENT = "1000";
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function addHost(
    app: Awaited<ReturnType<typeof buildApp>>,
    name: string,
    platform: string,
    loadAverage1m: number,
  ) {
    const res = await seedHostResponse(app, { name, baseUrl: "http://127.0.0.1:1", token: "t" });
    const hostId = res.json().id as string;
    app.hostHeartbeatTracker?.recordSuccess(hostId);
    app.hostCapacityTracker?.record(hostId, {
      platform,
      logicalCores: 8,
      loadAverage1m,
      memory: { totalBytes: 1000, freeBytes: 500 },
      sessions: { tracked: 0, alive: 0 },
    });
    return hostId;
  }

  // A project that lives on an idle Linux box and a busier Mac; neither the
  // local host nor the Linux box has Xcode, the Mac does.
  async function setup(
    name: string,
    body: string,
    opts: { placement?: "auto" | "pinned"; hostOverride?: (mac: string) => string | null } = {},
  ) {
    const macCapabilities: string[] = [];
    const app = await buildApp();
    const mac = await addHost(app, `${name}-mac`, "darwin", 3);
    const linux = await addHost(app, `${name}-linux`, "linux", 0);
    const [project] = app.db
      .insert(projects)
      .values({
        name,
        cwd: "/srv/local-proj",
        hostId: "local",
        placement: opts.placement ?? "auto",
        hostCwds: JSON.stringify({ [linux]: LINUX_CWD, [mac]: MAC_CWD }),
      })
      .returning()
      .all();
    app.hostAgentTracker?.record("local", NO_CAPS);
    app.hostAgentTracker?.record(linux, NO_CAPS);
    app.hostAgentTracker?.record(mac, { ...NO_CAPS, capabilities: macCapabilities });
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId: project.id,
        issueNumber: 1000 + Math.floor(Math.random() * 9000),
        title: "t",
        body,
        status: "ready",
      })
      .returning()
      .all();
    const override = opts.hostOverride?.(mac) ?? null;
    if (override !== null) {
      app.db.update(tasks).set({ hostOverride: override }).where(eq(tasks.id, task.id)).run();
    }
    const fakeBackend = {
      spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
      createWorktree: vi.fn(async (baseCwd: string) => ({
        created: true,
        path: `${baseCwd}/.mullion-worktrees/mullion-task-x`,
        branch: "x",
      })),
      stashSeed: vi.fn().mockResolvedValue(undefined),
      terminate: vi.fn().mockResolvedValue(undefined),
      removeWorktree: vi.fn().mockResolvedValue(false),
      resolveSessionsDir: vi.fn().mockResolvedValue("/remote/sessions"),
      clearOrphanedTaskWorktree: vi.fn().mockResolvedValue({ cleared: true }),
      removeWorktreeIfClean: vi.fn().mockResolvedValue({ removed: false, reason: "not-a-repo" }),
      deleteBranch: vi.fn().mockResolvedValue({ deleted: false, reason: "no-such-branch" }),
      resumeTaskWorktree: vi.fn().mockResolvedValue(null),
      checkoutBranchWorktree: vi.fn().mockResolvedValue(null),
      readTaskCommitTitle: vi.fn().mockResolvedValue(null),
    } as unknown as SessionBackend;
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(fakeBackend);
    vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
      ok: true,
      value: { baseRef: "origin/main", sha: "deadbeefcafe" },
    });
    return { app, mac, linux, task: { ...task, hostOverride: override }, fakeBackend, project };
  }

  async function claimAndDispatch(app: Awaited<ReturnType<typeof buildApp>>, taskId: number) {
    const enqueued = await claimTask(app, taskId);
    if (!enqueued.ok) return enqueued;
    return dispatchClaimedTask(app, taskId);
  }

  function getTask(app: Awaited<ReturnType<typeof buildApp>>, taskId: number) {
    const [row] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
    return row;
  }

  async function sessionOf(app: Awaited<ReturnType<typeof buildApp>>, taskId: number) {
    const row = getTask(app, taskId);
    const [session] = app.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, row.sessionId as number))
      .all();
    return session;
  }

  describe("the claim", () => {
    it("lands the task on the chosen host, not the idle one auto placement would pick", async () => {
      const { app, mac, task } = await setup("ov-claim", "Build it.", {
        hostOverride: (m) => m,
      });
      try {
        const outcome = await claimAndDispatch(app, task.id);

        expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true });
        const session = await sessionOf(app, task.id);
        expect(session?.hostId).toBe(mac);
        expect(session?.placementReason).toContain("at the task's host choice");
        expect(getTask(app, task.id).placementRequirement).toBe(JSON.stringify({ hostId: mac }));
      } finally {
        await app.close();
      }
    });

    it("replaces the issue's Host: line but keeps its Platform: line, naming both in a refusal", async () => {
      const { app, linux, task, fakeBackend } = await setup(
        "ov-conflict",
        "Platform: darwin\nHost: x",
        {
          hostOverride: () => null,
        },
      );
      try {
        app.db.update(tasks).set({ hostOverride: linux }).where(eq(tasks.id, task.id)).run();

        const outcome = await claimAndDispatch(app, task.id);

        expect(outcome).toMatchObject({ ok: false, reason: "placement-refused" });
        const row = getTask(app, task.id);
        expect(JSON.parse(row.placementRequirement ?? "null")).toEqual({
          platform: "darwin",
          hostId: linux,
        });
        expect(row.failureReason).toContain("the host chosen in its Details panel");
        expect(row.failureReason).toContain("`Platform:`");
        expect(row.failureReason).not.toContain("`Host:`");
        expect(fakeBackend.createWorktree).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });
  });

  describe("PATCH /api/tasks/:id", () => {
    it("sets and clears the host choice", async () => {
      const { app, mac, task } = await setup("ov-patch", "Build it.");
      try {
        const set = await app.inject({
          method: "PATCH",
          url: `/api/tasks/${task.id}`,
          payload: { hostOverride: mac },
        });
        expect(set.statusCode, set.body).toBe(200);
        expect(set.json().hostOverride).toBe(mac);

        const cleared = await app.inject({
          method: "PATCH",
          url: `/api/tasks/${task.id}`,
          payload: { hostOverride: null },
        });
        expect(cleared.statusCode).toBe(200);
        expect(getTask(app, task.id).hostOverride).toBeNull();
      } finally {
        await app.close();
      }
    });

    it("refuses a host that does not exist", async () => {
      const { app, task } = await setup("ov-unknown", "Build it.");
      try {
        const res = await app.inject({
          method: "PATCH",
          url: `/api/tasks/${task.id}`,
          payload: { hostOverride: "no-such-host" },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().message).toContain("Unknown host");
      } finally {
        await app.close();
      }
    });

    it("refuses a host for a failed task whose retry resumes its branch, but lets it clear", async () => {
      const { app, mac, task } = await setup("ov-failed-branch", "Build it.");
      try {
        app.db
          .update(tasks)
          .set({ status: "failed", branchName: "mullion/task-1-x" })
          .where(eq(tasks.id, task.id))
          .run();
        const res = await app.inject({
          method: "PATCH",
          url: `/api/tasks/${task.id}`,
          payload: { hostOverride: mac },
        });
        expect(res.statusCode).toBe(409);
        expect(res.json().message).toContain("resumes its branch");

        const cleared = await app.inject({
          method: "PATCH",
          url: `/api/tasks/${task.id}`,
          payload: { hostOverride: null },
        });
        expect(cleared.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    });

    it("allows a host for a failed task with no branch (refused at placement)", async () => {
      const { app, mac, task } = await setup("ov-failed-nobranch", "Build it.");
      try {
        app.db.update(tasks).set({ status: "failed" }).where(eq(tasks.id, task.id)).run();
        const res = await app.inject({
          method: "PATCH",
          url: `/api/tasks/${task.id}`,
          payload: { hostOverride: mac },
        });
        expect(res.statusCode, res.body).toBe(200);
      } finally {
        await app.close();
      }
    });

    it("refuses once a worker has claimed the task", async () => {
      const { app, mac, task } = await setup("ov-locked", "Build it.");
      try {
        app.db.update(tasks).set({ status: "in_progress" }).where(eq(tasks.id, task.id)).run();
        const res = await app.inject({
          method: "PATCH",
          url: `/api/tasks/${task.id}`,
          payload: { hostOverride: mac },
        });
        expect(res.statusCode).toBe(409);
        expect(getTask(app, task.id).hostOverride).toBeNull();
      } finally {
        await app.close();
      }
    });
  });

  describe("GET /api/tasks/:id/placement-preview", () => {
    it("a pinned project answers with its own host", async () => {
      const { app, task } = await setup("ov-prev-pinned", "Build it.", { placement: "pinned" });
      try {
        const res = await app.inject({ url: `/api/tasks/${task.id}/placement-preview` });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json()).toMatchObject({
          hostId: "local",
          source: "project",
          placement: "pinned",
          requirement: null,
        });
      } finally {
        await app.close();
      }
    });

    it("the host choice wins over the project, and says so", async () => {
      const { app, mac, task } = await setup("ov-prev-override", "Build it.", {
        placement: "pinned",
        hostOverride: (m) => m,
      });
      try {
        const res = await app.inject({ url: `/api/tasks/${task.id}/placement-preview` });
        expect(res.json()).toMatchObject({ hostId: mac, source: "override" });
        expect(res.json().reason).toContain("the task's host choice");
      } finally {
        await app.close();
      }
    });

    it("an issue requirement is the source when there is no choice", async () => {
      const { app, mac, task } = await setup("ov-prev-issue", "Platform: darwin");
      try {
        const res = await app.inject({ url: `/api/tasks/${task.id}/placement-preview` });
        expect(res.json()).toMatchObject({ hostId: mac, source: "issue" });
      } finally {
        await app.close();
      }
    });

    function insertWorker(
      app: Awaited<ReturnType<typeof buildApp>>,
      opts: { projectId: number; taskId: number; hostId: string },
    ) {
      const [worker] = app.db
        .insert(sessions)
        .values({
          projectId: opts.projectId,
          // Every worker `createSessionRecord` writes carries the task it runs.
          taskId: opts.taskId,
          hostId: opts.hostId,
          command: "claude",
          cwd: MAC_CWD,
          name: `Task #${opts.taskId} · worker`,
        })
        .returning()
        .all();
      return worker;
    }

    it("a failed task with a branch answers the host its retry resumes on", async () => {
      const { app, mac, task, project } = await setup("ov-prev-retry", "Build it.");
      try {
        // The worker ran on the busy Mac; auto placement would now pick the
        // idle Linux box, so a fresh claim's answer would name the wrong host.
        const worker = insertWorker(app, { projectId: project.id, taskId: task.id, hostId: mac });
        app.db
          .update(tasks)
          .set({ status: "failed", branchName: "mullion/task-1-x", sessionId: worker.id })
          .where(eq(tasks.id, task.id))
          .run();

        const res = await app.inject({ url: `/api/tasks/${task.id}/placement-preview` });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json()).toMatchObject({ hostId: mac, source: "retry" });
        expect(res.json().reason).toContain(`resumes the task's branch on ${mac}`);
      } finally {
        await app.close();
      }
    });

    it("a retry whose worker session was pruned still answers the worker's host", async () => {
      const { app, mac, task, project } = await setup("ov-prev-retry-pruned", "Build it.");
      try {
        // `enqueueRetry` (like a pruned worker session) clears `tasks.sessionId`
        // before the retry is dispatched, so this answer can only come from the
        // worker row the task still points at through `sessions.taskId`.
        insertWorker(app, { projectId: project.id, taskId: task.id, hostId: mac });
        app.db
          .update(tasks)
          .set({ status: "failed", branchName: "mullion/task-1-x", sessionId: null })
          .where(eq(tasks.id, task.id))
          .run();

        const res = await app.inject({ url: `/api/tasks/${task.id}/placement-preview` });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json()).toMatchObject({ hostId: mac, source: "retry" });
      } finally {
        await app.close();
      }
    });

    it("a failed task with no branch still answers a fresh-claim placement", async () => {
      const { app, linux, task } = await setup("ov-prev-failed-nobranch", "Build it.");
      try {
        app.db.update(tasks).set({ status: "failed" }).where(eq(tasks.id, task.id)).run();
        const res = await app.inject({ url: `/api/tasks/${task.id}/placement-preview` });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json()).toMatchObject({ hostId: linux, source: "project", requirement: null });
      } finally {
        await app.close();
      }
    });

    it("a parked chosen host means the claim would wait, with no host", async () => {
      const { app, mac, task } = await setup("ov-prev-parked", "Build it.", {
        hostOverride: (m) => m,
      });
      try {
        const { hosts } = await import("../../src/db/schema.js");
        app.db.update(hosts).set({ drained: true }).where(eq(hosts.id, mac)).run();
        const res = await app.inject({ url: `/api/tasks/${task.id}/placement-preview` });
        expect(res.json()).toMatchObject({ hostId: null, source: "override", wouldWait: true });
      } finally {
        await app.close();
      }
    });

    it("404s for a task that does not exist", async () => {
      const app = await buildApp();
      try {
        const res = await app.inject({ url: `/api/tasks/987654/placement-preview` });
        expect(res.statusCode).toBe(404);
        const bad = await app.inject({ url: `/api/tasks/abc/placement-preview` });
        expect(bad.statusCode).toBe(400);
      } finally {
        await app.close();
      }
    });
  });

  it("deleting the chosen host clears the choice", async () => {
    const { app, mac, task } = await setup("ov-delete", "Build it.", { hostOverride: (m) => m });
    try {
      const { deleteHost } = await import("../../src/services/host-registry.js");
      deleteHost(app, mac, { cascade: true });
      expect(getTask(app, task.id).hostOverride).toBeNull();
    } finally {
      await app.close();
    }
  });
});
