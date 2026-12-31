// #3809 / #3841 — auto-return and Reject rounds keep their own prompts
// through parkRateLimitedTask → enqueueTask → dispatchQueuedRetry.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import type * as RetryHost from "../../src/services/task-retry-host.js";
import { eq } from "drizzle-orm";
import { gitEnv } from "../../src/services/git-env.js";
import { deriveTaskBranchName } from "../../src/services/git-worktree.js";

// Same fakes as task-retry-queue.test.ts: no real systemd/pty, real git.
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
// A re-placed resume: the test below flips `replaceRetry.on` so the retry's
// host decision says "replace" (onto the same host, checked out from origin).
const replaceRetry = vi.hoisted(() => ({ on: false, calls: 0 }));
vi.mock("../../src/services/task-retry-host.js", async (importOriginal) => {
  const actual = await importOriginal<typeof RetryHost>();
  return {
    ...actual,
    decideRetryHost: async (...args: Parameters<typeof actual.decideRetryHost>) => {
      if (!replaceRetry.on) return actual.decideRetryHost(...args);
      replaceRetry.calls += 1;
      return {
        kind: "replace" as const,
        hostId: args[1].originalHostId,
        placement: { needsCheckout: false } as never,
      };
    },
  };
});
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks, sessions, projects } = await import("../../src/db/schema.js");
const { enqueueTask, dispatchQueuedRetry } = await import("../../src/services/task-claim.js");
const { enqueueRetry } = await import("../../src/services/task-retry.js");
const { autoReturnTask } = await import("../../src/services/task-reconciler-auto-return.js");
const { parkRateLimitedTask, parkResumeSeed } =
  await import("../../src/services/task-rate-limit-park.js");
const { waitForTaskRunning } = await import("../helpers/retry-task.js");
const { createWorktree } = await import("../../src/services/git-worktree.js");
const rateLimitReset = await import("../../src/services/rate-limit-reset.js");
const sessionLifecycle = await import("../../src/services/session-lifecycle.js");

const tmpDb = path.join(os.tmpdir(), `task-claim-park-resume-${process.pid}.db`);

function git(cwd: string, args: string[]) {
  execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
}

