// #4621 — the parts of a feature build, end to end through the control-socket ops:
// a real repository with a bare origin, GitHub's API replaced by the fake below.
import type * as ChildProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ask,
  cleanupControlSocketEnv,
  createControlSocketPtyMock,
  enableControlSocketAuthEnv,
  mockControlSocketChildProcess,
  sessionScopeSocket,
  TEST_TOKEN,
} from "../helpers/control-socket.js";

interface FakePr {
  number: number;
  htmlUrl: string;
  nodeId: string;
  title: string;
  draft: boolean;
  head: string;
  baseRef: string;
  state: "open" | "closed";
  merged: boolean;
}
const gh = vi.hoisted(() => ({
  prs: [] as unknown[],
  loseAnswer: false,
  deleted: [] as string[],
  // The epic's sub-issues, or null while GitHub cannot be read.
  subIssues: [] as unknown[] | null,
}));
const prs = gh.prs as FakePr[];

const ptyMock = createControlSocketPtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
// Real git, and nothing else: no systemd scope may start from a test.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  const fake = mockControlSocketChildProcess(actual);
  const spawn = (cmd: string, ...rest: unknown[]) =>
    (cmd === "git" ? actual.spawn : fake.spawn)(cmd, ...(rest as [string[], object]));
  return { ...actual, spawn };
});
vi.mock("../../src/services/host-git.js", async (io) => ({
  ...(await io<object>()),
  resolveRepoRef: async () => ({ owner: "o", repo: "r" }),
}));
vi.mock("../../src/services/github-request.js", async (io) => ({
  ...(await io<object>()),
  githubRequest: async () => {
    if (gh.subIssues === null) throw new Error("GitHub is down");
    return gh.subIssues;
  },
}));
vi.mock("../../src/services/github-integration.js", async (io) => ({
  ...(await io<object>()),
  resolveGitHubToken: async () => "tok",
  resolveWorkflowWriteToken: async () => ({ ok: true, token: "elevated" }),
}));
vi.mock("../../src/services/github-write.js", async (io) => ({
  ...(await io<object>()),
  createPullRequest: async (
    _t: string,
    _o: string,
    _r: string,
    { title, head, base, draft }: { title: string; head: string; base: string; draft: boolean },
  ) => {
    const number = gh.prs.length + 1;
    const htmlUrl = `https://github.com/o/r/pull/${number}`;
    const state = { state: "open", merged: false };
    gh.prs.push({ number, htmlUrl, nodeId: "n", title, draft, head, baseRef: base, ...state });
    if (gh.loseAnswer) throw new Error("socket hang up");
    return { number, htmlUrl, nodeId: "n" };
  },
  findPullRequestByHead: async (_t: string, _o: string, _r: string, head: string) => {
    if (gh.loseAnswer && prs.length > 0) throw new Error("socket hang up");
    return prs.find((pr) => `o:${pr.head}` === head && pr.state === "open") ?? null;
  },
  getPullRequestByNumber: async (_t: string, _o: string, _r: string, n: number) => prs[n - 1],
  updatePullRequestTitle: async (_t: string, _o: string, _r: string, n: number, title: string) => {
    prs[n - 1]!.title = title;
  },
  removeLabel: async () => {},
  deleteRemoteBranch: async (_t: string, _o: string, _r: string, branch: string) => {
    gh.deleted.push(branch);
  },
}));

const { execFileSync } = await import("node:child_process");
const { gitEnv } = await import("../../src/services/git-env.js");
const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { sessionMessages, sessions, sessionUsage, taskParts, tasks } =
  await import("../../src/db/schema.js");
const { notePartPrMerged, processTaskParts } = await import("../../src/services/task-part-push.js");
const { restartParts } = await import("../../src/services/task-parts.js");

const FEATURE = "mullion/task-1-feature";

