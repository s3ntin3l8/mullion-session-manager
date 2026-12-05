// A follow-up round with commits past base and a dirty tree is not ready to
// review (#3553). Real git: the status read is the behavior under test.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitEnv } from "../../src/services/git-env.js";
import { mockNodePtyFactory, mockSessionInfo } from "../helpers/task-reconciler-harness.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn((file: string, args: string[] = [], options?: unknown) => {
      if (file === "git") return actual.spawn(file, args, options as ChildProcess.SpawnOptions);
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

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { tasks } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");
const { buildUncommittedNudge } = await import("../../src/services/task-nudge.js");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "dirty-worktree-"));
// Low-entropy on purpose — a realistic 40-char hex string trips detect-secrets.
const BASE_SHA = "0000000111122223333444455556666777788889";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv() }).trim();
}

function initRepo(): { work: string; branch: string } {
  const work = path.join(root, `work-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const branch = "mullion/task-dirty";
  fs.mkdirSync(work);
  execFileSync("git", ["init", "-q", "-b", branch, work], { env: gitEnv() });
  fs.writeFileSync(path.join(work, "README.md"), "committed\n");
  git(work, ["add", "README.md"]);
  git(work, ["commit", "-q", "-m", "work past base"]);
  const head = git(work, ["rev-parse", "--short=7", "HEAD"]);
  if (BASE_SHA.startsWith(head)) throw new Error(`fixture base collides with HEAD ${head}`);
  return { work, branch };
}

describe("dirty follow-up worktree (#3553)", () => {
  // test/setup.ts gives every test file its own temp DATABASE_URL.
  beforeAll(() => vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true"));
  afterAll(() => {
    closeDb();
    fs.rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });
  afterEach(() => vi.restoreAllMocks());

  async function setup(fields: Record<string, unknown> = {}) {
    const app = await buildApp();
    const projectId = (
      await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
      })
    ).json().id as number;
    const sessionId = (
      await app.inject({
        method: "POST",
        url: "/api/sessions",
        payload: { projectId, command: "bash" },
      })
    ).json().id as number;
    const [row] = app.db
      .insert(tasks)
      .values({
        projectId,
        title: "t",
        status: "in_progress",
        sessionId,
        claimedAt: new Date(),
        baseSha: BASE_SHA,
        ...fields,
      })
      .returning()
      .all();
    // A worker whose turn just finished.
    mockSessionInfo(app, () => ({ lastTurnEndedAt: Date.now() }));
    return { app, taskId: row.id };
  }

  const getTask = (app: Awaited<ReturnType<typeof buildApp>>, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;

  it("names at most twenty paths and counts the rest", () => {
    const paths = Array.from({ length: 21 }, (_, i) => `scratch-${i}.txt`);
    const text = buildUncommittedNudge("mullion/task-dirty", paths);
    expect(text).toContain("on mullion/task-dirty");
    expect(text).toContain("- scratch-0.txt");
    expect(text).toContain("- scratch-19.txt");
    expect(text).not.toContain("- scratch-20.txt");
    expect(text).toContain("- … and 1 more");
  });

  it("asks the worker to commit a dirty tree that already has commits past base", async () => {
    const { work, branch } = initRepo();
    fs.writeFileSync(path.join(work, "scratch.txt"), "leftover\n");
    const { app, taskId } = await setup({ branchName: branch, worktreePath: work });
    const prompts: string[] = [];
    const reseed = await import("../../src/services/task-reseed.js");
    vi.spyOn(reseed, "promptLiveTaskWorker").mockImplementation(async (_app, _task, prompt) => {
      prompts.push(prompt);
      return "typed";
    });

    await reconcileTasks(app);

    const row = getTask(app, taskId);
    expect(row.status).toBe("in_progress");
    expect(row.needsHumanReason).toBeNull();
    expect(row.nudgeCount).toBe(1);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("scratch.txt");
    expect(prompts[0]).toContain(branch);
    expect(git(work, ["status", "--porcelain"])).toContain("scratch.txt");
    await app.close();
  });

  it("parks for a human once the nudge budget for this spell is spent", async () => {
    const { work, branch } = initRepo();
    fs.writeFileSync(path.join(work, "scratch.txt"), "leftover\n");
    const claimedAt = new Date(Date.now() - 30 * 60_000);
    const { app, taskId } = await setup({
      branchName: branch,
      worktreePath: work,
      claimedAt,
      nudgeCount: 2,
      lastNudgedAt: new Date(Date.now() - 20 * 60_000),
    });
    const reseed = await import("../../src/services/task-reseed.js");
    const prompt = vi.spyOn(reseed, "promptLiveTaskWorker");

    await reconcileTasks(app);

    const row = getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBe("dirty-worktree");
    expect(prompt).not.toHaveBeenCalled();
    expect(git(work, ["status", "--porcelain"])).toContain("scratch.txt");
    await app.close();
  });

  it("parks when the session can no longer take a nudge", async () => {
    const { work, branch } = initRepo();
    fs.writeFileSync(path.join(work, "scratch.txt"), "leftover\n");
    const { app, taskId } = await setup({ branchName: branch, worktreePath: work });

    await reconcileTasks(app);

    const row = getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBe("dirty-worktree");
    expect(git(work, ["status", "--porcelain"])).toContain("scratch.txt");
    await app.close();
  });

  it("advances a clean tree with commits past base, with no human reason", async () => {
    const { work, branch } = initRepo();
    const { app, taskId } = await setup({ branchName: branch, worktreePath: work });

    await reconcileTasks(app);

    const row = getTask(app, taskId);
    expect(row.status).toBe("reviewing");
    expect(row.needsHumanReason).toBeNull();
    await app.close();
  });
});
