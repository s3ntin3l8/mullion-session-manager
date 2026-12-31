import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";
import { seedHostResponse } from "../helpers/hosts.js";
import { fakeSessionBackend } from "../helpers/task-claim.js";
import { detectedClis } from "../helpers/detected-clis.js";

// Same fakes as test/routes/tasks.test.ts — claimTask spawns a real
// session via createSessionRecord, faked so this file exercises the
// service directly without a real systemd --user session in CI. `git`
// subprocesses are left real (worktree creation/failure needs real git).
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
        // Issue #1140 — terminate()'s stopScope() now issues a list-units
        // ownership-check spawn FIRST, which (like isMasterAliveBatch)
        // deliberately waits on 'close', not 'exit' — the stdout-delivery
        // race their own doc comments describe. This mock previously only
        // ever fired 'exit', so that listing call hung forever (20s
        // testTimeout) the moment any test here reached terminate(). See
        // test/helpers/mock-spawn.ts's identical fix for the full
        // reasoning.
        ee.stdout = new EventEmitter();
        setImmediate(() => ee.emit("close", 0));
      });
      return ee;
    }),
  };
});

const mockSyncTaskTransition = vi.fn().mockResolvedValue(undefined);
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: mockSyncTaskTransition,
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { enqueueTask, dispatchClaimedTask } = await import("../../src/services/task-claim.js");
const { enqueueRetry } = await import("../../src/services/task-retry.js");
const { tasks, projects, hosts } = await import("../../src/db/schema.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const placementModule = await import("../../src/services/placement.js");
const hostGitModule = await import("../../src/services/host-git.js");
const { holdHost, releaseHost } = await import("../../src/services/host-holds.js");

const tmpDb = path.join(os.tmpdir(), `task-claim-placement-test-${process.pid}.db`);

describe("claimTask", () => {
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
    mockSyncTaskTransition.mockClear();
  });

  function insertReadyTask(
    app: Awaited<ReturnType<typeof buildApp>>,
    projectId: number,
    issueNumber: number,
    body: string | null = "some details",
  ) {
    const [row] = app.db
      .insert(tasks)
      .values({ projectId, issueNumber, title: "t", body, status: "ready" })
      .returning()
      .all();
    return row;
  }

  // Task-claim queueing (rate-limit-storm fix) — the old single-phase
  // `claimTask` split into `enqueueTask` (reservation, agent resolution,
  // no-seed-channel refusal) and `dispatchClaimedTask` (worktree creation,
  // base-ref resolution, session spawn). Most of this describe block's
  // tests exercise the combined end-to-end behavior the old function had;
  // this helper reproduces that by running both steps and returning
  // dispatch's outcome (or enqueue's own failure, unchanged shape, if it
  // never got that far). Tests that need to inspect the INTERMEDIATE
  // "claimed but not yet dispatched" state call enqueueTask/
  // dispatchClaimedTask separately instead.
  async function claimAndDispatch(
    app: Awaited<ReturnType<typeof buildApp>>,
    taskId: number,
    opts: { auto: boolean; agent?: string | null; reviewAgent?: string | null },
  ) {
    const enqueued = await enqueueTask(app, taskId, opts);
    if (!enqueued.ok) return enqueued;
    return dispatchClaimedTask(app, taskId);
  }

  function getTask(app: Awaited<ReturnType<typeof buildApp>>, taskId: number) {
    const [row] = app.db.select().from(tasks).where(eq(tasks.id, taskId)).all();
    return row;
  }

  // Issue #1954 — a task can REQUIRE a platform or host (`Platform:` / `Host:`
  // in its body). These use real host rows with heartbeat and capacity
  // readings, so the real `resolveTargetHost` decides; only the backend and
  // the base-ref call are faked.
  describe("a task's placement requirement (#1954)", () => {
    const MAC_CWD = "/Users/me/proj";
    const LINUX_CWD = "/srv/proj";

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

    // A local project that also lives on an idle Linux box and a busier Mac.
    // Without a requirement the least-loaded Linux box would win.
    async function setup(
      name: string,
      body: string | null,
      opts: { placement?: "pinned" | "auto"; mapMac?: boolean } = {},
    ) {
      const app = await buildApp();
      const mac = await addHost(app, `${name}-mac`, "darwin", 3);
      const linux = await addHost(app, `${name}-linux`, "linux", 0);
      const hostCwds: Record<string, string> = { [linux]: LINUX_CWD };
      if (opts.mapMac !== false) hostCwds[mac] = MAC_CWD;
      const [project] = app.db
        .insert(projects)
        .values({
          name,
          cwd: "/srv/local-proj",
          hostId: "local",
          placement: opts.placement ?? "auto",
          hostCwds: JSON.stringify(hostCwds),
        })
        .returning()
        .all();
      const task = insertReadyTask(app, project.id, 90 + Math.floor(Math.random() * 1000), body);
      const fakeBackend = fakeSessionBackend({
        spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
        createWorktree: vi.fn(async (baseCwd: string) => ({
          created: true,
          path: `${baseCwd}/.mullion-worktrees/mullion-task-x`,
          branch: "x",
        })),
      });
      vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(fakeBackend);
      vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
        ok: true,
        value: { baseRef: "origin/main", sha: "deadbeefcafe" },
      });
      return { app, mac, linux, project, task, fakeBackend };
    }

    async function sessionOf(app: Awaited<ReturnType<typeof buildApp>>, taskId: number) {
      const { sessions } = await import("../../src/db/schema.js");
      const row = getTask(app, taskId);
      const [session] = app.db
        .select()
        .from(sessions)
        .where(eq(sessions.id, row.sessionId as number))
        .all();
      return session;
    }

    // Issue #4351 — a host held for its agent's update.
    it.each([
      ["a task that requires it", "Host: MAC", "auto" as const],
      ["an auto project whose only host it is", null, "auto" as const],
      ["a project pinned to it", null, "pinned" as const],
    ])("makes %s wait without a give-up clock, then starts it", async (_name, body, placement) => {
      const { app, mac, linux, project, task, fakeBackend } = await setup(
        `held-${placement}-${body === null}`,
        null,
        { placement },
      );
      app.db
        .update(projects)
        .set(
          placement === "pinned"
            ? { hostId: mac, cwd: MAC_CWD, hostCwds: null }
            : { hostCwds: JSON.stringify({ [mac]: MAC_CWD }), hostId: mac, cwd: MAC_CWD },
        )
        .where(eq(projects.id, project.id))
        .run();
      if (body !== null) {
        app.db
          .update(tasks)
          .set({ body: `Host: ${mac}` })
          .where(eq(tasks.id, task.id))
          .run();
      }
      void linux;
      holdHost(mac, "mac");

      const held = await claimAndDispatch(app, task.id, { auto: false });

      expect(held).toMatchObject({ ok: false, reason: "placement-held" });
      expect(getTask(app, task.id)).toMatchObject({
        status: "claimed",
        failureReason: expect.stringMatching(/^host .* is being updated$/),
        dispatchFailingSince: null,
      });
      expect(fakeBackend.createWorktree).not.toHaveBeenCalled();
      // The user's own parking is neither set nor cleared.
      const [row] = app.db.select().from(hosts).where(eq(hosts.id, mac)).all();
      expect(row.drained).toBe(false);

      releaseHost(mac);
      await dispatchClaimedTask(app, task.id);
      expect(getTask(app, task.id).status).toBe("in_progress");
      await app.close();
    });

    it("puts a task that requires Platform: darwin on the Mac, though another host is less loaded", async () => {
      const { app, mac, task, fakeBackend } = await setup(
        "req-darwin",
        "Platform: darwin\nBuild the iOS target.",
      );

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome.ok).toBe(true);
      const row = getTask(app, task.id);
      expect(row.status).toBe("in_progress");
      expect(row.placementRequirement).toBe(JSON.stringify({ platform: "darwin" }));
      // The worktree is cut from the project's path ON THE MAC.
      expect(vi.mocked(fakeBackend.createWorktree).mock.calls[0]?.[0]).toBe(MAC_CWD);
      const session = await sessionOf(app, task.id);
      expect(session?.hostId).toBe(mac);
      // The requirement is in the recorded reason, so a past placement can be explained.
      expect(session?.placementReason).toContain("platform darwin");
      expect(session?.placementReason).toContain("the task's requirement");
      // The reviewer and the rebase worker follow the worker's host (#1724).
      const { resolveTaskWorkerHost } = await import("../../src/services/session-live-info.js");
      expect(resolveTaskWorkerHost(app, row)).toBe(mac);

      await app.close();
    });

    it("leaves a task with no directive exactly as before — the least-loaded host, no requirement recorded", async () => {
      const { app, mac, task } = await setup("req-none", "Just do the work.");

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome.ok).toBe(true);
      const row = getTask(app, task.id);
      expect(row.placementRequirement).toBeNull();
      expect((await sessionOf(app, task.id))?.hostId).not.toBe(mac);

      await app.close();
    });

    // Issue #2240 — the worker's CLI and the reviewer's must both be on the host.
    // The primary competes on live load, so each case records what IT has too:
    // the winner must not depend on how busy the runner is.
    const NO_VERSION = { mullionVersion: null };

    it("skips the idle host that lacks the worker's CLI (#2240)", async () => {
      const { app, mac, linux, task } = await setup("cli-worker", "Agent: codex\nDo the work.");
      try {
        app.hostAgentTracker?.record("local", { capabilities: null, clis: [], ...NO_VERSION });
        app.hostAgentTracker?.record(linux, {
          capabilities: null,
          clis: detectedClis(["claude"]),
          ...NO_VERSION,
        });
        app.hostAgentTracker?.record(mac, {
          capabilities: null,
          clis: detectedClis(["claude", "codex"]),
          ...NO_VERSION,
        });

        const outcome = await claimAndDispatch(app, task.id, { auto: false });

        expect(outcome.ok).toBe(true);
        expect((await sessionOf(app, task.id))?.hostId).toBe(mac);
      } finally {
        await app.close();
      }
    });

    it("skips a host that lacks the REVIEWER's CLI too (#2240)", async () => {
      const { app, mac, linux, task } = await setup(
        "cli-reviewer",
        "Agent: claude\nReviewAgent: codex\nDo the work.",
      );
      try {
        app.hostAgentTracker?.record("local", {
          capabilities: null,
          clis: detectedClis(["claude"]),
          ...NO_VERSION,
        });
        app.hostAgentTracker?.record(linux, {
          capabilities: null,
          clis: detectedClis(["claude"]),
          ...NO_VERSION,
        });
        app.hostAgentTracker?.record(mac, {
          capabilities: null,
          clis: detectedClis(["claude", "codex"]),
          ...NO_VERSION,
        });

        const outcome = await claimAndDispatch(app, task.id, { auto: false });

        expect(outcome.ok).toBe(true);
        expect((await sessionOf(app, task.id))?.hostId).toBe(mac);
      } finally {
        await app.close();
      }
    });

    it("fails open on a host whose agent list is unknown (#2240)", async () => {
      const { app, mac, linux, task } = await setup("cli-unknown", "Agent: codex\nDo the work.");
      try {
        // Only the Linux box has not reported; every other host is known to lack codex.
        app.hostAgentTracker?.record("local", { capabilities: null, clis: [], ...NO_VERSION });
        app.hostAgentTracker?.record(mac, {
          capabilities: null,
          clis: detectedClis(["claude"]),
          ...NO_VERSION,
        });
        app.hostAgentTracker?.record(linux, { capabilities: null, clis: null, ...NO_VERSION });

        const outcome = await claimAndDispatch(app, task.id, { auto: false });

        expect(outcome.ok).toBe(true);
        const session = await sessionOf(app, task.id);
        expect(session?.hostId).toBe(linux);
        expect(session?.placementReason).toContain("agent list unknown");
      } finally {
        await app.close();
      }
    });

    it("refuses for good, and says why, when the only matching host lacks the reviewer's CLI (#2240)", async () => {
      const { app, mac, linux, task } = await setup(
        "cli-refuse",
        "Platform: linux\nAgent: claude\nReviewAgent: codex\nDo the work.",
      );
      try {
        app.hostAgentTracker?.record("local", {
          capabilities: null,
          clis: detectedClis(["claude"]),
          ...NO_VERSION,
        });
        app.hostAgentTracker?.record(linux, {
          capabilities: null,
          clis: detectedClis(["claude"]),
          ...NO_VERSION,
        });
        app.hostAgentTracker?.record(mac, {
          capabilities: null,
          clis: detectedClis(["claude", "codex"]),
          ...NO_VERSION,
        });

        const outcome = await claimAndDispatch(app, task.id, { auto: false });

        // Not held: a host known to lack the CLI never gains it by waiting.
        expect(outcome).toMatchObject({ ok: false, reason: "placement-refused" });
        expect(getTask(app, task.id).failureReason).toContain("has no codex CLI");
      } finally {
        await app.close();
      }
    });

    it("honours the requirement for a PINNED project too", async () => {
      const { app, mac, task } = await setup("req-pinned", "Platform: darwin", {
        placement: "pinned",
      });

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome.ok).toBe(true);
      expect((await sessionOf(app, task.id))?.hostId).toBe(mac);

      await app.close();
    });

    it("matches a Host: directive to exactly that host", async () => {
      const { app, linux, task } = await setup("req-host", "placeholder");
      app.db
        .update(tasks)
        .set({ body: `Host: ${linux}` })
        .where(eq(tasks.id, task.id))
        .run();

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome.ok).toBe(true);
      expect(getTask(app, task.id).placementRequirement).toBe(JSON.stringify({ hostId: linux }));
      expect((await sessionOf(app, task.id))?.hostId).toBe(linux);

      await app.close();
    });

    it("requires BOTH when a body names a host and a platform, and refuses a mismatch", async () => {
      const { app, linux, task, fakeBackend } = await setup("req-both", "placeholder");
      // The idle box is a Linux host; it is not a Mac.
      app.db
        .update(tasks)
        .set({ body: `Host: ${linux}\nPlatform: darwin` })
        .where(eq(tasks.id, task.id))
        .run();

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome).toMatchObject({ ok: false, reason: "placement-refused" });
      expect(getTask(app, task.id).status).toBe("failed");
      expect(getTask(app, task.id).failureReason).toContain(
        "host req-both-linux (platform darwin)",
      );
      expect(fakeBackend.createWorktree).not.toHaveBeenCalled();

      await app.close();
    });

    it("names the Host: line when that is what refused the claim", async () => {
      // A `Host: localhost` in an HTTP example is the likely accident.
      const { app, task } = await setup("req-host-source", "curl -H 'x'\nHost: localhost");

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome).toMatchObject({ ok: false, reason: "placement-refused" });
      expect(getTask(app, task.id).failureReason).toContain("the `Host:` line in its issue body");
      expect(getTask(app, task.id).failureReason).toContain("requires host localhost");

      await app.close();
    });

    it("does not let an earlier attempt's requirement outlive a later failed one", async () => {
      const { app, task, fakeBackend } = await setup("req-stale", "No directive any more.");
      // A previous attempt (with a directive since removed from the body).
      app.db
        .update(tasks)
        .set({ placementRequirement: JSON.stringify({ platform: "darwin" }) })
        .where(eq(tasks.id, task.id))
        .run();
      vi.mocked(fakeBackend.createWorktree).mockResolvedValue({
        created: false,
        reason: "create-failed",
        detail: "boom",
      });

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome).toMatchObject({ ok: false, reason: "worktree-failed" });
      // Released for retry - and the column describes THIS attempt: none.
      expect(getTask(app, task.id).status).toBe("claimed");
      expect(getTask(app, task.id).placementRequirement).toBeNull();

      await app.close();
    });

    it("refuses the claim, with a recorded reason, when no eligible host matches — it does not fall back to the project's host", async () => {
      // The Mac exists and is online, but the project has no path on it.
      const { app, task, fakeBackend } = await setup("req-nomatch", "Platform: darwin", {
        mapMac: false,
      });
      const infoSpy = vi.spyOn(app.log, "info");

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome).toMatchObject({ ok: false, reason: "placement-refused" });
      const row = getTask(app, task.id);
      expect(row.status).toBe("failed");
      expect(row.sessionId).toBeNull();
      expect(row.failureReason).toContain("requires platform darwin");
      // ...and says WHERE the requirement came from: `Host:` is an everyday
      // word, so an author must be able to find the line that caused this.
      expect(row.failureReason).toContain("the `Platform:` line in its issue body");
      expect(row.failureReason).toContain("Also lives on");
      expect(row.placementRequirement).toBe(JSON.stringify({ platform: "darwin" }));
      // Nothing was cut on the way: Retry resets the task to ready instead of
      // trying to resume a branch that was only ever predicted.
      expect(row.branchName).toBeNull();
      expect(row.worktreePath).toBeNull();
      expect(fakeBackend.createWorktree).not.toHaveBeenCalled();
      expect(fakeBackend.spawn).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: task.id,
          from: "claimed",
          to: "failed",
          via: "placement-refusal",
        }),
        "task transition",
      );
      expect(mockSyncTaskTransition).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: "failed", branchName: null }),
        expect.anything(),
        "failed",
      );
      // ...and Retry puts it back to ready, since there is nothing to resume.
      expect(await enqueueRetry(app, task.id)).toMatchObject({ ok: true });
      expect(getTask(app, task.id).status).toBe("ready");

      await app.close();
    });
  });

  // Issue #2241 — the project's steering flags bound Auto for unattended work;
  // a task's own directive overrides them.
  describe("a project's placement flags (#2241)", () => {
    const MAC_CWD = "/Users/me/proj";
    const LINUX_CWD = "/srv/proj";

    async function setup(body: string | null, constraints: object) {
      const app = await buildApp();
      const addHost = async (name: string, platform: string, load: number) => {
        const res = await seedHostResponse(app, {
          name,
          baseUrl: "http://127.0.0.1:1",
          token: "t",
        });
        const hostId = res.json().id as string;
        app.hostHeartbeatTracker?.recordSuccess(hostId);
        app.hostCapacityTracker?.record(hostId, {
          platform,
          logicalCores: 8,
          loadAverage1m: load,
          memory: { totalBytes: 1000, freeBytes: 500 },
          sessions: { tracked: 0, alive: 0 },
        });
        return hostId;
      };
      const mac = await addHost("flag-mac", "darwin", 3);
      const linux = await addHost("flag-linux", "linux", 0);
      const [project] = app.db
        .insert(projects)
        .values({
          name: "flags",
          cwd: "/srv/local-proj",
          hostId: "local",
          placement: "auto",
          hostCwds: JSON.stringify({ [mac]: MAC_CWD, [linux]: LINUX_CWD }),
          placementConstraints: JSON.stringify(constraints),
        })
        .returning()
        .all();
      const task = insertReadyTask(app, project.id, 90 + Math.floor(Math.random() * 1000), body);
      const fakeBackend = fakeSessionBackend({
        spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
        createWorktree: vi.fn(async (baseCwd: string) => ({
          created: true,
          path: `${baseCwd}/.mullion-worktrees/mullion-task-x`,
          branch: "x",
        })),
      });
      vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(fakeBackend);
      vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
        ok: true,
        value: { baseRef: "origin/main", sha: "deadbeefcafe" },
      });
      return { app, mac, linux, task, fakeBackend };
    }

    it("places an unattended task only on a host the platform flag allows, though another is less loaded", async () => {
      const { app, mac, task } = await setup(null, { platform: ["darwin"], allowBurst: false });

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome.ok).toBe(true);
      const row = getTask(app, task.id);
      expect(row.placementRequirement).toBeNull();
      const { sessions } = await import("../../src/db/schema.js");
      const [session] = app.db
        .select()
        .from(sessions)
        .where(eq(sessions.id, row.sessionId as number))
        .all();
      expect(session?.hostId).toBe(mac);

      await app.close();
    });

    it("lets the task's Platform: directive override the project's flag", async () => {
      const { app, linux, task } = await setup("Platform: linux\nDo the work.", {
        platform: ["darwin"],
        allowBurst: false,
      });

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome.ok).toBe(true);
      const { sessions } = await import("../../src/db/schema.js");
      const [session] = app.db
        .select()
        .from(sessions)
        .where(eq(sessions.id, getTask(app, task.id).sessionId as number))
        .all();
      expect([linux, "local"]).toContain(session?.hostId);

      await app.close();
    });

    it("holds the task while a host the flag allows is parked, then starts it when it returns", async () => {
      const { app, mac, task, fakeBackend } = await setup(null, { platform: ["darwin"] });
      app.db.update(hosts).set({ drained: true }).where(eq(hosts.id, mac)).run();

      const held = await claimAndDispatch(app, task.id, { auto: false });

      expect(held).toMatchObject({ ok: false, reason: "placement-held" });
      const row = getTask(app, task.id);
      expect(row.status).toBe("claimed");
      expect(row.dispatchHeld).toBe(true);
      expect(row.failureReason).toContain("placement flags");
      // It does not name the fleet.
      expect(row.failureReason).not.toContain(mac);
      expect(fakeBackend.createWorktree).not.toHaveBeenCalled();

      app.db.update(hosts).set({ drained: false }).where(eq(hosts.id, mac)).run();
      const started = await dispatchClaimedTask(app, task.id);
      expect(started.ok).toBe(true);
      expect(getTask(app, task.id).dispatchHeld).toBe(false);

      await app.close();
    });

    it("fails the task for good when no host could ever satisfy the flag, instead of using the project's host", async () => {
      const { app, task, fakeBackend } = await setup(null, { platform: ["win32"] });

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome).toMatchObject({ ok: false, reason: "placement-refused" });
      const row = getTask(app, task.id);
      expect(row.status).toBe("failed");
      expect(row.failureReason).toContain("project allows only win32 hosts");
      expect(row.failureReason).toContain("Edit project");
      expect(row.sessionId).toBeNull();
      expect(fakeBackend.createWorktree).not.toHaveBeenCalled();

      await app.close();
    });

    it("holds the task while no listed host is available (#4209)", async () => {
      const { app, mac, task, fakeBackend } = await setup(null, {});
      app.db
        .update(projects)
        .set({ placementConstraints: JSON.stringify({ hosts: [mac] }) })
        .run();
      app.db.update(hosts).set({ drained: true }).where(eq(hosts.id, mac)).run();

      const held = await claimAndDispatch(app, task.id, { auto: false });

      expect(held).toMatchObject({ ok: false, reason: "placement-held" });
      expect(getTask(app, task.id).status).toBe("claimed");
      expect(getTask(app, task.id).failureReason).not.toContain(mac);
      expect(fakeBackend.createWorktree).not.toHaveBeenCalled();

      await app.close();
    });

    it("lets a Host: directive override the project's host list (#4209)", async () => {
      const { app, mac, linux, task } = await setup("placeholder", {});
      app.db
        .update(projects)
        .set({ placementConstraints: JSON.stringify({ hosts: [mac] }) })
        .run();
      app.db
        .update(tasks)
        .set({ body: `Host: ${linux}` })
        .where(eq(tasks.id, task.id))
        .run();

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome.ok).toBe(true);
      const { sessions } = await import("../../src/db/schema.js");
      const [session] = app.db
        .select()
        .from(sessions)
        .where(eq(sessions.id, getTask(app, task.id).sessionId as number))
        .all();
      expect(session?.hostId).toBe(linux);

      await app.close();
    });
  });

  // Issue #2006 / #1997 — a required host that EXISTS but is not eligible yet
  // holds the task (still `claimed`, reason on it) instead of failing it; a
  // dispatch that fails keeps the start of its failure run on the row.
  describe("a task waiting to dispatch (#2006, #1997)", () => {
    const MAC_CWD = "/Users/me/proj";

    async function setup(body: string) {
      const app = await buildApp();
      const res = await seedHostResponse(app, {
        name: "held-mac",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      const mac = res.json().id as string;
      app.hostHeartbeatTracker?.recordSuccess(mac);
      app.hostCapacityTracker?.record(mac, {
        platform: "darwin",
        logicalCores: 8,
        loadAverage1m: 1,
        memory: { totalBytes: 1000, freeBytes: 500 },
        sessions: { tracked: 0, alive: 0 },
      });
      const [project] = app.db
        .insert(projects)
        .values({
          name: "held",
          cwd: "/srv/local-proj",
          hostId: "local",
          placement: "auto",
          hostCwds: JSON.stringify({ [mac]: MAC_CWD }),
        })
        .returning()
        .all();
      const task = insertReadyTask(app, project.id, 90 + Math.floor(Math.random() * 1000), body);
      const fakeBackend = fakeSessionBackend({
        spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
        createWorktree: vi.fn(async (baseCwd: string) => ({
          created: true,
          path: `${baseCwd}/.mullion-worktrees/mullion-task-x`,
          branch: "x",
        })),
      });
      vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(fakeBackend);
      vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
        ok: true,
        value: { baseRef: "origin/main", sha: "deadbeefcafe" },
      });
      return { app, mac, task, fakeBackend };
    }

    function park(app: Awaited<ReturnType<typeof buildApp>>, hostId: string, drained: boolean) {
      app.db.update(hosts).set({ drained }).where(eq(hosts.id, hostId)).run();
    }

    it("holds a task whose required host is parked, then starts it when the host returns", async () => {
      const { app, mac, task, fakeBackend } = await setup("Platform: darwin");
      park(app, mac, true);
      const infoSpy = vi.spyOn(app.log, "info");

      const held = await claimAndDispatch(app, task.id, { auto: false });

      expect(held).toMatchObject({ ok: false, reason: "placement-held" });
      const row = getTask(app, task.id);
      // Still queued, with the reason where the board can show it.
      expect(row.status).toBe("claimed");
      expect(row.failureReason).toContain("requires platform darwin");
      expect(row.failureReason).toContain("not eligible right now");
      expect(row.dispatchFailingSince).toBeInstanceOf(Date);
      expect(row.dispatchHeld).toBe(true);
      expect(row.placementRequirement).toBe(JSON.stringify({ platform: "darwin" }));
      expect(fakeBackend.createWorktree).not.toHaveBeenCalled();
      // A hold is not a transition: nothing reached the activity feed.
      expect(infoSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ taskId: task.id, to: "failed" }),
        "task transition",
      );

      // The same hold again changes nothing — the clock keeps its start.
      const since = row.dispatchFailingSince;
      await expect(dispatchClaimedTask(app, task.id)).resolves.toMatchObject({
        reason: "placement-held",
      });
      expect(getTask(app, task.id).dispatchFailingSince).toEqual(since);

      // The Mac comes back: the very next attempt starts, and the board's
      // reason and clock are cleared.
      park(app, mac, false);
      const started = await dispatchClaimedTask(app, task.id);
      expect(started.ok).toBe(true);
      const after = getTask(app, task.id);
      expect(after.status).toBe("in_progress");
      expect(after.failureReason).toBeNull();
      expect(after.dispatchFailingSince).toBeNull();
      expect(after.dispatchHeld).toBe(false);

      await app.close();
    });

    it.each(["pending", "degraded"] as const)(
      "holds a first start whose pinned host is %s, not only offline",
      async (status) => {
        const { app, mac, task } = await setup("some details");
        app.db
          .update(projects)
          .set({ placement: "pinned", hostId: mac, cwd: MAC_CWD })
          .where(eq(projects.id, task.projectId))
          .run();
        app.hostCapacityTracker!.heartbeatSeconds = 30; // off in tests
        vi.spyOn(app.hostHeartbeatTracker!, "getHealth").mockReturnValue({
          status,
          lastSeenAt: null,
          lastCheckedAt: null,
        });

        const held = await claimAndDispatch(app, task.id, { auto: false });

        expect(held).toMatchObject({
          reason: "placement-held",
          detail: expect.stringContaining("is not online"),
        });
        await app.close();
      },
    );

    // "degraded" is what a sweep still in flight can record after the switch-off.
    it.each(["pending", "degraded"] as const)(
      "does not hold a %s host while the heartbeat is off",
      async (status) => {
        const { app, mac, task } = await setup("some details");
        app.db
          .update(projects)
          .set({ placement: "pinned", hostId: mac, cwd: MAC_CWD })
          .where(eq(projects.id, task.projectId))
          .run();
        app.reconfigureHostHeartbeat!(0);
        vi.spyOn(app.hostHeartbeatTracker!, "getHealth").mockReturnValue({
          status,
          lastSeenAt: null,
          lastCheckedAt: null,
        });

        await expect(claimAndDispatch(app, task.id, { auto: false })).resolves.toMatchObject({
          ok: true,
        });
        await app.close();
      },
    );

    it("words the hold honestly when the hosts could not be checked at all", async () => {
      const { app, task } = await setup("Platform: darwin");
      vi.spyOn(placementModule, "resolveTargetHost").mockReturnValue({
        ok: false,
        detail: "no eligible host matches platform darwin",
        transient: true,
        unreadable: true,
      });

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome).toMatchObject({ ok: false, reason: "placement-held" });
      const row = getTask(app, task.id);
      expect(row.status).toBe("claimed");
      expect(row.dispatchHeld).toBe(true);
      expect(row.failureReason).toContain("could not be checked just now");
      expect(row.failureReason).not.toContain("registered but not eligible");

      await app.close();
    });

    it("drops a stale hold once the host is back, so its wait and wording do not outlive it", async () => {
      const { app, mac, task, fakeBackend } = await setup("Platform: darwin");
      park(app, mac, true);
      await claimAndDispatch(app, task.id, { auto: false });
      // The task has been held for two hours...
      const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      app.db
        .update(tasks)
        .set({ dispatchFailingSince: longAgo })
        .where(eq(tasks.id, task.id))
        .run();
      // ...the host returns, but the attempt then fails for a different reason.
      park(app, mac, false);
      vi.mocked(fakeBackend.createWorktree).mockResolvedValue({
        created: false,
        reason: "create-failed",
        detail: "boom",
      });

      await expect(dispatchClaimedTask(app, task.id)).resolves.toMatchObject({
        reason: "worktree-failed",
      });

      const row = getTask(app, task.id);
      expect(row.failureReason).not.toContain("not eligible right now");
      expect(row.failureReason).toContain("boom");
      expect(row.dispatchHeld).toBe(false);
      // A NEW run of failures: the two hours spent waiting for the host are
      // not counted toward the give-up.
      expect(row.dispatchFailingSince!.getTime()).toBeGreaterThan(
        longAgo.getTime() + 60 * 60 * 1000,
      );

      await app.close();
    });

    it("tells the board a hold was recorded, once — not on every unchanged tick", async () => {
      const { app, mac, task } = await setup("Platform: darwin");
      park(app, mac, true);
      const events = await import("../../src/services/task-events.js");
      const spy = vi.spyOn(events, "broadcastTaskEvent");

      await claimAndDispatch(app, task.id, { auto: false });
      await dispatchClaimedTask(app, task.id);
      await dispatchClaimedTask(app, task.id);

      const dispatchEvents = spy.mock.calls.filter(([e]) => e.kind === "dispatch");
      expect(dispatchEvents).toHaveLength(1);
      expect(dispatchEvents[0]?.[0]).toMatchObject({ taskId: task.id });

      await app.close();
    });

    it("still fails at once when NO host could ever match (no host of that platform)", async () => {
      const { app, task } = await setup("Platform: freebsd");

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome).toMatchObject({ ok: false, reason: "placement-refused" });
      const row = getTask(app, task.id);
      expect(row.status).toBe("failed");
      expect(row.dispatchFailingSince).toBeNull();

      await app.close();
    });

    it("keeps the start of a failing run across attempts, and clears it when the task dispatches", async () => {
      const { app, task, fakeBackend } = await setup("Just do the work.");
      vi.mocked(fakeBackend.createWorktree).mockResolvedValue({
        created: false,
        reason: "create-failed",
        detail: "boom",
      });

      await expect(claimAndDispatch(app, task.id, { auto: false })).resolves.toMatchObject({
        reason: "worktree-failed",
      });
      const first = getTask(app, task.id);
      expect(first.status).toBe("claimed");
      expect(first.failureReason).toContain("worktree creation failed");
      expect(first.dispatchFailingSince).toBeInstanceOf(Date);

      // Backdate it, so a later attempt overwriting it would be visible.
      const earlier = new Date(Date.now() - 2 * 60 * 60 * 1000);
      app.db
        .update(tasks)
        .set({ dispatchFailingSince: earlier })
        .where(eq(tasks.id, task.id))
        .run();
      await dispatchClaimedTask(app, task.id);
      const second = getTask(app, task.id);
      expect(second.dispatchFailingSince?.getTime()).toBe(
        Math.floor(earlier.getTime() / 1000) * 1000,
      );

      vi.mocked(fakeBackend.createWorktree).mockImplementation(async (baseCwd: string) => ({
        created: true,
        path: `${baseCwd}/.mullion-worktrees/mullion-task-x`,
        branch: "x",
      }));
      await expect(dispatchClaimedTask(app, task.id)).resolves.toMatchObject({ ok: true });
      const done = getTask(app, task.id);
      expect(done.failureReason).toBeNull();
      expect(done.dispatchFailingSince).toBeNull();

      await app.close();
    });

    it("does not carry a terminal failure's reason into a re-queued task", async () => {
      const { app, task } = await setup("Just do the work.");
      app.db
        .update(tasks)
        .set({ failureReason: "budget exceeded", dispatchFailingSince: new Date() })
        .where(eq(tasks.id, task.id))
        .run();

      const enqueued = await enqueueTask(app, task.id, { auto: false });

      expect(enqueued.ok).toBe(true);
      const row = getTask(app, task.id);
      expect(row.status).toBe("claimed");
      expect(row.failureReason).toBeNull();
      expect(row.dispatchFailingSince).toBeNull();

      await app.close();
    });
  });

  // Issue #1959 — the base ref is resolved on the host that CUTS the
  // worktree (the placement host), and a host that cannot answer is no longer
  // papered over with a bare `HEAD` (a stale ref on that host's clone).
  describe("base ref on the placement host (#1959)", () => {
    const MAC_CWD = "/Users/me/proj";

    function remoteProject(app: Awaited<ReturnType<typeof buildApp>>, name: string) {
      const [project] = app.db
        .insert(projects)
        .values({
          name,
          cwd: "/remote/project",
          hostId: "remote-host-1",
          hostCwds: JSON.stringify({ "mac-1": MAC_CWD }),
        })
        .returning()
        .all();
      return project;
    }

    function placeOnMac() {
      vi.spyOn(placementModule, "resolvePlacement").mockReturnValue({
        hostId: "mac-1",
        reason: "forced for the test",
        considered: [],
        excluded: [],
        fellBack: false,
      });
    }

    it("resolves the base ref, and cuts the worktree, on the placement host — not the project's", async () => {
      const app = await buildApp();
      const project = remoteProject(app, "baseref-on-placement-p");
      const task = insertReadyTask(app, project.id, 81);
      const fakeBackend = fakeSessionBackend({
        spawn: vi.fn().mockResolvedValue({ initialPromptApplied: true }),
        createWorktree: vi.fn().mockResolvedValue({
          created: true,
          path: `${MAC_CWD}/.mullion-worktrees/mullion-task-x`,
          branch: "x",
        }),
      });
      vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(fakeBackend);
      placeOnMac();
      const baseRefSpy = vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
        ok: true,
        value: { baseRef: "origin/main", sha: "deadbeefcafe" },
      });

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome.ok).toBe(true);
      expect(baseRefSpy).toHaveBeenCalledTimes(1);
      expect(baseRefSpy).toHaveBeenCalledWith(expect.anything(), "mac-1", MAC_CWD);
      // The SHA pinned on the task is the one the cutting clone resolved.
      expect(getTask(app, task.id).baseSha).toBe("deadbeefcafe");
      expect(vi.mocked(fakeBackend.createWorktree).mock.calls[0]?.[0]).toBe(MAC_CWD);

      await app.close();
    });

    it("releases for retry, recording why, when the placement host cannot be reached — no silent HEAD", async () => {
      const app = await buildApp();
      const project = remoteProject(app, "baseref-unreachable-p");
      const task = insertReadyTask(app, project.id, 82);
      const fakeBackend = fakeSessionBackend({});
      vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(fakeBackend);
      placeOnMac();
      vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
        ok: false,
        reason: "unreachable",
        detail: "connection refused",
      });

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome).toMatchObject({ ok: false, reason: "worktree-failed" });
      const row = getTask(app, task.id);
      expect(row.status).toBe("claimed");
      expect(row.sessionId).toBeNull();
      expect(row.failureReason).toBe(
        "could not resolve the base ref on host mac-1: connection refused",
      );
      expect(fakeBackend.createWorktree).not.toHaveBeenCalled();

      await app.close();
    });

    it("releases for retry, recording why, when the placement host's agent is too old to resolve a base ref", async () => {
      const app = await buildApp();
      const project = remoteProject(app, "baseref-unsupported-p");
      const task = insertReadyTask(app, project.id, 83);
      const fakeBackend = fakeSessionBackend({});
      vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(fakeBackend);
      placeOnMac();
      vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
        ok: false,
        reason: "unsupported",
      } as never);

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome).toMatchObject({
        ok: false,
        reason: "worktree-failed",
        detail: "host mac-1 is too old to resolve a base ref — upgrade it",
      });
      // Not failed: an upgrade is a minutes-long ops fix, and a failed task
      // with no branch to resume could not be retried afterwards. It stays
      // queued, so the dispatch backoff picks it up once the host is upgraded.
      const row = getTask(app, task.id);
      expect(row.status).toBe("claimed");
      expect(row.sessionId).toBeNull();
      expect(row.failureReason).toBe("host mac-1 is too old to resolve a base ref — upgrade it");
      expect(fakeBackend.createWorktree).not.toHaveBeenCalled();

      // ...and it dispatches normally the next time the host can answer.
      vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
        ok: true,
        value: { baseRef: "origin/main", sha: "deadbeefcafe" },
      });
      vi.mocked(fakeBackend.createWorktree).mockResolvedValue({
        created: true,
        path: `${MAC_CWD}/.mullion-worktrees/mullion-task-x`,
        branch: "x",
      });
      vi.mocked(fakeBackend.spawn).mockResolvedValue({ initialPromptApplied: true });
      const retried = await dispatchClaimedTask(app, task.id);
      expect(retried.ok).toBe(true);
      expect(getTask(app, task.id).status).toBe("in_progress");

      await app.close();
    });

    it("keeps the reason a worktree could not be cut, instead of an opaque 'worktree creation failed'", async () => {
      const app = await buildApp();
      const project = remoteProject(app, "worktree-detail-p");
      const task = insertReadyTask(app, project.id, 84);
      const fakeBackend = fakeSessionBackend({
        createWorktree: vi.fn().mockResolvedValue({
          created: false,
          reason: "create-failed",
          detail: "fatal: invalid reference: deadbeefcafe",
        }),
      });
      vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(fakeBackend);
      placeOnMac();
      vi.spyOn(hostGitModule, "resolveHostBaseRef").mockResolvedValue({
        ok: true,
        value: { baseRef: "origin/main", sha: "deadbeefcafe" },
      });

      const outcome = await claimAndDispatch(app, task.id, { auto: false });

      expect(outcome).toMatchObject({ ok: false, reason: "worktree-failed" });
      const row = getTask(app, task.id);
      expect(row.status).toBe("claimed");
      expect(row.failureReason).toBe(
        "worktree creation failed on host mac-1: fatal: invalid reference: deadbeefcafe",
      );

      await app.close();
    });
  });
});
