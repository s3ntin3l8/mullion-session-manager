// Issue #3194 — a retry that re-places onto a matching host when its
// original host is offline.
//
// The scenarios the issue names, driven through the REAL entry points: the
// retry route (`POST /api/tasks/:id/retry`, via app.inject()) and the
// dispatch sweep (dispatchQueuedTasks), so what is tested is what a user
// gets.
//
// The fakes are the ones task-claim-capability.test.ts /
// the host-resolution test at the bottom use: a fake SessionBackend per host, a
// fake heartbeat/capacity reading per host, and the GitHub helpers stubbed
// (the branch-on-origin check is the one thing here that talks to GitHub,
// and it must never be assumed).
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" — see test/helpers/mock-pty.ts's header.
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import type * as ChildProcess from "node:child_process";
import { desc, eq } from "drizzle-orm";
import { seedHostResponse } from "../helpers/hosts.js";
import { fakeSessionBackend, type TestApp } from "../helpers/tasks-routes-harness.js";
import { POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (importOriginal) =>
  mockChildProcessSpawn(await importOriginal<typeof ChildProcess>(), { passthrough: ["git"] }),
);

// Made-up worktree paths: the worktree check (#4379) has its own suites.
vi.mock("../../src/services/host-git.js", async (io) =>
  (await import("../helpers/unchecked-worktree.js")).uncheckedWorktrees(io),
);
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));

const { dispatchQueuedTasks, resetDispatchBackoffForTests, resetDispatchStateForTests } =
  await import("../../src/services/task-dispatch.js");
