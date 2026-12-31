import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";
import { gitEnv } from "../../src/services/git-env.js";
import { deriveTaskBranchName } from "../../src/services/git-worktree.js";

// Same fakes as task-claim-retry-reused.test.ts: no real systemd/pty, real git.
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
const { enqueueRetry } = await import("../../src/services/task-retry.js");
const { dispatchQueuedRetry } = await import("../../src/services/task-claim-retry.js");
const { dispatchClaimedTask } = await import("../../src/services/task-claim-dispatch.js");
const { tasks } = await import("../../src/db/schema.js");
const { createWorktree } = await import("../../src/services/git-worktree.js");

const tmpDb = path.join(os.tmpdir(), `task-retry-queue-${process.pid}.db`);

function git(cwd: string, args: string[]) {
  execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
}

describe("a retry is queued, then started by the dispatch sweep", () => {
  const original = process.env.MULLION_TASK_MAX_CONCURRENT;
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    if (original === undefined) delete process.env.MULLION_TASK_MAX_CONCURRENT;
    else process.env.MULLION_TASK_MAX_CONCURRENT = original;
  });

  async function setup(issueNumber: number) {
    const app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-retry-queue-repo-"));
    git(cwd, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(cwd, "a.txt"), "a");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "initial", "--no-verify"]);
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: `retry-queue-${issueNumber}`, cwd },
    });
    const projectId = res.json().id as number;
    const [row] = app.db
      .insert(tasks)
      .values({ projectId, issueNumber, title: "t", status: "ready" })
      .returning()
      .all();
    const branchName = deriveTaskBranchName(row);
    const created = await createWorktree({ cwd, baseRef: "main", seed: branchName, branchName });
    const worktreePath = created.path as string;
    app.db
      .update(tasks)
      .set({
        status: "failed",
        failureReason: "budget exceeded after 120 minutes",
        completedAt: new Date(),
        worktreePath,
        branchName,
      })
      .where(eq(tasks.id, row.id))
      .run();
    const load = () => app.db.select().from(tasks).where(eq(tasks.id, row.id)).get()!;
    return { app, cwd, id: row.id, projectId, load };
  }

  it("puts a queued retry at the back of the queue", async () => {
    const { app, id, projectId, load } = await setup(90);
    app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: 900,
        title: "t",
        status: "ready",
        queuedAt: new Date(),
        boardOrder: 40,
      })
      .run();

    expect((await enqueueRetry(app, id)).ok).toBe(true);

    expect(load()).toMatchObject({ status: "ready", boardOrder: 41 });
    // The file shares one DB: leave nothing queued for the next test.
    app.db.delete(tasks).where(eq(tasks.projectId, projectId)).run();
    await app.close();
  });

  it("queues a retry at the concurrency cap instead of refusing it, then starts it once a slot is free", async () => {
    const { app, cwd, id, load } = await setup(91);
    const cap = app.config as { MULLION_TASK_MAX_CONCURRENT: number };
    cap.MULLION_TASK_MAX_CONCURRENT = 0;

    // A leftover park from the failed spell must not hold the retry back.
    app.db
      .update(tasks)
      .set({ rateLimitUntil: new Date(Date.now() + 3_600_000), rateLimitMessage: "limit" })
      .where(eq(tasks.id, id))
      .run();

    // Queued, not refused: the row waits in `ready`, nothing is spawned.
    expect((await enqueueRetry(app, id)).ok).toBe(true);
    expect(load()).toMatchObject({
      status: "ready",
      resumeQueued: true,
      sessionId: null,
      failureReason: null,
      completedAt: null,
      claimedAt: null,
      rateLimitUntil: null,
      rateLimitMessage: null,
    });
    expect(load().queuedAt).not.toBeNull();

    // No slot: the dispatch reports the cap and leaves the retry queued.
    const capped = await dispatchQueuedRetry(app, id);
    expect(capped).toMatchObject({ ok: false, reason: "cap", limit: 0 });
    expect(load()).toMatchObject({ status: "ready", resumeQueued: true });

    // A slot frees up: the branch is resumed and the budget clock starts now.
    cap.MULLION_TASK_MAX_CONCURRENT = 1000;
    expect((await dispatchQueuedRetry(app, id)).ok).toBe(true);
    const row = load();
    expect(row).toMatchObject({ status: "in_progress", resumeQueued: false });
    expect(row.sessionId).not.toBeNull();
    expect(row.claimedAt).not.toBeNull();
    expect(row.startedAt).not.toBeNull();

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("the sweep starts a queued retry on its own when a slot is free", async () => {
    const { app, cwd, id, load } = await setup(92);
    (app.config as { MULLION_TASK_MAX_CONCURRENT: number }).MULLION_TASK_MAX_CONCURRENT = 1000;

    await enqueueRetry(app, id);
    await vi.waitFor(
      () => {
        expect(load().status).toBe("in_progress");
        expect(load().sessionId).not.toBeNull();
      },
      { timeout: 15000 },
    );

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("keeps a queued retry and a fresh claim apart", async () => {
    const { app, cwd, id, projectId, load } = await setup(93);
    (app.config as { MULLION_TASK_MAX_CONCURRENT: number }).MULLION_TASK_MAX_CONCURRENT = 0;

    await enqueueRetry(app, id);
    expect(await dispatchClaimedTask(app, id)).toMatchObject({ ok: false, reason: "not-queued" });

    const [fresh] = app.db
      .insert(tasks)
      .values({ projectId, issueNumber: 94, title: "fresh", status: "ready", queuedAt: new Date() })
      .returning()
      .all();
    expect(await dispatchQueuedRetry(app, fresh.id)).toMatchObject({
      ok: false,
      reason: "not-queued",
    });
    expect(load()).toMatchObject({ status: "ready", resumeQueued: true });

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("resets a branchless task to ready, and refuses one that is not failed", async () => {
    const { app, cwd, id, load } = await setup(95);
    (app.config as { MULLION_TASK_MAX_CONCURRENT: number }).MULLION_TASK_MAX_CONCURRENT = 0;

    // #3807 — a branchless reset never reaches dispatchQueuedRetry, so the
    // abandoned spell's head must be cleared here. Leaving it makes a fresh
    // claim at baseSha look ahead of a commit the new tree can never match.
    // The reason stays: only autoReturnTask writes it.
    app.db
      .update(tasks)
      .set({
        branchName: null,
        lastAutoReturnReason: "review",
        roundStartHeadSha: "aaaaaaaa",
      })
      .where(eq(tasks.id, id))
      .run();
    expect(await enqueueRetry(app, id)).toMatchObject({ ok: true });
    expect(load()).toMatchObject({
      status: "ready",
      resumeQueued: false,
      lastAutoReturnReason: "review",
      roundStartHeadSha: null,
    });

    expect(await enqueueRetry(app, id)).toMatchObject({ ok: false, reason: "not-failed" });
    expect(await enqueueRetry(app, 999999)).toMatchObject({ ok: false, reason: "not-found" });

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("resumes the preserved branch of a cancelled task", async () => {
    const { app, cwd, id, load } = await setup(96);
    (app.config as { MULLION_TASK_MAX_CONCURRENT: number }).MULLION_TASK_MAX_CONCURRENT = 0;
    app.db
      .update(tasks)
      .set({ status: "cancelled", failureReason: "GitHub issue was closed" })
      .where(eq(tasks.id, id))
      .run();
    expect(await enqueueRetry(app, id)).toMatchObject({ ok: true });
    expect(load()).toMatchObject({ status: "ready", failureReason: null, resumeQueued: true });
    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("clears a stale needsHumanReason and ciHoldNote when dispatchQueuedRetry claims the row", async () => {
    const { app, cwd, id, load } = await setup(96);
    const cap = app.config as { MULLION_TASK_MAX_CONCURRENT: number };
    cap.MULLION_TASK_MAX_CONCURRENT = 0;

    expect((await enqueueRetry(app, id)).ok).toBe(true);
    app.db
      .update(tasks)
      .set({
        needsHumanReason: "ci-unfixable",
        ciHoldNote: "test-merge — dependency-audit fails on base",
      })
      .where(eq(tasks.id, id))
      .run();

    cap.MULLION_TASK_MAX_CONCURRENT = 1000;
    expect((await dispatchQueuedRetry(app, id)).ok).toBe(true);
    expect(load()).toMatchObject({
      status: "in_progress",
      needsHumanReason: null,
      ciHoldNote: null,
    });

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });

  it("snapshots the resumed worktree head as the round start, not the previous spell's", async () => {
    const { app, cwd, id, load } = await setup(97);
    (app.config as { MULLION_TASK_MAX_CONCURRENT: number }).MULLION_TASK_MAX_CONCURRENT = 1000;

    // The failed spell committed past the head the last review covered and
    // past the previous round's start. Inheriting either column would make
    // a rate-limited retry with no new commit look ahead.
    const worktreePath = load().worktreePath as string;
    fs.writeFileSync(path.join(worktreePath, "b.txt"), "b");
    git(worktreePath, ["add", "-A"]);
    git(worktreePath, ["commit", "-m", "failed spell committed", "--no-verify"]);
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: worktreePath,
      encoding: "utf8",
      env: gitEnv(),
    }).trim();

    app.db
      .update(tasks)
      .set({
        lastAutoReturnReason: "review",
        roundStartHeadSha: "aaaaaaaa",
        lastReviewedHeadSha: "reviewed",
        autoReturnRounds: 1,
      })
      .where(eq(tasks.id, id))
      .run();

    expect((await enqueueRetry(app, id)).ok).toBe(true);
    // Queued, not snapshotted: the reservation is sync and the checkout
    // this spell starts from is not known until dispatch resumes it.
    expect(load().roundStartHeadSha).toBe("aaaaaaaa");
    expect(load().lastAutoReturnReason).toBe("review");

    expect((await dispatchQueuedRetry(app, id)).ok).toBe(true);
    const row = load();
    // git status records a 7-char hash; a fallback to lastReviewedHeadSha
    // or the previous spell's start would land one of those two instead.
    expect(row.roundStartHeadSha).toBe(head.slice(0, 7));
    expect(row.lastAutoReturnReason).toBe("review");

    fs.rmSync(cwd, { recursive: true, force: true });
    await app.close();
  });
});
