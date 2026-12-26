// #4379 — a follow-up round must not start in a task worktree that is not one
// any more: git there answers for the project's main checkout. Real git, with
// the worktree below the project as Task Master cuts it; only the session spawn
// is faked (node-pty / systemd-run).
import { describe, it, expect, vi, onTestFinished } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  createTaskProject,
  insertTaskRow,
  readTaskRow,
  stubResolveBackend,
} from "../helpers/tasks-routes-harness.js";
import { buildTestApp } from "../helpers/app.js";
import { POST } from "../helpers/inject.js";
import { projects, sessions, tasks } from "../../src/db/schema.js";
import type * as HostGit from "../../src/services/host-git.js";
import type { SessionBackend } from "../../src/services/session-backend.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));

const host = vi.hoisted(() => ({ unreachable: false }));
vi.mock("../../src/services/host-git.js", async (importOriginal) => {
  const real = await importOriginal<typeof HostGit>();
  return {
    ...real,
    checkHostTaskWorktree: (...args: Parameters<typeof real.checkHostTaskWorktree>) =>
      host.unreachable
        ? Promise.resolve({ ok: false, reason: "unreachable", detail: "no answer" })
        : real.checkHostTaskWorktree(...args),
  };
});

// Imported after the mocks: it pulls in node:child_process.
const { git } = await import("../helpers/off-branch-repo.js");
const { BRANCH, brokenWorktreeFixture: fixture } = await import("../helpers/broken-worktree.js");
const { recreateDoneTaskWorktree, discardRecreatedWorktree } =
  await import("../../src/services/task-reopen-worktree.js");
const { retryTask } = await import("../helpers/retry-task.js");
const { reseedTaskIfSessionExited } = await import("../../src/services/task-reseed.js");

/** Files left, `.git` pointing nowhere, not registered: a removal cut short. */
function halfRemove(cwd: string, worktree: string) {
  fs.rmSync(path.join(cwd, ".git", "worktrees", path.basename(worktree)), {
    recursive: true,
    force: true,
  });
}

function movedAside(worktree: string): string[] {
  return fs
    .readdirSync(path.dirname(worktree))
    .filter((name) => name.startsWith("broken-"))
    .map((name) => path.join(path.dirname(worktree), name));
}

async function setup(
  opts: { status?: "reviewing" | "done"; live?: boolean; terminate?: () => Promise<void> } = {},
) {
  const repo = fixture();
  const app = await buildTestApp();
  const projectId = await createTaskProject(app, repo.cwd, "broken-wt");
  const [old] = app.db
    .insert(sessions)
    .values({
      projectId,
      command: "claude",
      cwd: repo.worktree,
      status: opts.live ? "active" : "exited",
    })
    .returning()
    .all();
  const done = opts.status === "done";
  const task = await insertTaskRow(app, {
    projectId,
    title: "broken",
    body: "body",
    status: opts.status ?? "reviewing",
    sessionId: old.id,
    worktreePath: done ? null : repo.worktree,
    branchName: BRANCH,
    agentCommand: "claude",
    autoReturnRounds: 1,
    ...(done ? { prNumber: 7, prUrl: "https://github.com/o/r/pull/7" } : {}),
  });
  const spawned: Parameters<SessionBackend["spawn"]>[0][] = [];
  const prompt = vi.fn().mockResolvedValue({ ok: true, outputOffset: 0 });
  const terminate = vi.fn(opts.terminate ?? (() => Promise.resolve()));
  await stubResolveBackend((_hostId, real) => ({
    liveStatus: () => Promise.resolve({}),
    prompt,
    terminate,
    spawn: (o: Parameters<SessionBackend["spawn"]>[0]) => {
      spawned.push(o);
      return real.spawn(o);
    },
  }));
  const reject = () => POST(app, `/api/tasks/${task.id}/reject`, { feedback: "again" });
  return { ...repo, app, task, old, spawned, prompt, terminate, reject, projectId };
}

