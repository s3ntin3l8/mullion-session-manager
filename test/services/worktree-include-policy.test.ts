import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type * as ChildProcess from "node:child_process";
import { projects, sessions } from "../../src/db/schema.js";

// Which session worktrees get `.worktreeinclude` (the dev secrets): a human's
// worktree and Dock branch preview do; a Task Master session's — and a child
// one of those spawned — never do. Never lets a real systemd-run fire
// (#1137): node-pty and node:child_process's spawn are faked, and every
// resolveBackend() call returns a fake backend that records its arguments.
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const sessionBackendModule = await import("../../src/services/session-backend.js");
const { createSessionRecord } = await import("../../src/services/session-lifecycle.js");
const { worktreeIncludeAllowed } = await import("../../src/services/worktree-include-policy.js");

const tmpDb = path.join(os.tmpdir(), `worktree-include-policy-${process.pid}.db`);
const CWD = "/tmp/proj";
const WT = "/tmp/proj/.mullion-worktrees/session-1";

describe("worktree-include policy", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    app = await buildApp();
  });
  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    app.db.delete(sessions).run();
    app.db.delete(projects).run();
  });

  async function setup() {
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: `p-${Math.random()}`, cwd: CWD },
    });
    const projectId = project.json().id as number;
    const backend = {
      createWorktree: vi.fn(async () => ({ created: true, path: WT, branch: "mullion/x" })),
      checkoutBranchWorktree: vi.fn(async () => ({ path: WT, branch: "feature" })),
      removeWorktree: vi.fn().mockResolvedValue(true),
      deleteBranch: vi.fn().mockResolvedValue({ deleted: true }),
      terminate: vi.fn().mockResolvedValue(undefined),
      stashSeed: vi.fn().mockResolvedValue(undefined),
      spawn: vi.fn().mockResolvedValue({}),
    };
    vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue(
      backend as unknown as ReturnType<typeof sessionBackendModule.resolveBackend>,
    );
    return { projectId, backend };
  }

  it("asks for the copy on a human's new-branch worktree", async () => {
    const { projectId, backend } = await setup();
    const res = await createSessionRecord(app, {
      projectId,
      command: "bash",
      worktree: { baseRef: "main", branchName: "feat/x" },
    });
    expect(res.ok).toBe(true);
    expect(backend.createWorktree).toHaveBeenCalledWith(CWD, "main", "feat/x", "feat/x", {
      copyWorktreeInclude: true,
    });
  });

  it("asks for the copy on a Dock branch preview", async () => {
    const { projectId, backend } = await setup();
    const res = await createSessionRecord(app, {
      projectId,
      command: "npm run dev",
      kind: "dock",
      worktree: { branch: "feature" },
    });
    expect(res.ok).toBe(true);
    expect(backend.checkoutBranchWorktree).toHaveBeenCalledWith(CWD, "feature", {
      copyWorktreeInclude: true,
    });
  });

  it("never asks for it on a Task Master worker's worktree (task-claim.ts's spawn)", async () => {
    const { projectId, backend } = await setup();
    const res = await createSessionRecord(app, {
      projectId,
      command: "bash",
      worktree: { baseRef: "main", branchName: "mullion/task-3-y" },
      taskId: 3,
      unattended: true,
    });
    expect(res.ok).toBe(true);
    expect(backend.createWorktree).toHaveBeenCalledWith(
      CWD,
      "main",
      "mullion/task-3-y",
      "mullion/task-3-y",
      { copyWorktreeInclude: false },
    );
  });

  describe("worktreeIncludeAllowed", () => {
    function insertSession(projectId: number, taskId: number | null): number {
      const [row] = app.db
        .insert(sessions)
        .values({ projectId, command: "bash", ...(taskId !== null ? { taskId } : {}) })
        .returning()
        .all();
      return row.id;
    }

    it("allows a human's session and refuses any Task Master marker", () => {
      expect(worktreeIncludeAllowed(app, {})).toBe(true);
      expect(worktreeIncludeAllowed(app, { taskId: 1 })).toBe(false);
      expect(worktreeIncludeAllowed(app, { unattended: true })).toBe(false);
      // A DB row's nullable columns mean "none", not "a task".
      expect(worktreeIncludeAllowed(app, { taskId: null, parentSessionId: null })).toBe(true);
    });

    it("gives a child its parent's answer, and refuses an unknown parent", async () => {
      const { projectId } = await setup();
      const human = insertSession(projectId, null);
      const worker = insertSession(projectId, 9);
      expect(worktreeIncludeAllowed(app, { parentSessionId: human })).toBe(true);
      expect(worktreeIncludeAllowed(app, { parentSessionId: worker })).toBe(false);
      expect(worktreeIncludeAllowed(app, { parentSessionId: 999_999 })).toBe(false);
    });
  });
});
