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
import { createTaskGitRepo } from "../helpers/task-retry-fixture.js";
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
const { checkTaskWorktree, repairTaskWorktree } =
  await import("../../src/services/git-task-worktree.js");
const { deriveWorktreePath } = await import("../../src/services/git-worktree.js");
const { reseedTaskIfSessionExited } = await import("../../src/services/task-reseed.js");

const BRANCH = "mullion/task-1-broken";

function fixture() {
  const cwd = fs.realpathSync(createTaskGitRepo("tasks-broken-wt-"));
  onTestFinished(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.appendFileSync(path.join(cwd, ".git", "info", "exclude"), "/.mullion-worktrees/\n");
  const worktree = deriveWorktreePath(cwd, BRANCH);
  git(cwd, ["worktree", "add", "-b", BRANCH, worktree]);
  fs.writeFileSync(path.join(worktree, "work.txt"), "unpushed");
  git(worktree, ["add", "-A"]);
  git(worktree, ["commit", "-m", "work", "--no-verify"]);
  const main = () => ({
    branch: git(cwd, ["branch", "--show-current"]),
    head: git(cwd, ["rev-parse", "HEAD"]),
    status: git(cwd, ["status", "--porcelain"]),
  });
  return { cwd, worktree, tip: git(worktree, ["rev-parse", "HEAD"]), main };
}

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
});

describe("checkTaskWorktree (#4379)", () => {
  it("calls an intact worktree usable, dirty or mid-rebase, and touches nothing", async () => {
    const t = fixture();
    fs.writeFileSync(path.join(t.worktree, "work.txt"), "uncommitted");
    expect(await checkTaskWorktree(t.worktree, t.cwd)).toEqual({ state: "usable" });

    git(t.worktree, ["commit", "-am", "second", "--no-verify"]);
    // Stops at the first commit, leaving a detached HEAD.
    git(t.worktree, ["-c", "sequence.editor=sed -i.bak 1s/pick/edit/", "rebase", "-i", "HEAD~2"]);
    expect(git(t.worktree, ["branch", "--show-current"])).toBe("");
    expect(await checkTaskWorktree(t.worktree, t.cwd)).toEqual({ state: "usable" });
  });

  it("is not fooled by a folder that only sits inside the project checkout", async () => {
    const t = fixture();
    const plain = path.join(t.cwd, ".mullion-worktrees", "plain");
    fs.mkdirSync(plain);
    fs.writeFileSync(path.join(plain, "f"), "x");
    expect(await checkTaskWorktree(plain, t.cwd)).toMatchObject({
      state: "broken",
      content: "files",
    });
    expect(await checkTaskWorktree(t.cwd, t.cwd)).toEqual({
      state: "broken",
      content: "main-checkout",
    });
    const link = path.join(t.cwd, ".mullion-worktrees", "link");
    fs.symlinkSync(t.worktree, link);
    expect(await checkTaskWorktree(link, t.cwd)).toEqual({ state: "usable" });
  });

  it("does not look into or move a folder outside .mullion-worktrees", async () => {
    const t = fixture();
    const outside = path.join(t.cwd, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "f"), "x");
    expect(await checkTaskWorktree(outside, t.cwd)).toEqual({
      state: "broken",
      content: "files",
      entries: [],
    });
    expect(await repairTaskWorktree(t.cwd, outside, "mullion/task-1-x")).toEqual({
      outcome: "failed",
      detail: "it is not the folder of this task's worktree",
    });
    expect(fs.readdirSync(outside)).toEqual(["f"]);
  });

  it("does not call a broken folder usable when the project folder is gone", async () => {
    const t = fixture();
    const gone = path.join(t.cwd, "no-such-project");
    const worktree = path.join(gone, ".mullion-worktrees", "w");
    expect(await checkTaskWorktree(worktree, gone)).toEqual({ state: "no-repository" });
  });
});