const { tasks, projects, sessions, hosts } = await import("../../src/db/schema.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const hostGitModule = await import("../../src/services/host-git.js");
const githubIntegrationModule = await import("../../src/services/github-integration.js");
const githubRequestModule = await import("../../src/services/github-request.js");
const projectOriginModule = await import("../../src/services/project-origin.js");
const checkoutMaterializeModule = await import("../../src/services/checkout-materialize.js");
const { GitHubApiError } = await import("../../src/services/github-fetch.js");
const { waitForTaskRunning } = await import("../helpers/retry-task.js");

const MAC_CWD = "/Users/dev/proj";
const LINUX_CWD = "/srv/dev/proj";
const BRANCH = "mullion/task-9001-retry-replaces";

beforeAll(() => {
  process.env.MULLION_TASK_MASTER_ENABLED = "true";
  process.env.MULLION_TASK_MAX_CONCURRENT = "1000";
});

afterAll(() => {
  delete process.env.MULLION_TASK_MASTER_ENABLED;
  delete process.env.MULLION_TASK_MAX_CONCURRENT;
});

afterEach(() => {
  vi.restoreAllMocks();
  resetDispatchBackoffForTests();
  resetDispatchStateForTests();
});

// Every test in this file shares one database file (the repo's pattern), so
// the previous test's rows are cleared first: a task left `claimed` by an
// earlier test would otherwise be picked up by this app's dispatch sweep and
// answered against THIS test's fakes.
function clearTables(app: TestApp) {
  for (const table of [sessions, tasks, projects, hosts]) app.db.delete(table).run();
}

function latestSession(app: TestApp, taskId: number) {
  return app.db
    .select()
    .from(sessions)
    .where(eq(sessions.taskId, taskId))
    .orderBy(desc(sessions.id))
    .all()[0];
}

describe("a retry that re-places onto a matching host (#3194)", () => {
  async function addHost(
    app: TestApp,
    name: string,
    platform: string,
    opts: { online?: boolean } = {},
  ) {
    const res = await seedHostResponse(app, { name, baseUrl: "http://127.0.0.1:1", token: "t" });
    const hostId = res.json().id as string;
    app.db.update(hosts).set({ platform }).where(eq(hosts.id, hostId)).run();
    if (opts.online !== false) {
      app.hostHeartbeatTracker?.recordSuccess(hostId);
      app.hostCapacityTracker?.record(hostId, {
        platform,
        logicalCores: 8,
        loadAverage1m: 1,
        memory: { totalBytes: 1000, freeBytes: 500 },
        sessions: { tracked: 0, alive: 0 },
      });
    } else {
      // The host has missed its pings: it reads as offline.
      app.hostHeartbeatTracker?.markOffline(hostId);
    }
    return hostId;
  }

  /**
   * A project on the LINUX host, mapped on both remote hosts, with a failed
   * task whose worker ran on the Mac (the host that holds the preserved
   * branch).
   */
  async function setup(
    name: string,
    opts: {
      body?: string;
      originalOnline?: boolean;
      replacementOnline?: boolean;
      branchOnOrigin?: boolean;
      replacementPlatform?: string;
      /**
       * The replacement host has NO checkout of the project yet, so the retry
       * has to clone one there first (the `needsCheckout` placement). The
       * project then lives on the ORIGINAL worker host — the one that holds
       * the preserved branch — and the replacement is not mapped.
       */
      replacementNeedsCheckout?: boolean;
    } = {},
  ) {
    const app = (await buildTestApp()) as TestApp;
    clearTables(app);
    const mac = await addHost(app, `${name}-mac`, "darwin", {
      online: opts.originalOnline !== false,
    });
    const linux = await addHost(app, `${name}-linux`, opts.replacementPlatform ?? "linux", {
      online: opts.replacementOnline !== false,
    });
    const needsCheckout = opts.replacementNeedsCheckout === true;
    const [project] = app.db
      .insert(projects)
      .values({
        name,
        cwd: needsCheckout ? MAC_CWD : LINUX_CWD,
        hostId: needsCheckout ? mac : linux,
        placement: "auto",
        hostCwds: JSON.stringify(
          needsCheckout ? { [mac]: MAC_CWD } : { [mac]: MAC_CWD, [linux]: LINUX_CWD },
        ),
      })
      .returning()
      .all();
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId: project.id,
        title: "retry replaces",
        body: opts.body ?? null,
        status: "failed",
        branchName: BRANCH,
        worktreePath: `${MAC_CWD}/.mullion-worktrees/mullion-task-9001-retry-replaces`,
        failureReason: "budget exceeded",
      })
      .returning()
      .all();
    // The worker session that ran on the Mac — the host the preserved
    // branch lives on.
    const [worker] = app.db
      .insert(sessions)
      .values({
        projectId: project.id,
        taskId: task.id,
        name: `Task #${task.id} · worker`,
        command: "claude",
        hostId: mac,
        status: "exited",
      })
      .returning()
      .all();
    app.db.update(tasks).set({ sessionId: worker.id }).where(eq(tasks.id, task.id)).run();

    const spawn = () => vi.fn().mockResolvedValue({ initialPromptApplied: true });
    const macBackend = fakeSessionBackend({
      spawn: spawn(),
      resumeTaskWorktree: vi.fn().mockResolvedValue({
        path: `${MAC_CWD}/.mullion-worktrees/mullion-task-9001-retry-replaces`,
        branch: BRANCH,
      }),
    });
    const linuxBackend = fakeSessionBackend({
      spawn: spawn(),
      resumeTaskWorktree: vi.fn().mockResolvedValue({
        path: `${LINUX_CWD}/.mullion-worktrees/mullion-task-9001-retry-replaces`,
        branch: BRANCH,
      }),
    });
    vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation((_app, hostId) =>
      hostId === mac ? macBackend : linuxBackend,
    );
    // The GitHub side of the "is the branch on origin?" check. It is the one
    // thing that must never be assumed, so it is stubbed EXPLICITLY in every
    // test: "on origin" resolves, "not on origin" is GitHub's 404.
    vi.spyOn(hostGitModule, "resolveRepoRef").mockResolvedValue({ owner: "o", repo: "r" });
    vi.spyOn(githubIntegrationModule, "resolveGitHubToken").mockResolvedValue("tok");
    vi.spyOn(githubRequestModule, "githubRequest").mockImplementation(async () => {
      if (opts.branchOnOrigin === false) {
        throw new GitHubApiError("Not Found", 404);
      }
      return { ref: `refs/heads/${BRANCH}` } as never;
    });
    if (needsCheckout) {
      // A GIT project — that is what makes a host WITHOUT a checkout of it
      // cloneable at all (the `needsCheckout` placement). The origin is
      // stubbed here, never assumed, exactly like the GitHub helpers above.
      vi.spyOn(projectOriginModule, "cachedProjectOrigin").mockReturnValue("github.com/o/r");
    }

    return { app, mac, linux, task, macBackend, linuxBackend };
  }

  type TaskRow = typeof tasks.$inferSelect;

  function getTask(app: TestApp, taskId: number) {
    const [row] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
    return row;
  }

  // The wait has been running for more than 6 hours.
  function ageWait(app: TestApp, taskId: number) {
    app.db
      .update(tasks)
      .set({ dispatchFailingSince: new Date(Date.now() - 7 * 60 * 60 * 1000) })
      .where(eq(tasks.id, taskId))
      .run();
  }

  // The clone of the project onto the replacement host fails.
  function failMaterialize() {
    vi.spyOn(checkoutMaterializeModule, "startMaterialize").mockReturnValue({
      projectId: 0,
      hostId: "",
      state: "cloning",
      startedAt: Date.now(),
    });
    vi.spyOn(checkoutMaterializeModule, "takeFailedMaterialize").mockReturnValue({
      projectId: 0,
      hostId: "",
      state: "failed",
      reason: "failed",
      detail: "could not reach the host (unreachable)",
      startedAt: Date.now(),
      finishedAt: Date.now(),
    });
  }

  /** Retries the task, then waits until `check` passes on its row. */
  async function retryUntil(app: TestApp, taskId: number, check: (row: TaskRow) => void) {
    await retryTask(app, taskId);
    await vi.waitFor(() => check(getTask(app, taskId)));
  }

  async function retryTask(app: TestApp, taskId: number) {
    const res = await POST(app, `/api/tasks/${taskId}/retry`);
    expect(res.statusCode).toBe(202);
    return res;
  }

  it("resumes on the original host while it is online", async () => {
    const { app, mac, task, macBackend, linuxBackend } = await setup("retry-original");
    await retryUntil(app, task.id, (row) => expect(row.status).toBe("in_progress"));

    expect(macBackend.resumeTaskWorktree).toHaveBeenCalledWith(MAC_CWD, BRANCH);
    expect(linuxBackend.resumeTaskWorktree).not.toHaveBeenCalled();
    expect(latestSession(app, task.id)?.hostId).toBe(mac);
  });

  it("re-places onto a second eligible host when the original is offline and the branch is on origin", async () => {
    const { app, linux, task, macBackend, linuxBackend } = await setup("retry-replace", {
      originalOnline: false,
      branchOnOrigin: true,
    });
    await retryUntil(app, task.id, (row) => expect(row.status).toBe("in_progress"));

    // The original host is never asked to resume — it is offline.
    expect(macBackend.resumeTaskWorktree).not.toHaveBeenCalled();
    // The replacement checks the branch out FROM ORIGIN.
    expect(linuxBackend.resumeTaskWorktree).toHaveBeenCalledWith(LINUX_CWD, BRANCH, {
      fromOrigin: true,
      unsigned: true,
    });
    const row = getTask(app, task.id);
    // The task's worktree now lives on the new host.
    expect(row.worktreePath).toBe(
      `${LINUX_CWD}/.mullion-worktrees/mullion-task-9001-retry-replaces`,
    );
    expect(row.retryHostId).toBeNull();
    expect(latestSession(app, task.id)?.hostId).toBe(linux);
  });

  it("keeps the preserved branch when the replacement's checkout could not be prepared", async () => {
    const { app, task } = await setup("retry-replace-checkout", {
      originalOnline: false,
      branchOnOrigin: true,
      // The replacement host has no checkout of the project yet: the retry
      // has to clone one there before it can resume the branch from origin.
      replacementNeedsCheckout: true,
    });
    // The clone on the replacement host fails.
    failMaterialize();

    await retryUntil(app, task.id, (row) =>
      expect(row.failureReason).toContain("could not prepare a checkout"),
    );

    const row = getTask(app, task.id);
    // The clone failed, but the retry is NOT failed: it stays queued and the
    // next sweep tries the clone again (the reason is on the card).
    expect(row.status).toBe("claimed");
    expect(row.resumeQueued).toBe(true);
    expect(row.failureReason).toContain("could not prepare a checkout");
    // The PRESERVED branch survives the failure — a later Retry resumes it
    // instead of cutting a brand-new one.
    expect(row.branchName).toBe(BRANCH);
    expect(row.worktreePath).toBe(`${MAC_CWD}/.mullion-worktrees/mullion-task-9001-retry-replaces`);
    // The retry is not waiting for a HOST: nothing is stranded on the
    // original one (the branch is on origin), so the card offers no "Start
    // fresh" and this wait keeps the 6-hour give-up.
    expect(row.retryHostId).toBeNull();
    expect(row.retryStrandedOnHost).toBe(false);
  });

  it("gives up a re-placed retry whose checkout could not be prepared after 6 hours", async () => {
    const { app, task } = await setup("retry-replace-checkout-give-up", {
      originalOnline: false,
      branchOnOrigin: true,
      replacementNeedsCheckout: true,
    });
    failMaterialize();

    await retryUntil(app, task.id, (row) =>
      expect(row.failureReason).toContain("could not prepare a checkout"),
    );

    // The wait has been running for more than 6 hours. The failed clone
    // attempt must NOT restart that clock — otherwise the retry would
    // re-clone forever and never be given up on.
    ageWait(app, task.id);
    // The dispatch backoff is process-local and spaces the clone attempts
    // out (five minutes and up); the give-up is what this test is about, so
    // it is reset to reach it.
    resetDispatchBackoffForTests();

    await dispatchQueuedTasks(app);

    const row = getTask(app, task.id);
    expect(row.status).toBe("failed");
    expect(row.failureReason).toContain("gave up after 6h");
    // The preserved branch is kept: a later Retry resumes that branch
    // instead of cutting a brand-new one.
    expect(row.branchName).toBe(BRANCH);
  });

  it("waits with a reason when the original host is offline and the branch is not on origin", async () => {
    const { app, mac, task, macBackend, linuxBackend } = await setup("retry-not-on-origin", {
      originalOnline: false,
      branchOnOrigin: false,
    });
    await retryUntil(app, task.id, (row) => expect(row.retryHostId).toBe(mac));

    const row = getTask(app, task.id);
    expect(row.status).toBe("claimed");
    expect(row.failureReason).toContain("not on origin");
    expect(row.failureReason).toContain(mac);
    // The host is OFFLINE, and the reason says so — a parked host is a
    // different thing with a different fix.
    expect(row.failureReason).toContain("offline");
    expect(macBackend.resumeTaskWorktree).not.toHaveBeenCalled();
    expect(linuxBackend.resumeTaskWorktree).not.toHaveBeenCalled();
    expect(row.sessionId).toBeNull();
  });

  it("waits when no other host is eligible either", async () => {
    const { app, mac, task } = await setup("retry-no-host", {
      originalOnline: false,
      replacementOnline: false,
      branchOnOrigin: true,
    });
    await retryUntil(app, task.id, (row) => expect(row.failureReason).toContain("no other host"));

    const row = getTask(app, task.id);
    expect(row.status).toBe("claimed");
    expect(row.failureReason).toContain("no other host");
    // The reason names the host the retry is waiting for.
    expect(row.failureReason).toContain(mac);
    // The branch IS on origin, so nothing is stranded on the original host:
    // this wait is not exempt from the 6-hour give-up (it frees the task
    // slot, and the work is safe on origin). The wait host is still
    // recorded, though — the retry waits for THAT host, and "Start fresh"
    // is offered against it.
    expect(row.retryHostId).toBe(mac);
    expect(row.retryStrandedOnHost).toBe(false);
  });

  it("gives up an on-origin retry wait after 6 hours, keeping the preserved branch", async () => {
    const { app, task } = await setup("retry-on-origin-give-up", {
      originalOnline: false,
      replacementOnline: false,
      branchOnOrigin: true,
    });
    await retryUntil(app, task.id, (row) => expect(row.failureReason).toContain("no other host"));
    // The wait has been running for more than 6 hours.
    ageWait(app, task.id);

    await dispatchQueuedTasks(app);

    const row = getTask(app, task.id);
    expect(row.status).toBe("failed");
    expect(row.failureReason).toContain("gave up after 6h");
    // The retry's branch is the PRESERVED one: a later Retry resumes it
    // instead of cutting a brand-new branch.
    expect(row.branchName).toBe(BRANCH);
  });

  it("never re-places a Platform: task onto a host of another platform", async () => {
    const { app, mac, task, linuxBackend } = await setup("retry-platform", {
      body: "Platform: darwin",
      originalOnline: false,
      branchOnOrigin: true,
    });
    await retryUntil(app, task.id, (row) => expect(row.failureReason).toContain("no other host"));

    const row = getTask(app, task.id);
    expect(row.status).toBe("claimed");
    // The only other host is a Linux box: a darwin task must not land on it.
    expect(linuxBackend.resumeTaskWorktree).not.toHaveBeenCalled();
    expect(row.worktreePath).toBe(`${MAC_CWD}/.mullion-worktrees/mullion-task-9001-retry-replaces`);
    // The branch is on origin, so the wait is not stranded on the Mac: it
    // keeps the 6-hour give-up. The wait host is still recorded — the
    // retry waits for the Mac, and "Start fresh" is offered against it.
    expect(row.retryHostId).toBe(mac);
    expect(row.retryStrandedOnHost).toBe(false);
    // The reason names the host the retry is waiting for.
    expect(row.failureReason).toContain(mac);
  });

  it("keeps a waiting retry queued past the 6h give-up", async () => {
    const { app, mac, task } = await setup("retry-give-up", {
      originalOnline: false,
      branchOnOrigin: false,
    });
    await retryUntil(app, task.id, (row) => expect(row.retryHostId).toBe(mac));
    // The wait has been running for more than 6 hours.
    ageWait(app, task.id);

    await dispatchQueuedTasks(app);

    const row = getTask(app, task.id);
    // The branch is on that host — failing the task would free nothing.
    expect(row.status).toBe("claimed");
    expect(row.retryHostId).toBe(mac);
    expect(row.failureReason).toContain("not on origin");
  });

  it("still gives up a FRESH-claim placement wait after 6 hours", async () => {
    const { app, task } = await setup("retry-fresh-give-up", {
      originalOnline: false,
      // The only linux host is offline, so a linux task waits for it.
      replacementOnline: false,
      branchOnOrigin: true,
    });
    // A FRESH claim (not a retry): it waits for a linux host that is
    // offline. That wait has no preserved branch behind it, so failing it
    // after 6h frees something — the 6-hour give-up still applies to it.
    const [fresh] = app.db
      .insert(tasks)
      .values({
        projectId: getTask(app, task.id).projectId,
        title: "fresh claim waits for a host",
        body: "Platform: linux",
        status: "claimed",
        resumeQueued: false,
        dispatchHeld: true,
        dispatchFailingSince: new Date(Date.now() - 7 * 60 * 60 * 1000),
        failureReason:
          "this task requires platform linux, and a matching host is registered but not eligible right now",
      })
      .returning()
      .all();

    await dispatchQueuedTasks(app);

    const row = getTask(app, fresh.id);
    expect(row.status).toBe("failed");
    expect(row.failureReason).toContain("gave up after 6h");
  });

  it("Start fresh abandons the preserved branch and re-queues the task as a new claim", async () => {
    const { app, mac, task } = await setup("retry-start-fresh", {
      originalOnline: false,
      branchOnOrigin: false,
    });
    await retryUntil(app, task.id, (row) => expect(row.retryHostId).toBe(mac));
    // #3807 — the abandoned spell's head is not the fresh claim's start.
    // Leaving it makes a rate-limited turn that added nothing look ahead.
    app.db
      .update(tasks)
      .set({ roundStartHeadSha: "abandoned", lastAutoReturnReason: "review" })
      .where(eq(tasks.id, task.id))
      .run();

    const res = await POST(app, `/api/tasks/${task.id}/start-fresh`);
    expect(res.statusCode).toBe(202);

    const row = getTask(app, task.id);
    expect(row.status).toBe("claimed");
    expect(row.resumeQueued).toBe(false);
    expect(row.retryHostId).toBeNull();
    expect(row.roundStartHeadSha).toBeNull();
    expect(row.lastAutoReturnReason).toBe("review");
    // A NEW claim derives its own branch and worktree path — the preserved
    // branch stays on the host that holds it.
    expect(row.branchName).not.toBeNull();
    expect(row.worktreePath).not.toBe(
      `${MAC_CWD}/.mullion-worktrees/mullion-task-9001-retry-replaces`,
    );
  });

  it("Start fresh works for a wait whose branch origin state could not be confirmed", async () => {
    const { app, mac, task } = await setup("retry-start-fresh-unconfirmed", {
      originalOnline: false,
      branchOnOrigin: false,
    });
    // The origin lookup cannot even be MADE — a local-only repository, a
    // project with no GitHub token. The branch's whereabouts are UNKNOWN,
    // so the retry waits for its original host (the work may be there) and
    // the wait KEEPS the 6-hour give-up: only a CONFIRMED-stranded branch
    // is exempt from it.
    vi.spyOn(hostGitModule, "resolveRepoRef").mockResolvedValue(null);

    await retryUntil(app, task.id, (row) => expect(row.retryHostId).toBe(mac));
    expect(getTask(app, task.id).retryStrandedOnHost).toBe(false);
    expect(getTask(app, task.id).branchName).toBe(BRANCH);

    // "Start fresh" is offered for this wait too — it is exactly the wait
    // that would otherwise never end.
    const res = await POST(app, `/api/tasks/${task.id}/start-fresh`);
    expect(res.statusCode).toBe(202);

    const row = getTask(app, task.id);
    expect(row.status).toBe("claimed");
    expect(row.resumeQueued).toBe(false);
    expect(row.retryHostId).toBeNull();
    expect(row.retryStrandedOnHost).toBe(false);
    // The preserved branch is abandoned — the row moves to a branch of its
    // own, and the old one stays on the host that holds it.
    expect(row.branchName).not.toBeNull();
    expect(row.branchName).not.toBe(BRANCH);
    expect(row.worktreePath).not.toBe(
      `${MAC_CWD}/.mullion-worktrees/mullion-task-9001-retry-replaces`,
    );
  });

  it("Start fresh refuses a task that is not waiting for a host", async () => {
    const { app, task } = await setup("retry-start-fresh-not-waiting", {
      originalOnline: false,
      branchOnOrigin: false,
    });
    // The task has never been retried, so it waits for nobody: there is no
    // preserved branch to abandon, and starting it fresh would throw work
    // away that nobody asked to abandon.
    const res = await POST(app, `/api/tasks/${task.id}/start-fresh`);
    expect(res.statusCode).toBe(409);
  });

  for (const [title, slug, id, status] of [
    ["answers 404 for a task that does not exist", "missing", "999999", 404],
    ["answers 400 for a task id that is not a number", "bad-id", "not-a-number", 400],
  ] as const) {
    it(`Start fresh ${title}`, async () => {
      const { app } = await setup(`retry-start-fresh-${slug}`);
      const res = await POST(app, `/api/tasks/${id}/start-fresh`);
      expect(res.statusCode).toBe(status);
    });
  }

  it("Start fresh is refused while Task Master is disabled", async () => {
    // The flag is read when the app is built, so it has to be off BEFORE the
    // app exists.
    const previous = process.env.MULLION_TASK_MASTER_ENABLED;
    process.env.MULLION_TASK_MASTER_ENABLED = "false";
    try {
      const { app, task } = await setup("retry-start-fresh-disabled", {
        originalOnline: false,
        branchOnOrigin: false,
      });
      // The action starts a session, so it is gated exactly like every other
      // Task Master action.
      const res = await POST(app, `/api/tasks/${task.id}/start-fresh`);
      expect(res.statusCode).toBe(403);
    } finally {
      process.env.MULLION_TASK_MASTER_ENABLED = previous;
    }
  });
});

