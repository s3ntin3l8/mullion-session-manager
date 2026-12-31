// #4460 — the dispatch functions recheck a proposal's approval on the row read
// that supplies the prompt, and again when they reserve. Same node-pty and
// child_process faking as task-dispatch.test.ts.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";
import { gitEnv } from "../../src/services/git-env.js";

vi.mock("../../src/services/host-git.js", async (io) =>
  (await import("../helpers/unchecked-worktree.js")).uncheckedWorktrees(io),
);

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
      const ee = new EventEmitter();
      setImmediate(() => ee.emit("exit", 0));
      return ee;
    }),
  };
});

vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { dispatchQueuedTasks, resetDispatchStateForTests } =
  await import("../../src/services/task-dispatch.js");
const { tasks, sessions } = await import("../../src/db/schema.js");
const { proposalContentSha } = await import("../../src/services/task-proposal.js");

const tmpDb = path.join(os.tmpdir(), `task-claim-dispatch-proposal-${process.pid}.db`);

function createGitRepo(): string {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-claim-dispatch-proposal-repo-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });
  git("init", "-b", "main");
  fs.writeFileSync(path.join(cwd, "a.txt"), "a");
  git("add", "-A");
  git("commit", "-m", "initial", "--no-verify");
  return cwd;
}

describe("a proposal edited after its approval (#4460)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetDispatchStateForTests();
  });

  const approved = {
    status: "ready" as const,
    queuedAt: new Date(),
    proposalState: "approved",
    approvedBodySha: proposalContentSha("t", "seen"),
    body: "seen",
  };

  async function setup() {
    process.env.MULLION_TASK_MAX_CONCURRENT = "5";
    const app = await buildApp();
    // One database for the file: a finished test's tasks must hold no slot.
    app.db.delete(tasks).run();
    const cwd = createGitRepo();
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "proposal-dispatch", cwd },
    });
    const projectId = res.json().id as number;
    const insert = (issueNumber: number, extra: Partial<typeof tasks.$inferInsert> = {}) =>
      app.db
        .insert(tasks)
        .values({ projectId, issueNumber, title: "t", ...approved, ...extra })
        .returning()
        .all()[0];
    const getTask = (taskId: number) =>
      app.db.select().from(tasks).where(eq(tasks.id, taskId)).get()!;
    const edit = (taskId: number) =>
      void app.db.update(tasks).set({ body: "unseen" }).where(eq(tasks.id, taskId)).run();
    const workers = () =>
      app.db.select().from(sessions).where(eq(sessions.projectId, projectId)).all().length;
    const close = async () => {
      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
      delete process.env.MULLION_TASK_MAX_CONCURRENT;
    };
    return { app, insert, getTask, edit, workers, close };
  }

  const sentBack = {
    status: "backlog",
    proposalState: "proposed",
    approvedBodySha: null,
    queuedAt: null,
    sessionId: null,
  };

  it("starts an unchanged approved proposal", async () => {
    const { app, insert, getTask, workers, close } = await setup();
    const task = insert(80);

    await dispatchQueuedTasks(app);

    expect(getTask(task.id).status).toBe("in_progress");
    expect(workers()).toBe(1);
    await close();
  });

  it.each([
    ["a fresh claim", "dispatchClaimedTask", {}],
    ["a queued retry", "dispatchQueuedRetry", { resumeQueued: true, branchName: "mullion/x" }],
  ] as const)(
    "does not start %s edited while the task ahead of it was dispatched",
    async (_name, _dispatch, extra) => {
      const { app, insert, getTask, edit, workers, close } = await setup();
      const first = insert(81, { boardOrder: 0, doNextAt: new Date() });
      const second = insert(82, { boardOrder: 1, queuedAt: new Date(), ...extra });
      const third = insert(84, { boardOrder: 2, queuedAt: new Date() });
      const claim = await import("../../src/services/task-claim-dispatch.js");
      const real = claim.dispatchClaimedTask;
      // The first dispatch takes no host, so the second is not put off as
      // "host-busy" and re-read by a later sweep.
      const spy = vi.spyOn(claim, "dispatchClaimedTask").mockImplementation((a, id, hooks) => {
        if (id !== first.id) return real(a, id, hooks);
        edit(second.id);
        return Promise.resolve({ ok: false, reason: "not-queued" });
      });

      await dispatchQueuedTasks(app);

      expect(spy).toHaveBeenCalled();
      expect(getTask(second.id)).toMatchObject(sentBack);
      expect(getTask(third.id).status).toBe("in_progress");
      expect(workers()).toBe(1);
      await close();
    },
  );

  it.each([
    ["a fresh claim", "dispatchClaimedTask", {}],
    ["a queued retry", "dispatchQueuedRetry", { resumeQueued: true, branchName: "mullion/x" }],
  ] as const)(
    "does not reserve %s edited after its row was read",
    async (_name, dispatch, extra) => {
      const { app, insert, getTask, edit, workers, close } = await setup();
      const task = insert(83, { queuedAt: new Date(), ...extra });
      const claim = {
        ...(await import("../../src/services/task-claim-dispatch.js")),
        ...(await import("../../src/services/task-claim-retry.js")),
      };

      const outcome = await claim[dispatch](app, task.id, {
        fileOverlap: {
          check: async () => {
            edit(task.id);
            return null;
          },
          peek: () => null,
        },
      });

      expect(outcome).toEqual({ ok: false, reason: "not-queued" });
      expect(getTask(task.id)).toMatchObject(sentBack);
      expect(workers()).toBe(0);
      await close();
    },
  );
});