describe("a follow-up round on a broken task worktree (#4379)", () => {
  it("cuts an emptied folder again and leaves the main checkout alone", async () => {
    const t = await setup();
    fs.rmSync(t.worktree, { recursive: true, force: true });
    fs.mkdirSync(t.worktree);
    const before = t.main();

    const res = await t.reject();

    expect(res.statusCode).toBe(200);
    expect(t.spawned).toHaveLength(1);
    expect(t.spawned[0].cwd).toBe(t.worktree);
    expect(git(t.worktree, ["rev-parse", "--show-toplevel"])).toBe(t.worktree);
    expect(git(t.worktree, ["branch", "--show-current"])).toBe(BRANCH);
    expect(t.main()).toEqual(before);
    expect((await readTaskRow(t.app, t.task.id)).roundStartHeadSha).toBeTruthy();
    expect(t.tip.startsWith((await readTaskRow(t.app, t.task.id)).roundStartHeadSha!)).toBe(true);
  });

  it("renames a folder with files and no .git aside", async () => {
    const t = await setup();
    fs.rmSync(path.join(t.worktree, ".git"));
    fs.writeFileSync(path.join(t.worktree, "uncommitted.txt"), "keep me");

    const res = await t.reject();

    expect(res.statusCode).toBe(200);
    const [aside] = movedAside(t.worktree);
    expect(fs.readFileSync(path.join(aside, "uncommitted.txt"), "utf8")).toBe("keep me");
    expect(fs.existsSync(path.join(t.worktree, "uncommitted.txt"))).toBe(false);
    expect(git(t.worktree, ["rev-parse", "HEAD"])).toBe(t.tip);
  });

  it("starts nothing when the branch is checked out elsewhere", async () => {
    const t = await setup();
    git(t.cwd, ["worktree", "remove", "--force", t.worktree]);
    const elsewhere = path.join(t.cwd, ".mullion-worktrees", "elsewhere");
    git(t.cwd, ["worktree", "add", elsewhere, BRANCH]);

    const res = await t.reject();

    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain(t.worktree);
    expect(res.json().message).toContain("fatal:");
    expect(t.spawned).toHaveLength(0);
    const row = await readTaskRow(t.app, t.task.id);
    expect(row.status).toBe("reviewing");
    expect(row.autoReturnRounds).toBe(1);
    expect(row.needsHumanReason).toBe("off-branch");
    expect(row.ciHoldNote).toContain(t.worktree);
  });

  it("sends an approved task with a half-removed worktree to a new session", async () => {
    const t = await setup({ status: "done", live: true });
    halfRemove(t.cwd, t.worktree);

    const res = await t.reject();

    expect(res.statusCode).toBe(200);
    expect(t.terminate).toHaveBeenCalledWith(String(t.old.id));
    expect(t.prompt).not.toHaveBeenCalled();
    expect(t.spawned).toHaveLength(1);
    expect(res.json().sessionId).not.toBe(t.old.id);
    const [aside] = movedAside(t.worktree);
    expect(fs.existsSync(path.join(aside, "work.txt"))).toBe(true);
    // Git there must not act on the new worktree's branch and index.
    expect(git(aside, ["rev-parse", "--show-toplevel"])).toBe(t.cwd);
    expect(git(t.worktree, ["rev-parse", "HEAD"])).toBe(t.tip);
  });

  it("keeps an approved task's intact worktree and its uncommitted work", async () => {
    const t = await setup({ status: "done" });
    const file = path.join(t.worktree, "uncommitted.txt");
    fs.writeFileSync(file, "keep me");
    const [project] = t.app.db.select().from(projects).where(eq(projects.id, t.projectId)).all();
    const row = await readTaskRow(t.app, t.task.id);

    // A reopen that loses its claim takes nothing back.
    const recreated = await recreateDoneTaskWorktree(t.app, row, project, "test");
    expect(recreated).toMatchObject({ ok: true, worktree: { kept: true } });
    if (recreated.ok) {
      await discardRecreatedWorktree(t.app, row, project, recreated.worktree, "test");
    }
    expect(fs.readFileSync(file, "utf8")).toBe("keep me");

    expect((await t.reject()).statusCode).toBe(200);
    expect(fs.readFileSync(file, "utf8")).toBe("keep me");
    expect(movedAside(t.worktree)).toEqual([]);
  });

  it("ends a session whose cwd reaches the worktree through a symlink", async () => {
    const t = await setup({ status: "done", live: true });
    const alias = `${t.cwd}-alias`;
    // "junction" needs no privilege on Windows and is ignored elsewhere.
    fs.symlinkSync(t.cwd, alias, "junction");
    onTestFinished(() => fs.rmSync(alias, { force: true }));
    t.app.db
      .update(sessions)
      .set({ cwd: path.join(alias, path.relative(t.cwd, t.worktree)) })
      .where(eq(sessions.id, t.old.id))
      .run();
    halfRemove(t.cwd, t.worktree);

    expect((await t.reject()).statusCode).toBe(200);

    expect(t.terminate).toHaveBeenCalledWith(String(t.old.id));
    expect(movedAside(t.worktree)).toHaveLength(1);
  });

  it("refuses, leaving the folder, when the old session cannot be ended", async () => {
    const t = await setup({
      status: "done",
      live: true,
      terminate: () => Promise.reject(new Error("stuck")),
    });
    halfRemove(t.cwd, t.worktree);
    const files = fs.readdirSync(t.worktree);

    const res = await t.reject();

    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("could not be ended");
    expect(t.spawned).toHaveLength(0);
    expect(fs.readdirSync(t.worktree)).toEqual(files);
    expect(movedAside(t.worktree)).toEqual([]);
    const [old] = t.app.db.select().from(sessions).where(eq(sessions.id, t.old.id)).all();
    expect(old.status).toBe("active");
    expect((await readTaskRow(t.app, t.task.id)).status).toBe("done");
  });

  it("neither starts nor fails when the host does not answer, and does on a later try", async () => {
    const t = await setup();
    fs.rmSync(t.worktree, { recursive: true, force: true });
    t.app.db.update(tasks).set({ status: "in_progress" }).where(eq(tasks.id, t.task.id)).run();
    const [project] = t.app.db.select().from(projects).where(eq(projects.id, t.projectId)).all();
    const row = await readTaskRow(t.app, t.task.id);
    const onFailure = vi.fn();
    const start = () =>
      reseedTaskIfSessionExited(t.app, row, project, "go on", "test", { onFailure });

    host.unreachable = true;
    onTestFinished(() => {
      host.unreachable = false;
    });
    expect(await start()).toBe(false);
    expect(onFailure).toHaveBeenCalledWith({ hostTransient: true });
    expect(t.spawned).toHaveLength(0);
    expect((await readTaskRow(t.app, t.task.id)).status).toBe("in_progress");

    host.unreachable = false;
    expect(await start()).toBe(true);
    expect(t.spawned).toHaveLength(1);
  });

  it("does not retry into a worktree it could not check", async () => {
    // The file's earlier tasks stay running and count against the cap.
    vi.stubEnv("MULLION_TASK_MAX_CONCURRENT", "1000");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const t = await setup();
    t.app.db.update(tasks).set({ status: "failed" }).where(eq(tasks.id, t.task.id)).run();

    host.unreachable = true;
    onTestFinished(() => {
      host.unreachable = false;
    });
    const outcome = await retryTask(t.app, t.task.id);

    expect(outcome).toMatchObject({ ok: false, reason: "worktree-failed" });
    expect(t.spawned).toHaveLength(0);
    const row = await readTaskRow(t.app, t.task.id);
    expect(row.status).toBe("failed");
    expect(row.failureReason).toContain("could not be checked");
  });
});
