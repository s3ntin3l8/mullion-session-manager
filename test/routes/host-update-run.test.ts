import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from "vitest";
import Fastify from "fastify";
import { eq } from "drizzle-orm";
import { setTimeout as delay } from "node:timers/promises";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { projects, sessions, tasks } from "../../src/db/schema.js";
import { appVersion } from "../../src/routes/server-info.js";
import { clearUpdateCheckCacheForTests } from "../../src/services/update-checker.js";
import { isHostHeld, resetHostHoldsForTests } from "../../src/services/host-holds.js";
import { hostUpdateTimings } from "../../src/services/host-update-run.js";
import { getRemoteHostClient } from "../../src/services/remote-host-client.js";
import type { HostUpdateRun, HostUpdateStatus } from "../../src/shared/api-types/hosts.js";
import { connectTestChannel, seedHostResponse } from "../helpers/hosts.js";
import { storeTaskMaster } from "../helpers/stored-settings.js";

type App = Awaited<ReturnType<typeof buildApp>>;
type Host = { id: string; update?: HostUpdateStatus };

// Issue #4351 — the safe update, against a stub agent over its channel.
describe("POST /api/hosts/:id/update/apply (safe update)", () => {
  const realTimings = { ...hostUpdateTimings };
  const realFetch = globalThis.fetch;

  /** What the stub agent does; each test changes what it needs. */
  let agentState: {
    version: string;
    versionAfterApply: string;
    applyStatus: number;
    updatePhase: string;
    updatedAt: number;
    elapsedSeconds?: number;
    /** Session id -> alive; a missing id is "unknown". */
    alive: Record<string, boolean>;
    aliveAfterApply?: Record<string, boolean>;
    applied: number;
    terminateGate: Promise<void>;
    events: string[];
    onApply?: () => void;
    worktreeGate: Promise<void>;
  };

  beforeEach(() => {
    agentState = {
      version: "0.0.1",
      versionAfterApply: appVersion,
      applyStatus: 202,
      updatePhase: "idle",
      updatedAt: 0,
      alive: {},
      applied: 0,
      terminateGate: Promise.resolve(),
      events: [],
      worktreeGate: Promise.resolve(),
    };
    Object.assign(hostUpdateTimings, {
      stepWaitMs: 2_000,
      stepPollMs: 5,
      restartMs: 2_000,
      updateMaxMs: 10_000,
      restartPollMs: 5,
      livenessMs: 100,
      livenessPollMs: 5,
    });
    const asset = (name: string) => ({
      name,
      browser_download_url: "https://github.com/x/y/a.tgz",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (new URL(url).hostname !== "api.github.com") return realFetch(input, init);
        return Promise.resolve(
          Response.json({
            tag_name: `v${appVersion}`,
            html_url: "https://x",
            assets: [asset(`mullion-${appVersion}.tgz`), asset(`mullion-${appVersion}.tgz.sha256`)],
          }),
        );
      }),
    );
    clearUpdateCheckCacheForTests();
  });

  afterEach(() => {
    Object.assign(hostUpdateTimings, realTimings);
    resetHostHoldsForTests();
    vi.unstubAllGlobals();
  });

  afterAll(() => closeDb());

  async function setup() {
    const agent = Fastify();
    agent.get("/internal/config", async () => ({
      role: "agent",
      version: agentState.version,
      projectsRoots: [],
      sessionsDir: "/x",
    }));
    agent.get("/internal/updates/status", async () => ({
      phase: agentState.updatePhase,
      updatedAt: agentState.updatedAt,
      elapsedSeconds: agentState.elapsedSeconds,
      error: agentState.updatePhase === "failed" ? "npm ci failed" : undefined,
    }));
    agent.post("/internal/updates/apply", async (_req, reply) => {
      agentState.events.push("apply");
      if (agentState.applyStatus !== 202) {
        return reply.code(agentState.applyStatus).send({ message: "no disk space" });
      }
      agentState.applied += 1;
      agentState.version = agentState.versionAfterApply;
      agentState.updatedAt = 1;
      if (agentState.aliveAfterApply) agentState.alive = agentState.aliveAfterApply;
      agentState.onApply?.();
      return reply.code(202).send({ phase: "downloading", version: appVersion });
    });
    agent.post("/internal/sessions/liveness", async () => agentState.alive);
    agent.post("/internal/sessions/:id/terminate", async () => {
      await agentState.terminateGate;
      agentState.events.push("terminated");
      return {};
    });
    agent.post("/internal/git-worktree", async () => {
      agentState.events.push("worktree requested");
      await agentState.worktreeGate;
      agentState.events.push("worktree done");
      return { created: true, path: "/tmp/p/.mullion-worktrees/w", branch: "w" };
    });
    await agent.ready();

    const app = await buildApp();
    const created = await seedHostResponse(app, {
      name: "box",
      baseUrl: "http://127.0.0.1:1",
      token: "t",
    });
    const hostId = created.json().id as string;
    connectTestChannel(app, agent, hostId);
    const [project] = app.db
      .insert(projects)
      .values({ name: "p", cwd: "/tmp/p", hostId })
      .returning()
      .all();
    const addSession = (name: string) =>
      app.db
        .insert(sessions)
        .values({ projectId: project.id, hostId, name, command: "claude", cwd: "/tmp/p" })
        .returning()
        .get().id;
    const close = async () => {
      await app.close();
      await agent.close();
    };
    return { app, hostId, project, addSession, close };
  }

  const apply = (app: App, hostId: string, query = "") =>
    app.inject({ method: "POST", url: `/api/hosts/${hostId}/update/apply${query}` });

  async function runOf(app: App, hostId: string): Promise<HostUpdateRun | undefined> {
    return (await updateOf(app, hostId))?.run;
  }

  async function updateOf(app: App, hostId: string): Promise<HostUpdateStatus | undefined> {
    const res = await app.inject({ method: "GET", url: "/api/hosts" });
    return res.json<Host[]>().find((host) => host.id === hostId)?.update;
  }

  async function finished(app: App, hostId: string): Promise<HostUpdateRun> {
    let run: HostUpdateRun | undefined;
    await vi.waitFor(
      async () => {
        run = await runOf(app, hostId);
        expect(["done", "failed"]).toContain(run?.phase);
      },
      { timeout: 5_000, interval: 10 },
    );
    return run!;
  }

  /** A changing request that stays in flight until the returned function is called. */
  function runningStep(app: App, hostId: string) {
    let release!: () => void;
    agentState.terminateGate = new Promise((resolve) => (release = resolve));
    const request = getRemoteHostClient(app, hostId).sessions.terminate("999");
    return { release, request };
  }

  it("updates at once with running tasks and no running step, and reports every session", async () => {
    const { app, hostId, project, addSession, close } = await setup();
    try {
      const a = addSession("a");
      const b = addSession("b");
      app.db
        .insert(tasks)
        .values({ projectId: project.id, title: "t", status: "in_progress", sessionId: a })
        .run();
      agentState.alive = { [a]: true, [b]: true };

      const res = await apply(app, hostId);
      expect(res.statusCode).toBe(202);

      const run = await finished(app, hostId);
      expect(run).toMatchObject({ phase: "done", sessionCount: 2, lost: [], unchecked: [] });
      expect(agentState.applied).toBe(1);
      expect(isHostHeld(hostId)).toBe(false);
    } finally {
      await close();
    }
  });

  it("passes the agent's step and elapsed time to the row only while updating", async () => {
    const { app, hostId, addSession, close } = await setup();
    try {
      const a = addSession("a");
      agentState.alive = { [a]: true };
      // Long enough to read the row while the run is still checking.
      hostUpdateTimings.livenessMs = 5_000;
      agentState.versionAfterApply = "0.0.1";
      agentState.updatePhase = "installing";
      agentState.elapsedSeconds = 200;
      await apply(app, hostId);

      await vi.waitFor(
        async () => {
          expect(await updateOf(app, hostId)).toMatchObject({
            run: { phase: "updating" },
            status: { phase: "installing", elapsedSeconds: 200 },
          });
        },
        { timeout: 1_500, interval: 10 },
      );

      // Unknown liveness keeps the run checking.
      agentState.alive = {};
      agentState.version = appVersion;
      await vi.waitFor(
        async () => {
          expect(await updateOf(app, hostId)).toMatchObject({
            run: { phase: "checking" },
            status: { phase: "idle" },
          });
        },
        { timeout: 1_500, interval: 10 },
      );

      agentState.alive = { [a]: true };
      expect((await finished(app, hostId)).phase).toBe("done");
    } finally {
      await close();
    }
  });

  it("waits for a running step, answers 409 meanwhile, then updates", async () => {
    const { app, hostId, close } = await setup();
    try {
      const step = runningStep(app, hostId);
      expect((await apply(app, hostId)).statusCode).toBe(202);
      expect((await apply(app, hostId)).statusCode).toBe(409);
      expect(await runOf(app, hostId)).toMatchObject({
        phase: "waiting",
        waitingFor: ["stopping a session"],
      });
      expect(
        (await app.inject({ method: "DELETE", url: `/api/hosts/${hostId}/update/run` })).statusCode,
      ).toBe(409);
      expect(agentState.applied).toBe(0);

      step.release();
      await step.request;
      expect((await finished(app, hostId)).phase).toBe("done");
      expect(agentState.events).toEqual(["terminated", "apply"]);
    } finally {
      await close();
    }
  });

  it("waits for a running worktree creation before updating", async () => {
    const { app, hostId, close } = await setup();
    try {
      let release!: () => void;
      agentState.worktreeGate = new Promise((resolve) => (release = resolve));
      const created = getRemoteHostClient(app, hostId).git.createWorktree("/tmp/p", "main", "seed");
      await vi.waitFor(() => expect(agentState.events).toEqual(["worktree requested"]));
      await apply(app, hostId);
      expect(await runOf(app, hostId)).toMatchObject({
        phase: "waiting",
        waitingFor: ["creating a worktree"],
      });

      release();
      await created;
      expect((await finished(app, hostId)).phase).toBe("done");
      expect(agentState.events).toEqual(["worktree requested", "worktree done", "apply"]);
    } finally {
      await close();
    }
  });

  it.each([
    ["approve", (taskId: number) => `/api/tasks/${taskId}/approve`],
    ["promote", (_taskId: number, sessionId: number) => `/api/sessions/${sessionId}/promote`],
  ])("refuses %s during the hold with a 409", async (_name, url) => {
    const { app, hostId, project, addSession, close } = await setup();
    try {
      await storeTaskMaster(app, { enabled: "on" });
      const sessionId = addSession("worker");
      const task = app.db
        .insert(tasks)
        .values({ projectId: project.id, title: "t", status: "reviewing", sessionId })
        .returning()
        .get();
      const step = runningStep(app, hostId);
      await apply(app, hostId);

      const res = await app.inject({
        method: "POST",
        url: url(task.id, sessionId),
        payload: { baseRef: "main" },
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().message).toContain("being updated");
      expect(app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()).toMatchObject({
        status: "reviewing",
        githubSyncError: null,
      });
      step.release();
      await step.request;
      await finished(app, hostId);
    } finally {
      await close();
    }
  });

  it("updates nothing when the time limit passes, and names what is still running", async () => {
    hostUpdateTimings.stepWaitMs = 30;
    const { app, hostId, close } = await setup();
    try {
      const step = runningStep(app, hostId);
      await apply(app, hostId);
      const run = await finished(app, hostId);
      expect(run).toMatchObject({
        phase: "failed",
        blocked: true,
        waitingFor: ["stopping a session"],
      });
      expect(agentState.applied).toBe(0);
      expect(isHostHeld(hostId)).toBe(false);

      const dismissed = await app.inject({
        method: "DELETE",
        url: `/api/hosts/${hostId}/update/run`,
      });
      expect(dismissed.statusCode).toBe(204);
      expect(await runOf(app, hostId)).toBeUndefined();
      step.release();
      await step.request;
    } finally {
      await close();
    }
  });

  it("skips the wait when forced, but still holds and checks", async () => {
    const { app, hostId, addSession, close } = await setup();
    try {
      const id = addSession("a");
      agentState.alive = { [id]: true };
      const step = runningStep(app, hostId);
      expect((await apply(app, hostId, "?force=true")).statusCode).toBe(202);
      expect(isHostHeld(hostId)).toBe(true);
      expect(await finished(app, hostId)).toMatchObject({ phase: "done", sessionCount: 1 });
      step.release();
      await step.request;
    } finally {
      await close();
    }
  });

  it.each([
    ["the agent refuses the update", () => (agentState.applyStatus = 409), /no disk space/],
    [
      "the agent does not come back on the new version",
      () => {
        agentState.versionAfterApply = "0.0.1";
        hostUpdateTimings.restartMs = 50;
      },
      /did not come back/,
    ],
    [
      "the agent reports the update failed",
      () => {
        agentState.versionAfterApply = "0.0.1";
        agentState.updatePhase = "failed";
      },
      /npm ci failed/,
    ],
  ])("releases the hold when %s", async (_name, arrange, error) => {
    const { app, hostId, close } = await setup();
    try {
      arrange();
      await apply(app, hostId);
      const run = await finished(app, hostId);
      expect(run.phase).toBe("failed");
      expect(run.error).toMatch(error);
      expect(isHostHeld(hostId)).toBe(false);
    } finally {
      await close();
    }
  });

  it("keeps updating while the agent reports installing, past the restart limit", async () => {
    Object.assign(hostUpdateTimings, { restartMs: 500 });
    const { app, hostId, close } = await setup();
    try {
      agentState.versionAfterApply = "0.0.1";
      agentState.updatePhase = "installing";
      await apply(app, hostId);

      await delay(1_200);
      expect(await runOf(app, hostId)).toMatchObject({ phase: "updating", error: null });
      expect(isHostHeld(hostId)).toBe(true);

      // Restarting, with no running update to report: the limit counts from the
      // last report, not from the apply request.
      agentState.updatePhase = "idle";
      await delay(100);
      agentState.version = appVersion;
      expect((await finished(app, hostId)).phase).toBe("done");
    } finally {
      await close();
    }
  });

  it("fails an agent that reports installing forever at the upper limit", async () => {
    Object.assign(hostUpdateTimings, { restartMs: 300, updateMaxMs: 1_200 });
    const { app, hostId, close } = await setup();
    try {
      agentState.versionAfterApply = "0.0.1";
      agentState.updatePhase = "installing";
      const started = Date.now();
      await apply(app, hostId);

      const run = await finished(app, hostId);
      expect(run.error).toMatch(/did not come back/);
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_200);
      expect(isHostHeld(hostId)).toBe(false);
    } finally {
      await close();
    }
  });

  it("does not wait longer for a running update an earlier run left behind", async () => {
    Object.assign(hostUpdateTimings, { restartMs: 100, updateMaxMs: 60_000 });
    const { app, hostId, close } = await setup();
    try {
      agentState.versionAfterApply = "0.0.1";
      agentState.updatePhase = "installing";
      // The apply writes no new status.
      agentState.onApply = () => (agentState.updatedAt = 0);
      await apply(app, hostId);

      expect((await finished(app, hostId)).error).toMatch(/did not come back/);
    } finally {
      await close();
    }
  });

  it("releases the hold when the server closes mid-run", async () => {
    const { app, hostId, close } = await setup();
    const step = runningStep(app, hostId);
    void step.request.catch(() => {});
    await apply(app, hostId);
    step.release();
    await close();
    expect(isHostHeld(hostId)).toBe(false);
  });

  it("lists a dead session as lost and an unknown one as unchecked", async () => {
    const { app, hostId, addSession, close } = await setup();
    try {
      const [live, dead, unknown, ended] = ["live", "dead", "unknown", "ended"].map(addSession);
      agentState.alive = { [live]: true, [dead]: true, [unknown]: true, [ended]: true };
      agentState.aliveAfterApply = { [live]: true, [dead]: false, [ended]: false };
      const warn = vi.spyOn(app.log, "warn");
      // One the user ends while the update runs is not lost to it.
      agentState.onApply = () =>
        app.db.update(sessions).set({ status: "killed" }).where(eq(sessions.id, ended)).run();
      await apply(app, hostId);

      const run = await finished(app, hostId);
      expect(run).toMatchObject({
        phase: "done",
        sessionCount: 4,
        lost: [{ id: dead, name: "dead" }],
        unchecked: [{ id: unknown, name: "unknown" }],
      });
      expect(warn).toHaveBeenCalledWith(
        { hostId, sessions: [{ id: dead, name: "dead" }] },
        "sessions did not survive the host update",
      );
    } finally {
      await close();
    }
  });

  it("refuses a reject during the hold and leaves the task in review", async () => {
    const { app, hostId, project, addSession, close } = await setup();
    try {
      const sessionId = addSession("worker");
      const task = app.db
        .insert(tasks)
        .values({ projectId: project.id, title: "t", status: "reviewing", sessionId })
        .returning()
        .get();
      const step = runningStep(app, hostId);
      await apply(app, hostId);

      const res = await app.inject({
        method: "POST",
        url: `/api/tasks/${task.id}/reject`,
        payload: { feedback: "again" },
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().message).toContain("being updated");
      expect(app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()?.status).toBe(
        "reviewing",
      );
      step.release();
      await step.request;
      await finished(app, hostId);
    } finally {
      await close();
    }
  });

  it("ends a session killed during the hold once the host is released", async () => {
    const { app, hostId, addSession, close } = await setup();
    try {
      const id = addSession("a");
      const step = runningStep(app, hostId);
      await apply(app, hostId);

      const res = await app.inject({ method: "DELETE", url: `/api/sessions/${id}` });
      expect(res.statusCode).toBeLessThan(300);
      expect(agentState.events).toEqual([]);

      step.release();
      await step.request;
      await finished(app, hostId);
      await vi.waitFor(() =>
        expect(agentState.events).toEqual(["terminated", "apply", "terminated"]),
      );
    } finally {
      await close();
    }
  });

  it("does not call a session lost that was already unknown before", async () => {
    const { app, hostId, addSession, close } = await setup();
    try {
      const id = addSession("old");
      agentState.aliveAfterApply = { [id]: false };
      await apply(app, hostId);
      expect(await finished(app, hostId)).toMatchObject({
        sessionCount: 1,
        lost: [],
        unchecked: [{ id, name: "old" }],
      });
    } finally {
      await close();
    }
  });

  it("refuses a session started by hand on the held host", async () => {
    const { app, hostId, project, close } = await setup();
    try {
      const step = runningStep(app, hostId);
      await apply(app, hostId);
      const res = await app.inject({
        method: "POST",
        url: "/api/sessions",
        payload: { projectId: project.id, command: "bash" },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toBe("host box is being updated");
      step.release();
      await step.request;
      await finished(app, hostId);
    } finally {
      await close();
    }
  });
});