describe("parts of a feature build (#4621)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-parts-"));
  const clone = path.join(root, "clone");
  const worktree = path.join(root, "feature");
  let app: Awaited<ReturnType<typeof buildApp>>;
  let projectId: number;
  let orchestrator: number;
  let taskId: number;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8", stdio: "pipe" }).trim();
  const commit = (cwd: string, file: string, text = file) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), text);
    git(cwd, "add", "-A");
    git(cwd, "commit", "--no-verify", "-m", `feat: ${file}`);
    return git(cwd, "rev-parse", "HEAD");
  };
  const onOrigin = (branch: string) => git(clone, "ls-remote", "origin", branch).split("\t")[0];
  const api = (method: "POST" | "GET" | "DELETE", url: string, payload?: object) =>
    app.inject({ method, url, payload, headers: { authorization: `Bearer ${TEST_TOKEN}` } });

  /** One op as this session, over its own scoped connection. */
  async function op(sessionId: number, name: string, body: Record<string, unknown> = {}) {
    const socket = await sessionScopeSocket(app, app.pty.get(String(sessionId))!.hookToken);
    const reply = await ask(socket, name, body);
    socket.destroy();
    return reply as {
      ok: boolean;
      status?: number;
      error?: string;
      result: { id: number; prNumber: number; parts: { key: string; state: string }[] };
    };
  }
  const plan = (...keys: string[]) =>
    op(orchestrator, "tasks.parts_set", { parts: keys.map((key) => ({ key, title: key })) });
  async function spawnPart(part: string) {
    const reply = await op(orchestrator, "sessions.spawn_child", { command: "bash", part });
    if (!reply.ok) throw new Error(reply.error);
    const id = reply.result.id;
    const row = app.db.select().from(sessions).where(eq(sessions.id, id)).get()!;
    return { id, cwd: row.cwd!, branch: row.worktreeBranch! };
  }
  const newSession = async () =>
    (await api("POST", "/api/sessions", { projectId, command: "bash" })).json().id as number;

  beforeAll(async () => {
    enableControlSocketAuthEnv();
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    const origin = path.join(root, "origin.git");
    fs.mkdirSync(origin);
    git(origin, "init", "--bare", "-b", "main");
    git(root, "clone", "-q", origin, clone);
    git(clone, "checkout", "-q", "-B", "main");
    commit(clone, "README.md");
    git(clone, "push", "-q", "-u", "origin", "main");
    app = await buildApp();
    await app.ready();
    const project = { allowDuplicate: true, name: "parts", cwd: clone };
    projectId = (await api("POST", "/api/projects", project)).json().id;
  }, 120_000);
  beforeEach(async () => {
    git(clone, "worktree", "add", "-q", "-b", FEATURE, worktree, "origin/main");
    orchestrator = await newSession();
    const values = {
      projectId,
      title: "Epic",
      issueNumber: 100,
      status: "in_progress" as const,
      featureMode: true,
      sessionId: orchestrator,
      worktreePath: worktree,
      branchName: FEATURE,
      claimedAt: new Date(),
    };
    taskId = app.db.insert(tasks).values(values).returning().get().id;
  });
  afterEach(() => {
    app.db.delete(tasks).run();
    // The abandoned task's own cleanup removes the worktree and its branch.
    fs.rmSync(worktree, { recursive: true, force: true });
    git(clone, "worktree", "prune");
    git(clone, "update-ref", "-d", `refs/heads/${FEATURE}`);
    git(clone, "push", "-q", "origin", "--delete", FEATURE);
    gh.prs.length = 0;
    gh.deleted.length = 0;
    gh.loseAnswer = false;
    gh.subIssues = [];
  });
  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.MULLION_TASK_MASTER_ENABLED;
    cleanupControlSocketEnv();
  });

  it("plans, spawns, pushes twice into one pull request, and sees the merge", async () => {
    const latest = commit(worktree, "shared.txt");
    expect((await plan("api", "ui")).result.parts.map((p) => p.state)).toEqual([
      "planned",
      "planned",
    ]);

    const child = await spawnPart("api");
    // #4817 — the child is counted for the task without being one of its sessions.
    const ofChild = eq(sessionUsage.sessionId, child.id);
    expect(app.db.select().from(sessionUsage).where(ofChild).get()).toMatchObject({
      taskId,
      roundReason: "part",
    });
    expect(app.db.select().from(sessions).where(eq(sessions.taskId, taskId)).all()).toEqual([]);
    // The orchestrator's commit was only local until now.
    expect(onOrigin(FEATURE)).toBe(latest);
    expect(git(child.cwd, "rev-parse", "HEAD")).toBe(latest);

    const first = commit(child.cwd, "api.txt");
    const pushed = await op(child.id, "tasks.part_push", { title: "feat: api" });
    expect(pushed).toMatchObject({ ok: true, result: { prNumber: 1 } });
    expect(onOrigin(child.branch)).toBe(first);
    const second = commit(child.cwd, "more.txt");
    // A caller's own base or branch is ignored.
    const again = { title: "feat: api v2", base: "main", branch: "main" };
    expect((await op(child.id, "tasks.part_push", again)).result.prNumber).toBe(1);
    expect(onOrigin(child.branch)).toBe(second);
    expect(prs).toEqual([
      expect.objectContaining({ baseRef: FEATURE, draft: false, title: "feat: api v2" }),
    ]);

    // Replanning keeps what has started and drops what was left out.
    const replanned = await plan("api", "docs");
    expect(replanned.result.parts).toMatchObject([
      { key: "api", state: "review", prNumber: 1, sessionId: child.id },
      { key: "ui", state: "dropped" },
      { key: "docs", state: "planned" },
    ]);

    git(worktree, "merge", "-q", "--no-ff", "--no-edit", child.branch);
    expect(await op(orchestrator, "tasks.push")).toMatchObject({ ok: true });
    // The task had no pull request: the push opened the draft one.
    expect(prs[1]).toMatchObject({ head: FEATURE, baseRef: "main", draft: true });
    expect(app.db.select().from(tasks).get()).toMatchObject({ prNumber: 2, status: "in_progress" });
    Object.assign(prs[0]!, { merged: true, state: "closed" });
    const listed = await op(orchestrator, "tasks.parts");
    expect(listed.result.parts[0]!.state).toBe("merged");
    expect(app.db.select().from(tasks).all()).toHaveLength(1);

    await processTaskParts(app);
    expect(gh.deleted).toEqual([child.branch]);
    const late = await op(child.id, "tasks.part_push", { title: "feat: late" });
    expect(late.ok).toBe(false);
  });

  const subIssue = (number: number, body: string, author = "OWNER") => ({
    number,
    title: `Sub ${number}`,
    body,
    html_url: `https://github.com/o/r/issues/${number}`,
    state: "open",
    user: { login: "someone" },
    author_association: author,
  });
  const store = (parts: object[]) => op(orchestrator, "tasks.parts_set", { parts });
  const tiers = (claude: object) =>
    app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { models: { tiers: { claude } } },
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
  const spawn = (part: string, extra: object = {}) =>
    op(orchestrator, "sessions.spawn_child", { command: "claude", part, ...extra });
  const modelOf = (id: number) =>
    app.db.select().from(sessions).where(eq(sessions.id, id)).get()!.model;

  it("starts each part's child on its model, a sub-issue's Model: line first", async () => {
    // The teardown deletes the feature branch on origin, which may not be there.
    git(worktree, "push", "-q", "origin", FEATURE);
    await tiers({ high: "opus", medium: "sonnet", low: "haiku" });
    gh.subIssues = [subIssue(1, "Model: low"), subIssue(2, "Model: max", "NONE")];
    const parts = [
      { key: "api", title: "api", issueNumber: 1, model: "max" },
      // An untrusted author's line has no effect.
      { key: "ui", title: "ui", issueNumber: 2 },
    ];
    expect((await store(parts)).result.parts).toMatchObject([{ model: "low" }, { model: null }]);
    // A line added while the plan waited counts once it is stored again.
    gh.subIssues = [subIssue(1, "Model: HIGH"), subIssue(2, "```\nModel: low\n```")];
    expect((await store(parts)).result.parts).toMatchObject([{ model: "high" }, { model: null }]);

    for (const extra of [
      { model: "low" },
      { command: "claude --model haiku" },
      { command: 'claude --model "$(echo haiku)"' },
    ]) {
      expect((await spawn("api", extra)).error).toContain("set it in the plan");
    }
    const api = await spawn("api");
    const ui = await spawn("ui");
    expect([modelOf(api.result.id), modelOf(ui.result.id)]).toEqual(["opus", "sonnet"]);
    await tiers({});
  });

  it("refuses a plan it cannot read or whose model does not fit", async () => {
    git(worktree, "push", "-q", "origin", FEATURE);
    app.db.update(sessions).set({ command: "claude" }).where(eq(sessions.id, orchestrator)).run();
    const part = { key: "api", title: "api", issueNumber: 1 };
    gh.subIssues = [subIssue(1, "Model: $(id)")];
    expect((await store([part])).error).toContain("the Model: line of #1");
    gh.subIssues = [];
    expect((await store([{ ...part, model: "-x" }])).error).toContain("not a model of your CLI");
    gh.subIssues = null;
    expect((await store([part])).error).toContain("Store the plan again");
    await store([{ key: "api", title: "api", model: "claude-opus-4-5" }]);
    expect(app.db.select().from(taskParts).get()!.model).toBe("claude-opus-4-5");
    app.db.delete(taskParts).run();
    // A CLI without a model selection takes a tier only.
    app.db.update(sessions).set({ command: "pi" }).where(eq(sessions.id, orchestrator)).run();
    const named = { key: "api", title: "api", model: "claude-opus-4-5" };
    expect((await store([named])).error).toContain("has no model selection");
    expect(app.db.select().from(taskParts).all()).toEqual([]);
  });

  it("opens no second pull request after a lost answer", async () => {
    await plan("api");
    const child = await spawnPart("api");
    commit(child.cwd, "api.txt");
    gh.loseAnswer = true;
    expect((await op(child.id, "tasks.part_push", { title: "feat: api" })).ok).toBe(false);
    gh.loseAnswer = false;
    const calls = [1, 2].map(() => op(child.id, "tasks.part_push", { title: "feat: api" }));
    const replies = await Promise.all(calls);
    expect(replies.map((r) => r.ok)).toEqual([true, true]);
    expect(prs).toHaveLength(1);

    notePartPrMerged(app, projectId, 1);
    expect(app.db.select().from(taskParts).get()!.state).toBe("merged");
    // A build that starts over on a new branch has nothing of its old parts.
    restartParts(app.db, taskId);
    const fresh = { state: "planned", branch: null, prNumber: null, sessionId: null };
    expect(app.db.select().from(taskParts).get()).toMatchObject(fresh);
  });

  it("keeps each caller to its own part, and outsiders out", async () => {
    await plan("api", "ui");
    const child = await spawnPart("api");
    const taken = await op(orchestrator, "sessions.spawn_child", { command: "bash", part: "api" });
    expect(taken.error).toContain("is being built by session");
    const unknown = await op(orchestrator, "sessions.spawn_child", { command: "bash", part: "x" });
    expect(unknown.error).toContain('no part "x"');

    const outsider = await newSession();
    const other = { title: "feat: x", sessionId: child.id };
    expect(await op(outsider, "tasks.part_push", other)).toMatchObject({ status: 403 });
    expect(await op(outsider, "tasks.part_push", { title: "x" })).toMatchObject({ status: 404 });
    expect(await op(outsider, "tasks.parts")).toMatchObject({ status: 404 });
    expect(await op(child.id, "tasks.parts_set", { parts: [] })).toMatchObject({ status: 404 });
    expect(await op(orchestrator, "tasks.part_push", { title: "x" })).toMatchObject({
      status: 404,
    });
    const foreign = { command: "bash", part: "ui" };
    expect((await op(outsider, "sessions.spawn_child", foreign)).ok).toBe(false);

    // Not on the branch Mullion cut: what the gate reads is not what is pushed.
    git(child.cwd, "checkout", "-q", "-b", "elsewhere");
    commit(child.cwd, "x.txt");
    const off = await op(child.id, "tasks.part_push", { title: "feat: x" });
    expect(off.error).toContain(`not on ${child.branch}`);
    // Even a row naming the feature branch is not pushed.
    app.db.update(taskParts).set({ branch: FEATURE }).run();
    expect((await op(child.id, "tasks.part_push", { title: "feat: x" })).ok).toBe(false);
    expect(prs).toEqual([]);
    git(clone, "branch", "-D", "-f", child.branch);
  });

  /** What Mullion queued for the orchestrator. */
  const told = () =>
    app.db
      .select()
      .from(sessionMessages)
      .where(eq(sessionMessages.targetSessionId, orchestrator))
      .all()
      .map((m) => m.text);
  const approve = (sha: string) =>
    api("POST", `/api/tasks/${taskId}/approve-workflow-change`, { sha });

  it("holds a workflow change until the operator approves, then pushes it", async () => {
    await plan("ci");
    const child = await spawnPart("ci");
    const sha = commit(child.cwd, ".github/workflows/ci.yml", "on: push\n");
    const held = await op(child.id, "tasks.part_push", { title: "ci: add" });
    expect(held.error).toContain("approve the workflow change");
    expect(onOrigin(child.branch)).toBe("");
    const shown = (await api("GET", `/api/tasks/${taskId}`)).json().workflowChange;
    expect(JSON.parse(shown)).toEqual({ sha, files: [".github/workflows/ci.yml"] });
    const diff = await api("GET", `/api/tasks/${taskId}/workflow-diff?sha=${sha}`);
    expect(diff.json().patch).toContain("on: push");
    // The build waits for the person who approves.
    app.db
      .update(tasks)
      .set({ featureStopAt: new Date(), needsHumanReason: "feature-stop" })
      .where(eq(tasks.id, taskId))
      .run();
    expect((await approve(sha)).statusCode).toBe(200);
    expect(app.db.select().from(taskParts).get()).toMatchObject({
      workflowApprovedSha: sha,
      workflowChange: null,
    });
    await vi.waitFor(() => expect(told()).toHaveLength(1), 10_000);
    expect(told()[0]).toContain('part "ci" was approved and pushed (pull request #1)');
    const woken = app.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    expect(woken).toMatchObject({ featureStopAt: null, needsHumanReason: null });
    expect(onOrigin(child.branch)).toBe(sha);

    // Merged into the feature branch, the identical change needs no second approval.
    git(worktree, "merge", "--no-ff", "--no-verify", "-m", "merge ci", child.branch);
    expect((await op(orchestrator, "tasks.push")).ok).toBe(true);
    expect(onOrigin(FEATURE)).toBe(git(worktree, "rev-parse", "HEAD"));
    const task = app.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    expect(task).toMatchObject({ workflowApprovedSha: onOrigin(FEATURE), workflowChange: null });

    // Another line is held, and its approval asks the orchestrator to push again.
    const own = commit(worktree, ".github/workflows/ci.yml", "on: pull_request\n");
    expect((await op(orchestrator, "tasks.push")).ok).toBe(false);
    expect((await approve(own)).statusCode).toBe(200);
    expect(told()).toHaveLength(2);
    const again = expect.stringContaining(
      `feature branch "${FEATURE}" was approved. Push it again`,
    );
    expect(told()).toContainEqual(again);
  });

  it("tells the orchestrator when the push after an approval fails", async () => {
    await plan("lint");
    const child = await spawnPart("lint");
    const sha = commit(child.cwd, ".github/workflows/lint.yml", "on: push\n");
    await op(child.id, "tasks.part_push", { title: "ci: lint" });
    gh.loseAnswer = true;
    expect((await approve(sha)).statusCode).toBe(200);
    await vi.waitFor(() => expect(told()).toHaveLength(1), 10_000);
    expect(told()[0]).toContain('approved, but the push failed: "socket hang up"');
    gh.loseAnswer = false;
  });

  it("refuses a child while the feature branch cannot be pushed", async () => {
    await plan("api");
    fs.writeFileSync(path.join(worktree, "stray.txt"), "x");
    const reply = await op(orchestrator, "sessions.spawn_child", { command: "bash", part: "api" });
    expect(reply.error).toContain("uncommitted changes");
    expect(app.db.select().from(taskParts).get()).toMatchObject({ state: "planned", branch: null });
    fs.rmSync(path.join(worktree, "stray.txt"));
    await spawnPart("api");
  });

  it("deletes the part branches when the task is abandoned", async () => {
    await plan("api");
    const child = await spawnPart("api");
    app.db.update(tasks).set({ status: "failed" }).run();
    const res = await api("DELETE", `/api/tasks/${taskId}?force=true`);
    expect(res.statusCode).toBeLessThan(300);
    expect(gh.deleted).toContain(child.branch);
    expect(app.db.select().from(taskParts).all()).toEqual([]);
  });
});