describe("a rate-limit park resumes its parked round (#3809)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });
  // Closed even when a test fails, so a leftover app cannot hold the hooks
  // socket for the next one.
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  /** A task in review with a real worktree and an exited worker session. */
  async function setup(name: string) {
    const app = await buildApp();
    // Earlier tests' rows stay in_progress in the shared DB.
    (app.config as { MULLION_TASK_MAX_CONCURRENT: number }).MULLION_TASK_MAX_CONCURRENT = 1000;
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-park-resume-repo-"));
    git(cwd, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(cwd, "a.txt"), "a");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "initial", "--no-verify"]);
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name, cwd },
    });
    const projectId = res.json().id as number;
    const [row] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "Update the parser",
        body: "Preserve whitespace in quoted values.",
        status: "ready",
        agent: "claude",
      })
      .returning()
      .all();
    const branchName = deriveTaskBranchName(row);
    const created = await createWorktree({ cwd, baseRef: "main", seed: branchName, branchName });
    const session = app.db
      .insert(sessions)
      .values({ projectId, command: "claude", status: "exited" })
      .returning()
      .get();
    app.db
      .update(tasks)
      .set({
        status: "reviewing",
        sessionId: session.id,
        worktreePath: created.path as string,
        branchName,
        agentCommand: "claude",
        claimedAt: new Date(),
      })
      .where(eq(tasks.id, row.id))
      .run();
    const load = () => app.db.select().from(tasks).where(eq(tasks.id, row.id)).get()!;
    const project = app.db.select().from(projects).where(eq(projects.id, projectId)).get()!;
    const spawn = vi.spyOn(sessionLifecycle, "createSessionRecord");
    const lastPrompt = () => spawn.mock.calls.at(-1)?.[1].initialPrompt;
    const cleanup = async () => {
      spawn.mockRestore();
      fs.rmSync(cwd, { recursive: true, force: true });
      await app.close();
    };
    cleanups.push(cleanup);
    const lastModel = () => spawn.mock.calls.at(-1)?.[1].model;
    return { app, id: row.id, project, cwd, load, lastPrompt, lastModel };
  }

  /** The round's worker hits its quota: park it, then claim it back and resume. */
  async function parkAndResume(ctx: Awaited<ReturnType<typeof setup>>) {
    const { app, id, load } = ctx;
    const reset = new Date(Date.now() + 60 * 60 * 1000);
    const resetSpy = vi
      .spyOn(rateLimitReset, "readSessionRateLimitReset")
      .mockResolvedValue({ reset, failure: null, resetFailure: null } as never);
    // The round's session already ended its turn (no terminate needed).
    app.db
      .update(sessions)
      .set({ status: "exited" })
      .where(eq(sessions.id, load().sessionId!))
      .run();
    app.db.update(tasks).set({ lastRateLimitAt: new Date() }).where(eq(tasks.id, id)).run();
    expect(await parkRateLimitedTask(app, load(), load().sessionId!, load().projectId)).toBe(true);
    resetSpy.mockRestore();
    expect(load()).toMatchObject({ status: "ready", resumeQueued: true });

    // The claim's reservation clears every other park sign…
    expect((await enqueueTask(app, id, { auto: false })).ok).toBe(true);
    expect(load()).toMatchObject({ failureReason: null, rateLimitUntil: null });
    // …and the queued resume is started (by the sweep, or by this call).
    if (load().status === "claimed") await dispatchQueuedRetry(app, id);
    await waitForTaskRunning(app, id);
  }

  it("a park during a carried-approval round resumes with that text and keeps the approval", async () => {
    const ctx = await setup("park-carried");
    const seed = "CI ROUND: apply the two nits";
    expect(
      (
        await autoReturnTask(ctx.app, ctx.load(), ctx.project, {
          reason: "ci",
          carryApproval: true,
          seedPrompt: async () => seed,
        })
      ).ok,
    ).toBe(true);
    const carried = ctx.load().approvalCarriedAt;
    expect(carried).not.toBeNull();
    expect(ctx.load().resumeSeedPrompt).toBe(seed);

    await parkAndResume(ctx);

    expect(ctx.lastPrompt()).toBe(seed);
    const row = ctx.load();
    expect(row.approvalCarriedAt?.getTime()).toBe(carried!.getTime());
    // The round is still running: a second park would resume it again.
    expect(row.resumeSeedPrompt).toBe(seed);
  });

  // Issue #4016 — re-entering in_progress takes a host slot again, so the
  // round must record the host (a NULL would run uncounted against its cap).
  it("an auto-return round holds a host slot, and a rolled-back one gives it up", async () => {
    const ctx = await setup("auto-return-slot");
    expect(ctx.load().workerHostId).toBeNull();
    expect(
      (
        await autoReturnTask(ctx.app, ctx.load(), ctx.project, {
          reason: "review",
          seedPrompt: async () => "REVIEW FEEDBACK: fix it",
        })
      ).ok,
    ).toBe(true);
    expect(ctx.load()).toMatchObject({ status: "in_progress", workerHostId: "local" });

    // A round whose re-seed fails rolls back to reviewing, which holds no slot.
    ctx.app.db
      .update(tasks)
      .set({ status: "reviewing", workerHostId: null, autoReturnRounds: 0 })
      .where(eq(tasks.id, ctx.id))
      .run();
    // No worktree on the row handed in: the re-seed has nowhere to spawn.
    const noWorktree = { ...ctx.load(), worktreePath: null };
    expect(
      (
        await autoReturnTask(ctx.app, noWorktree, ctx.project, {
          reason: "review",
          seedPrompt: async () => "REVIEW FEEDBACK: again",
        })
      ).ok,
    ).toBe(false);
    expect(ctx.load()).toMatchObject({ status: "reviewing", workerHostId: null });
  });

  it("a park during a review-feedback round resumes with that round's findings", async () => {
    const ctx = await setup("park-review");
    const seed = "REVIEW FEEDBACK: fix the null check";
    expect(
      (
        await autoReturnTask(ctx.app, ctx.load(), ctx.project, {
          reason: "review",
          seedPrompt: async () => seed,
        })
      ).ok,
    ).toBe(true);

    await parkAndResume(ctx);

    expect(ctx.lastPrompt()).toBe(seed);
    expect(ctx.load().approvalCarriedAt).toBeNull();
  });

  it("a resumed round spawns on its roundModels entry; a Reject seed keeps the default (#4165)", async () => {
    const ctx = await setup("park-round-model");
    const patch = (roundModels: object) =>
      ctx.app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { taskMaster: { roundModels } },
      });
    await patch({ ci: { claude: "sonnet" } });
    try {
      await autoReturnTask(ctx.app, ctx.load(), ctx.project, {
        reason: "ci",
        carryApproval: true,
        seedPrompt: async () => "CI ROUND",
      });
      await parkAndResume(ctx);
      expect(ctx.lastModel()).toBe("sonnet");

      // Reject stores a seed with no round reason.
      ctx.app.db.update(tasks).set({ status: "reviewing" }).where(eq(tasks.id, ctx.id)).run();
      const res = await ctx.app.inject({
        method: "POST",
        url: `/api/tasks/${ctx.id}/reject`,
        payload: { feedback: "please redo" },
      });
      expect(res.statusCode).toBe(200);
      await parkAndResume(ctx);
      expect(ctx.lastPrompt()).toContain("please redo");
      expect(ctx.lastModel()).toBeUndefined();
    } finally {
      await patch({});
    }
  });

  async function parkAndReplace(ctx: Awaited<ReturnType<typeof setup>>) {
    // A re-placed resume checks the branch out from origin on a host that has
    // no checkout of it: give the repo an origin holding the branch, and drop
    // this host's own checkout.
    const { branchName, worktreePath } = ctx.load();
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "task-park-resume-origin-"));
    git(bare, ["init", "--bare"]);
    git(ctx.cwd, ["remote", "add", "origin", bare]);
    git(ctx.cwd, ["push", "--no-verify", "origin", branchName!]);
    git(ctx.cwd, ["worktree", "remove", "--force", worktreePath!]);
    const calls = replaceRetry.calls;
    replaceRetry.on = true;
    try {
      await parkAndResume(ctx);
    } finally {
      replaceRetry.on = false;
      fs.rmSync(bare, { recursive: true, force: true });
    }

    expect(replaceRetry.calls).toBeGreaterThan(calls);
  }

  it.each([
    { outcome: "drops a seed that names the old worktree", namesOldWorktree: true },
    { outcome: "replays a seed without host paths", namesOldWorktree: false },
  ])("a re-placed park resume $outcome", async ({ namesOldWorktree }) => {
    const ctx = await setup("park-replaced");
    const seed = namesOldWorktree
      ? `CI ROUND: work in ${ctx.load().worktreePath}`
      : "CI ROUND: apply the two nits";
    await autoReturnTask(ctx.app, ctx.load(), ctx.project, {
      reason: "ci",
      carryApproval: true,
      seedPrompt: async () => seed,
    });
    expect(ctx.load().approvalCarriedAt).not.toBeNull();

    await parkAndReplace(ctx);

    if (namesOldWorktree) {
      expect(ctx.lastPrompt()).toContain("This is a retry");
      expect(ctx.lastPrompt()).not.toContain(seed);
      expect(ctx.load()).toMatchObject({ resumeSeedPrompt: null, approvalCarriedAt: null });
    } else {
      expect(ctx.lastPrompt()).toBe(seed);
      expect(ctx.load().resumeSeedPrompt).toBe(seed);
      expect(ctx.load().approvalCarriedAt).not.toBeNull();
    }
  });

  it("a replayed seed on an agent with no initial-prompt channel is logged, not dropped silently", () => {
    const warn = vi.fn();
    const app = { log: { warn } } as never;
    const reservation = { id: 1, resumeSeedPrompt: "ROUND", worktreePath: null };

    expect(parkResumeSeed(app, "bash", { kind: "original" }, reservation)).toEqual({
      resumeSeed: "ROUND",
      roundResume: {},
    });
    expect(warn).toHaveBeenCalledTimes(1);
    parkResumeSeed(app, "claude", { kind: "original" }, reservation);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("a failed-task Retry gets the retry prompt, drops the marker and the carried approval", async () => {
    const ctx = await setup("retry-failed");
    const seed = "CI ROUND: stale";
    await autoReturnTask(ctx.app, ctx.load(), ctx.project, {
      reason: "ci",
      carryApproval: true,
      seedPrompt: async () => seed,
    });
    // Parked and resumed (the marker survives that claim), then the resumed
    // worker fails: a human Retry follows.
    await parkAndResume(ctx);
    expect(ctx.load().resumeSeedPrompt).toBe(seed);
    ctx.app.db
      .update(tasks)
      .set({ status: "failed", completedAt: new Date(), failureReason: "session exited" })
      .where(eq(tasks.id, ctx.id))
      .run();

    const patch = (roundModels: object) =>
      ctx.app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { taskMaster: { roundModels } },
      });
    await patch({ ci: { claude: "sonnet" } });
    cleanups.unshift(async () => void (await patch({})));
    expect((await enqueueRetry(ctx.app, ctx.id)).ok).toBe(true);
    expect(ctx.load().resumeSeedPrompt).toBeNull();
    // The reason outlives the seed, and must not pick a model on its own.
    expect(ctx.load().resumeRoundReason).toBe("ci");
    if (ctx.load().status === "claimed") await dispatchQueuedRetry(ctx.app, ctx.id);
    await waitForTaskRunning(ctx.app, ctx.id);

    expect(ctx.lastPrompt()).toContain("This is a retry");
    expect(ctx.lastPrompt()).not.toContain(seed);
    expect(ctx.lastModel()).toBeUndefined();
    expect(ctx.load()).toMatchObject({ resumeSeedPrompt: null, approvalCarriedAt: null });
  });

  it.each([
    { scenario: "on the same host", replace: false, conventionalCommitTitles: true },
    { scenario: "across hosts with a title path", replace: true, conventionalCommitTitles: true },
    {
      scenario: "across hosts without a title path",
      replace: true,
      conventionalCommitTitles: false,
    },
  ])("a rate-limit park after Reject resumes $scenario", async (opts) => {
    const ctx = await setup("park-reject");
    ctx.app.db
      .update(projects)
      .set({ conventionalCommitTitles: opts.conventionalCommitTitles })
      .where(eq(projects.id, ctx.project.id))
      .run();
    ctx.app.db
      .update(tasks)
      .set({ resumeSeedPrompt: "OLD ROUND", approvalCarriedAt: new Date() })
      .where(eq(tasks.id, ctx.id))
      .run();

    const res = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${ctx.id}/reject`,
      payload: { feedback: "please redo" },
    });

    expect(res.statusCode).toBe(200);
    expect(ctx.load().approvalCarriedAt).toBeNull();
    const seed = ctx.load().resumeSeedPrompt;
    expect(seed).toContain("A human reviewed this task and requested changes:\n\nplease redo");
    expect(seed).toContain("as a Mullion Task Master worker.");
    expect(seed).toContain(`git worktree at ${ctx.load().worktreePath}`);
    expect(seed).toContain(`on branch ${ctx.load().branchName}`);
    expect(seed).toContain("Update the parser\n\nPreserve whitespace in quoted values.");
    const titleFile = `task-${ctx.id}.title`;
    if (opts.conventionalCommitTitles) expect(seed).toContain(titleFile);
    else expect(seed).not.toContain(titleFile);
    expect(ctx.lastPrompt()).toBe(seed);

    if (opts.replace) await parkAndReplace(ctx);
    else await parkAndResume(ctx);

    if (opts.replace) {
      expect(ctx.lastPrompt()).toContain("This is a retry");
      expect(ctx.lastPrompt()).not.toContain("please redo");
      expect(ctx.load().resumeSeedPrompt).toBeNull();
    } else {
      expect(ctx.lastPrompt()).toBe(seed);
      expect(ctx.lastPrompt()).not.toContain("This is a retry");
      expect(ctx.load().resumeSeedPrompt).toBe(seed);
    }
  });

  it("a fresh claim (no kept branch) drops a marker left on the row", async () => {
    const ctx = await setup("fresh-claim");
    ctx.app.db
      .update(tasks)
      .set({
        status: "ready",
        resumeQueued: false,
        branchName: null,
        worktreePath: null,
        sessionId: null,
        resumeSeedPrompt: "OLD ROUND",
      })
      .where(eq(tasks.id, ctx.id))
      .run();
    const cap = ctx.app.config as { MULLION_TASK_MAX_CONCURRENT: number };
    const before = cap.MULLION_TASK_MAX_CONCURRENT;
    cap.MULLION_TASK_MAX_CONCURRENT = 0;

    expect((await enqueueTask(ctx.app, ctx.id, { auto: false })).ok).toBe(true);

    expect(ctx.load()).toMatchObject({ status: "claimed", resumeSeedPrompt: null });
    cap.MULLION_TASK_MAX_CONCURRENT = before;
  });
});
