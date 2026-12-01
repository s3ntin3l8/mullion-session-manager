// Budget-failure diagnostics used to claim the worktree was unreachable
// without ever reading it (#3554). Real git for the dirty tree; a rejected
// read must still leave the rest of the snapshot.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitEnv } from "../../src/services/git-env.js";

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
const { killDiags } = await import("../../src/services/task-gate-failure.js");
const { tasks, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const tmpDb = path.join(os.tmpdir(), `task-kill-diags-${process.pid}.db`);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "kill-diags-"));

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv() }).trim();
}

function initRepo(): string {
  const work = path.join(root, `work-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(work);
  execFileSync("git", ["init", "-q", "-b", "mullion/task-diags", work], { env: gitEnv() });
  fs.writeFileSync(path.join(work, "README.md"), "committed\n");
  git(work, ["add", "README.md"]);
  git(work, ["commit", "-q", "-m", "base"]);
  return work;
}

describe("killDiags git status (#3554)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.DATABASE_URL;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function setup(worktreePath: string | null) {
    const app = await buildApp();
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
    });
    const session = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId: project.json().id, command: "bash" },
    });
    const sessionId = session.json().id as number;
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId: project.json().id,
        title: "t",
        status: "in_progress",
        sessionId,
        claimedAt: new Date(Date.now() - 20 * 60_000),
        worktreePath,
        branchName: worktreePath ? "mullion/task-diags" : null,
        agentCommand: "agy",
      })
      .returning()
      .all();
    const [sessionRow] = app.db.select().from(sessions).where(eq(sessions.id, sessionId)).all();
    const backend = {
      getRenderedScrollback: async () => "worker finished the turn",
    };
    return { app, task, sessionRow, backend };
  }

  it("renders the changed files of a real dirty worktree", async () => {
    const work = initRepo();
    fs.writeFileSync(path.join(work, "scratch.txt"), "leftover\n");
    const { app, task, sessionRow, backend } = await setup(work);

    const text = await killDiags(app, task, sessionRow, backend as never, new Date());

    expect(text).toContain("Git status:");
    expect(text).toContain("? scratch.txt");
    expect(text).toContain("worker finished the turn");
    expect(text).toContain("Salvage commit: not attempted");
    await app.close();
  });

  it("still renders the rest when the git read rejects", async () => {
    const work = initRepo();
    const { app, task, sessionRow, backend } = await setup(work);
    const hostGit = await import("../../src/services/host-git.js");
    vi.spyOn(hostGit, "resolveHostGitStatus").mockRejectedValue(new Error("git exploded"));

    const text = await killDiags(app, task, sessionRow, backend as never, new Date());

    expect(text).toContain("Git status: unavailable (worktree or host not reachable)");
    expect(text).toContain("worker finished the turn");
    expect(text).toContain("Salvage commit: not attempted");
    expect(text).not.toContain("scratch.txt");
    await app.close();
  });

  it("keeps the scrollback when the git read outlasts the diagnostics budget", async () => {
    const work = initRepo();
    const { app, task, sessionRow, backend } = await setup(work);
    const hostGit = await import("../../src/services/host-git.js");
    vi.spyOn(hostGit, "resolveHostGitStatus").mockImplementation(() => new Promise(() => {}));

    const started = Date.now();
    const text = await killDiags(app, task, sessionRow, backend as never, new Date(), 80);

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(text).toContain("worker finished the turn");
    expect(text).toContain("Git status: unavailable (worktree or host not reachable)");
    await app.close();
  });

  it("says git status was not collected when the task has no worktree", async () => {
    const { app, task, sessionRow, backend } = await setup(null);
    const hostGit = await import("../../src/services/host-git.js");
    const status = vi.spyOn(hostGit, "resolveHostGitStatus");

    const text = await killDiags(app, task, sessionRow, backend as never, new Date());

    expect(text).toContain("Git status: not collected");
    expect(text).toContain("worker finished the turn");
    expect(status).not.toHaveBeenCalled();
    await app.close();
  });
});