// Folded in from tasks-retry-host.test.ts (#3734).
describe("POST /api/tasks/:id/retry worker host resolution (#3192)", () => {
  it("resumes on the worker's remote host (with its host_cwds path) rather than the project's local host", async () => {
    const REMOTE_CWD = "/Users/dev/remote-repo";
    const BRANCH = "mullion/task-3192";
    const REMOTE_WT = `${REMOTE_CWD}/.mullion-worktrees/mullion-task-3192`;

    const localBackend = fakeSessionBackend({
      spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
      resumeTaskWorktree: vi.fn().mockResolvedValue(null),
    });
    const remoteBackend = fakeSessionBackend({
      spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
      resumeTaskWorktree: vi.fn().mockResolvedValue({ path: REMOTE_WT, branch: BRANCH }),
    });

    const app = (await buildTestApp()) as TestApp;
    clearTables(app);

    const hostRes = await seedHostResponse(app, {
      name: "MacBook",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const remoteHostId = hostRes.json().id as string;

    vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation((_app, hostId) =>
      hostId === remoteHostId ? remoteBackend : localBackend,
    );

    const projectRes = await POST(app, "/api/projects", {
      allowDuplicate: true,
      createDir: true,
      name: "remote-worker-retry-p",
      cwd: "/tmp/local-repo",
      hostId: "local",
      hostCwds: { [remoteHostId]: REMOTE_CWD },
    });
    const projectId = projectRes.json().id as number;

    const [task] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "remote task",
        status: "failed",
        branchName: BRANCH,
        worktreePath: REMOTE_WT,
      })
      .returning()
      .all();

    const [workerSession] = app.db
      .insert(sessions)
      .values({
        projectId,
        taskId: task.id,
        name: `Task #${task.id} · worker`,
        command: "claude",
        hostId: remoteHostId,
        status: "exited",
      })
      .returning()
      .all();

    app.db.update(tasks).set({ sessionId: workerSession.id }).where(eq(tasks.id, task.id)).run();

    const res = await POST(app, `/api/tasks/${task.id}/retry`);
    expect(res.statusCode).toBe(202);

    await waitForTaskRunning(app, task.id);

    expect(remoteBackend.resumeTaskWorktree).toHaveBeenCalledWith(REMOTE_CWD, BRANCH);
    expect(localBackend.resumeTaskWorktree).not.toHaveBeenCalled();

    expect(latestSession(app, task.id)?.id).not.toBe(workerSession.id);
    expect(latestSession(app, task.id)?.hostId).toBe(remoteHostId);
  });
});
