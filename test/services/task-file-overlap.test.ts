// #4158 — the file-overlap hold. The sweep runs against a real DB and the real
// enqueueTask; dispatch (which would spawn a PTY), the plugin's own watcher and
// the repo lookups are stubbed. The changed-files case uses a real git repo.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import type { OverlapGate } from "../../src/services/task-file-overlap.js";
import type * as GitBranchChangesModule from "../../src/services/git-branch-changes.js";
import type * as HostGitModule from "../../src/services/host-git.js";
import { connectTestChannel, seedHost } from "../helpers/hosts.js";
import type * as GitHubIntegrationModule from "../../src/services/github-integration.js";
import { gitEnv } from "../../src/services/git-env.js";

// Real git, with a moment for a test to act while the sweep is reading it.
const duringBranchRead = vi.hoisted(() => ({ run: null as null | (() => void) }));
vi.mock("../../src/services/git-branch-changes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GitBranchChangesModule>();
  return {
    ...actual,
    readBranchChanges: (...args: Parameters<typeof actual.readBranchChanges>) => {
      duringBranchRead.run?.();
      duringBranchRead.run = null;
      // A branch with no commits, for a test that needs only the read itself.
      if (args[0].branch === "reader") return Promise.resolve({ key: "reader", files: [] });
      return actual.readBranchChanges(...args);
    },
  };
});
// The real sweep, with the start stubbed (no worktree, no PTY): it asks the
// overlap gate as startCheck does, then marks the row started.
const { start } = vi.hoisted(() => ({
  start: async (
    app: FastifyInstance,
    id: number,
    opts: { fileOverlap: OverlapGate; onReserved(host: string): void },
  ) => {
    const { tasks } = await import("../../src/db/schema.js");
    const { recordOverlapHold } = await import("../../src/services/task-file-overlap.js");
    const { eq } = await import("drizzle-orm");
    const row = app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
    if (!row.resumeQueued && /^Waiting (for #|to check)/.test(row.failureReason ?? "")) {
      return { ok: false, reason: "blocked-held" };
    }
    const held = await opts.fileOverlap.check(row);
    recordOverlapHold(app, row, held);
    if (held !== null) return { ok: false, reason: "file-overlap-held", detail: held };
    app.db
      .update(tasks)
      .set({ status: "in_progress", failureReason: null })
      .where(eq(tasks.id, id))
      .run();
    opts.onReserved("local");
    return { ok: true };
  },
}));
vi.mock("../../src/services/task-claim-dispatch.js", () => ({ dispatchClaimedTask: start }));
vi.mock("../../src/services/task-claim-retry.js", () => ({ dispatchQueuedRetry: start }));
vi.mock("../../src/plugins/task-watcher.js", async () => {
  const { default: fp } = await import("fastify-plugin");
  return { taskWatcherPlugin: fp(async () => {}) };
});
vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<typeof HostGitModule>()),
  resolveRepoRef: vi.fn(async () => null),
  resolveRepoRefResult: vi.fn(async () => ({ ok: true, value: null })),
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => {
  const actual = await importOriginal<typeof GitHubIntegrationModule>();
  return { ...actual, resolveGitHubToken: vi.fn(async () => null) };
});

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks, projects, settings, sessions, hosts } = await import("../../src/db/schema.js");
const { startTaskWatcher } = await import("../../src/services/task-watcher.js");
const { taskWaitKind } = await import("../../src/services/task-wait-kind.js");
const { createOverlapGate, recordOverlapHold, extractNamedPaths } =
  await import("../../src/services/task-file-overlap.js");
const { getStoredSettings, deepMerge, sanitizeSettings, SETTINGS_ROW_ID } =
  await import("../../src/services/settings.js");
const { readBranchChanges } = await import("../../src/services/git-branch-changes.js");
const { FILE_OVERLAP_HOLD_PREFIX, RATE_LIMIT_PARK_REASON } =
  await import("../../src/shared/constants.js");
const { eq } = await import("drizzle-orm");

const lines = (count: number) => "line\n".repeat(count);
/** More changed lines than a small change. */
const LARGE = lines(31);

interface Candidate {
  id: number;
  projectId: number;
  issueNumber: number | null;
  body: string | null;
}

describe("extractNamedPaths", () => {
  it("takes backticked repo paths that end in an extension", () => {
    expect(
      extractNamedPaths(
        "Edit `src/a.ts`, `./frontend/src/B.tsx:42` and `src/a.ts:10-12`; see `.github/workflows/ci.yml`.",
      ),
    ).toEqual(["src/a.ts", "frontend/src/B.tsx", ".github/workflows/ci.yml"]);
  });

  it("ignores everything that is not one repo file", () => {
    const body = [
      "`package.json` `src/services` `src/**/*.ts` `/etc/hosts.conf` `~/x/y.md`",
      "`https://example.com/a.html` `../other/a.ts` `npm run src/a.ts` `go/cmd@v0.3.0`",
      "src/bare.ts",
      "```ts",
      "`src/fenced.ts`",
      "```",
    ].join("\n");
    expect(extractNamedPaths(body)).toEqual([]);
    expect(extractNamedPaths(null)).toEqual([]);
  });
});

const tmpDb = path.join(os.tmpdir(), `task-file-overlap-test-${process.pid}.db`);

describe("auto-claim file-overlap hold", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cleanup: (() => void) | null = null;
  const dirs: string[] = [];

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    process.env.MULLION_TASK_MAX_CONCURRENT = "5";
    process.env.MULLION_TASK_POLL_INTERVAL = "1";
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
    delete process.env.MULLION_TASK_POLL_INTERVAL;
  });

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    duringBranchRead.run = null;
    vi.useRealTimers();
    app.db.delete(tasks).run();
    app.db.delete(projects).run();
    app.db.delete(settings).run();
  });

  function tmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "task-file-overlap-"));
    dirs.push(dir);
    return dir;
  }

  function insertProject(cwd = tmpDir()): number {
    const [project] = app.db
      .insert(projects)
      .values({ name: `p-${crypto.randomBytes(4).toString("hex")}`, cwd })
      .returning({ id: projects.id })
      .all();
    return project.id;
  }

  function insertTask(projectId: number, overrides: Partial<typeof tasks.$inferInsert> = {}) {
    const [row] = app.db
      .insert(tasks)
      .values({ projectId, title: "t", status: "ready", boardOrder: 1, ...overrides })
      .returning({ id: tasks.id })
      .all();
    return row.id;
  }

  const getTask = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;

  /** The sweep's use of the gate on `ready` tasks: check, then record. */
  function readyGate() {
    const gate = createOverlapGate(app);
    return {
      async check(candidate: Candidate) {
        const reason = await gate.check(candidate);
        recordOverlapHold(app, candidate, reason);
        return reason !== null;
      },
    };
  }

  async function runOneSweep() {
    vi.useFakeTimers();
    cleanup = startTaskWatcher(app);
    await vi.advanceTimersByTimeAsync(20_000);
  }

  function setTaskMaster(taskMaster: Record<string, unknown>) {
    const next = sanitizeSettings(deepMerge(getStoredSettings(app.db), { taskMaster }));
    app.db
      .insert(settings)
      .values({ id: SETTINGS_ROW_ID, data: JSON.stringify(next) })
      .run();
  }

  it("claims tasks sharing only an ignored file, and names only counted ones", async () => {
    const projectId = insertProject();
    insertTask(projectId, { status: "in_progress", body: "`docs/tasks.md` `src/a.ts`" });
    const docsOnly = insertTask(projectId, { boardOrder: 0, body: "`docs/tasks.md`" });
    const both = insertTask(projectId, { body: "`docs/tasks.md` `src/a.ts`" });

    await runOneSweep();

    expect(getTask(docsOnly).status).toBe("in_progress");
    expect(getTask(both).status).toBe("ready");
    expect(getTask(both).failureReason).toMatch(/is changing src\/a\.ts$/);
  });

  it("counts every file with an empty ignore list", async () => {
    setTaskMaster({ fileOverlapIgnore: [] });
    const projectId = insertProject();
    insertTask(projectId, { status: "in_progress", body: "`docs/tasks.md`" });
    const held = insertTask(projectId, { body: "`docs/tasks.md`" });

    await runOneSweep();

    expect(getTask(held).failureReason).toContain("is changing docs/tasks.md");
  });

  it("stores a cleaned ignore list through PATCH /api/settings, and keeps an empty one", async () => {
    const patch = async (fileOverlapIgnore: unknown) => {
      const res = await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { taskMaster: { fileOverlapIgnore } },
      });
      return res.json().taskMaster.fileOverlapIgnore;
    };
    const dirty = [" docs/** ", "", "docs/**", "/etc/a", "\\a", "C:/a", "a/../b", 7];

    expect(await patch([...dirty, "x".repeat(201)])).toEqual(["docs/**"]);
    expect(await patch(Array.from({ length: 60 }, (_, i) => `f${i}`))).toHaveLength(50);
    expect(await patch([])).toEqual([]);
    // A non-list is refused by the merge, so the stored list stays.
    expect(await patch("**/*.md")).toEqual([]);

    app.db
      .update(settings)
      .set({ data: JSON.stringify({ taskMaster: { fileOverlapIgnore: "**/*.md" } }) })
      .run();
    expect(getStoredSettings(app.db).taskMaster.fileOverlapIgnore).toContain("**/*.md");
    expect(getStoredSettings(app.db).taskMaster.fileOverlapIgnore).toHaveLength(3);
  });

  it("skips a ready task naming a held file, says why, and claims the next one", async () => {
    const projectId = insertProject();
    const holder = insertTask(projectId, {
      status: "in_progress",
      issueNumber: 7,
      body: "Change `src/a.ts`.",
    });
    const held = insertTask(projectId, { boardOrder: 0, body: "Also `src/a.ts`." });
    const free = insertTask(projectId, { body: "Only `src/b.ts`." });
    const none = insertTask(projectId, { body: "No files here." });
    const elsewhere = insertTask(insertProject(), { body: "Their own `src/a.ts`." });

    await runOneSweep();

    expect(getTask(held)).toMatchObject({
      status: "ready",
      failureReason: `${FILE_OVERLAP_HOLD_PREFIX}task #${holder} (issue #7) is changing src/a.ts`,
    });
    // The board's "Waiting for" filter lists it.
    expect(taskWaitKind({ ...getTask(held), blockedState: "clear" })).toBe("other");
    expect([free, none, elsewhere].map((id) => getTask(id).status)).toEqual([
      "in_progress",
      "in_progress",
      "in_progress",
    ]);

    // Released once the holder is finished, on a later sweep.
    app.db.update(tasks).set({ status: "done" }).where(eq(tasks.id, holder)).run();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(getTask(held)).toMatchObject({ status: "in_progress", failureReason: null });
  });

  it("holds the second of two ready tasks naming one file within a sweep", async () => {
    const projectId = insertProject();
    const first = insertTask(projectId, { boardOrder: 0, body: "`src/a.ts`" });
    const second = insertTask(projectId, { body: "`src/a.ts`" });

    await runOneSweep();

    expect(getTask(first).status).toBe("in_progress");
    expect(getTask(second).failureReason).toContain(`task #${first} is changing src/a.ts`);
  });

  // #4374 — a queued task that waits for a GitHub blocker edits nothing.
  const blockedQueued = (projectId: number, detail = "Waiting for #4 to close") =>
    insertTask(projectId, {
      status: "ready",
      queuedAt: new Date(),
      body: "`src/a.ts`",
      failureReason: detail,
    });

  it.each(["Waiting for #4 to close", "Waiting to check this task's blockers on GitHub"])(
    "does not hold for a queued task held by its blockers: %s",
    async (detail) => {
      const projectId = insertProject();
      const blocked = blockedQueued(projectId, detail);
      const ready = insertTask(projectId, {
        body: "`src/a.ts`",
        failureReason: `${FILE_OVERLAP_HOLD_PREFIX}task #${blocked} is changing src/a.ts`,
      });

      await runOneSweep();

      expect(getTask(ready)).toMatchObject({ status: "in_progress", failureReason: null });
    },
  );

  it.each([
    { failureReason: null },
    { failureReason: "Waiting for a free worker slot on local" },
    { failureReason: "Waiting for claude quota: weekly used up, resets 12:00" },
    { failureReason: "Waiting for #4 to close", resumeQueued: true },
  ])("still holds for any other queued task: %o", async (holder) => {
    const projectId = insertProject();
    insertTask(projectId, { status: "ready", queuedAt: new Date(), body: "`src/a.ts`", ...holder });
    const held = insertTask(projectId, { body: "`src/a.ts`" });

    await runOneSweep();

    expect(getTask(held).status).toBe("ready");
    expect(getTask(held).failureReason).toContain("is changing src/a.ts");
  });

  it("counts a blocked task again once its hold is cleared and it has started", async () => {
    const projectId = insertProject();
    const blocked = blockedQueued(projectId);
    const first = insertTask(projectId, { body: "`src/b.ts`" });

    await runOneSweep();
    expect(getTask(first).status).toBe("in_progress");

    app.db
      .update(tasks)
      .set({ status: "in_progress", failureReason: null })
      .where(eq(tasks.id, blocked))
      .run();
    const held = insertTask(projectId, { body: "`src/a.ts`" });
    await vi.advanceTimersByTimeAsync(20_000);

    expect(getTask(held).failureReason).toContain(`task #${blocked} is changing src/a.ts`);
  });

  it("does not count a task claimed in the pass that is already blocked", async () => {
    const projectId = insertProject();
    const candidate = { id: 0, projectId, issueNumber: null, body: "`src/a.ts`" };
    const gate = readyGate();
    blockedQueued(projectId);

    expect(await gate.check(candidate)).toBe(false);
  });

  it("claims it with the setting off, and leaves a rate-limit park's marker", async () => {
    setTaskMaster({ avoidFileOverlap: false });
    const projectId = insertProject();
    insertTask(projectId, { status: "reviewing", body: "`src/a.ts`" });
    const stale = insertTask(projectId, {
      body: "`src/a.ts`",
      failureReason: `${FILE_OVERLAP_HOLD_PREFIX}old`,
    });
    const parked = insertTask(projectId, {
      body: "`src/a.ts`",
      failureReason: RATE_LIMIT_PARK_REASON,
      rateLimitUntil: new Date(Date.now() + 3_600_000),
    });

    await runOneSweep();

    expect(getTask(stale)).toMatchObject({ status: "in_progress", failureReason: null });
    expect(getTask(parked).failureReason).toBe(RATE_LIMIT_PARK_REASON);
  });

  it("holds a park's resume, and still resumes it while paused once free", async () => {
    const projectId = insertProject();
    const holder = insertTask(projectId, { status: "in_progress", body: "`src/a.ts`" });
    const parked = insertTask(projectId, {
      body: "`src/a.ts`",
      failureReason: RATE_LIMIT_PARK_REASON,
      rateLimitUntil: new Date(Date.now() - 1_000),
      resumeQueued: true,
      branchName: "mullion/task-parked",
    });
    const next = sanitizeSettings(
      deepMerge(getStoredSettings(app.db), { taskMaster: { autoClaimPaused: true } }),
    );
    app.db
      .insert(settings)
      .values({ id: SETTINGS_ROW_ID, data: JSON.stringify(next) })
      .run();

    await runOneSweep();

    expect(getTask(parked)).toMatchObject({
      status: "ready",
      failureReason: `${FILE_OVERLAP_HOLD_PREFIX}task #${holder} is changing src/a.ts`,
    });

    app.db.update(tasks).set({ status: "done" }).where(eq(tasks.id, holder)).run();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(getTask(parked)).toMatchObject({ status: "in_progress", failureReason: null });
  });

  // #4567 — through the real producer: auto-claim queues the resume.
  it.each(["while the sweep was still running", "after it was queued"])(
    "holds an auto-claimed resume for an uncounted task that started %s",
    async (when) => {
      const projectId = insertProject();
      // Its branch is what the sweep reads after it has listed the holders.
      insertTask(projectId, {
        status: "in_progress",
        body: "`src/other.ts`",
        branchName: "reader",
        baseSha: "base",
      });
      // Not a holder when the sweep lists them, like a task waiting for a blocker.
      const other = insertTask(projectId, { status: "failed", body: "`src/a.ts`" });
      const parked = insertTask(projectId, {
        body: "`src/a.ts`",
        failureReason: RATE_LIMIT_PARK_REASON,
        rateLimitUntil: new Date(Date.now() - 1_000),
        resumeQueued: true,
        branchName: "mullion/task-parked",
      });
      const startOther = () => {
        app.db
          .update(tasks)
          .set({ status: "in_progress", startedAt: new Date() })
          .where(eq(tasks.id, other))
          .run();
      };
      if (when === "while the sweep was still running") {
        duringBranchRead.run = () => {
          startOther();
          // The claim is then stamped in a later second than the start.
          vi.setSystemTime(Date.now() + 5_000);
        };
      }

      await runOneSweep();
      // A start during the sweep is seen by the sweep itself (#4916).
      expect(getTask(parked).status).toBe(when === "after it was queued" ? "in_progress" : "ready");
      if (when === "after it was queued") startOther();

      expect(await createOverlapGate(app).check(getTask(parked))).toBe(
        `${FILE_OVERLAP_HOLD_PREFIX}task #${other} is changing src/a.ts`,
      );
    },
  );

  // #4530 — the fix for a broken base is not held by the tasks waiting for it.
  describe("a CI fix", () => {
    const park = (
      projectId: number,
      blocker: number,
      overrides: Partial<typeof tasks.$inferInsert> = {},
    ) =>
      insertTask(projectId, {
        status: "reviewing",
        needsHumanReason: "ci-unfixable",
        ciBlockerIssue: blocker,
        ...overrides,
      });
    const fix = (projectId: number, issueNumber: number, body = "`src/a.ts`") =>
      insertTask(projectId, { issueNumber, body, dependencyCount: 0 });

    /** The sweep reads the branch with real git, which fake timers do not await. */
    const waitForClaim = async (id: number) => {
      vi.useRealTimers();
      await vi.waitFor(() => expect(getTask(id).status).toBe("in_progress"), { timeout: 10_000 });
    };

    it("is claimed although a task parked on it changed a file it names", async () => {
      const { cwd, baseSha } = repoWithKeptBranch();
      const projectId = insertProject(cwd);
      park(projectId, 100, { branchName: "kept", worktreePath: path.join(cwd, "gone"), baseSha });
      const ciFix = fix(projectId, 100, "`src/x.ts`");

      await runOneSweep();
      await waitForClaim(ciFix);
    });

    it("is claimed although a parked task's branch diff cannot be read", async () => {
      const { cwd } = repoWithKeptBranch();
      const projectId = insertProject(cwd);
      park(projectId, 100, { worktreePath: cwd, baseSha: "0".repeat(40) });
      const ciFix = fix(projectId, 100);

      await runOneSweep();
      await waitForClaim(ciFix);
    });

    it("is claimed although its holder is parked on another issue", async () => {
      const projectId = insertProject();
      park(projectId, 100, { body: "`src/b.ts`" });
      park(projectId, 101, { body: "`src/c.ts`" });
      const fixA = fix(projectId, 100, "`src/a.ts`");
      const fixB = fix(projectId, 101, "`src/b.ts`");

      await runOneSweep();

      expect([fixA, fixB].map((id) => getTask(id).status)).toEqual(["in_progress", "in_progress"]);
    });

    it("is held by another CI fix claimed in the same sweep", async () => {
      const projectId = insertProject();
      park(projectId, 100, { body: "`src/a.ts`" });
      park(projectId, 101);
      const fixA = fix(projectId, 100);
      const fixB = fix(projectId, 101);

      await runOneSweep();

      expect(getTask(fixA).status).toBe("in_progress");
      expect(getTask(fixB).status).toBe("ready");
      expect(getTask(fixB).failureReason).toContain(
        `task #${fixA} (issue #100) is changing src/a.ts`,
      );
    });

    it("is held by a task in progress, not the parked one", async () => {
      const projectId = insertProject();
      park(projectId, 100, { body: "`src/a.ts`" });
      const working = insertTask(projectId, { status: "in_progress", body: "`src/a.ts`" });
      const ciFix = fix(projectId, 100);

      await runOneSweep();

      expect(getTask(ciFix).status).toBe("ready");
      expect(getTask(ciFix).failureReason).toContain(`task #${working} is changing`);
    });

    it("does not change what holds an unrelated task", async () => {
      const projectId = insertProject();
      const parked = park(projectId, 100, { body: "`src/a.ts`" });
      const unrelated = fix(projectId, 102);

      await runOneSweep();

      expect(getTask(unrelated).status).toBe("ready");
      expect(getTask(unrelated).failureReason).toContain(`task #${parked} is changing`);
      expect(await createOverlapGate(app).check(getTask(unrelated))).toContain(
        `task #${parked} is changing`,
      );
    });

    it("is held by a task that resumed from its park", async () => {
      const projectId = insertProject();
      park(projectId, 100);
      const resumed = park(projectId, 100, { status: "in_progress", body: "`src/a.ts`" });
      const ciFix = fix(projectId, 100);

      await runOneSweep();

      expect(getTask(ciFix).status).toBe("ready");
      expect(getTask(ciFix).failureReason).toContain(`task #${resumed} is changing`);
    });

    it("is not made one by another project's park on the same number", async () => {
      const projectId = insertProject();
      const holder = park(projectId, 101, { body: "`src/a.ts`" });
      park(insertProject(), 100);
      const ready = fix(projectId, 100);

      await runOneSweep();

      expect(getTask(ready).status).toBe("ready");
      expect(getTask(ready).failureReason).toContain(`task #${holder} is changing`);
    });
  });

  it("restores a park's marker when the hold clears without a claim", async () => {
    const projectId = insertProject();
    const id = insertTask(projectId, {
      body: "`src/a.ts`",
      failureReason: `${FILE_OVERLAP_HOLD_PREFIX}task #1 is changing src/a.ts`,
      rateLimitUntil: new Date(Date.now() - 1_000),
      resumeQueued: true,
    });
    const candidate = { id, projectId, issueNumber: null, body: "`src/a.ts`" };

    const gate = readyGate();

    expect(await gate.check(candidate)).toBe(false);
    expect(getTask(id).failureReason).toBe(RATE_LIMIT_PARK_REASON);
  });

  it("does not refuse a manual claim (dispatch holds it, #4354)", async () => {
    const projectId = insertProject();
    insertTask(projectId, { status: "in_progress", body: "`src/a.ts`" });
    const held = insertTask(projectId, {
      body: "`src/a.ts`",
      failureReason: `${FILE_OVERLAP_HOLD_PREFIX}task #1 is changing src/a.ts`,
    });

    const res = await app.inject({ method: "POST", url: `/api/tasks/${held}/claim` });

    expect(res.statusCode).toBeLessThan(300);
    expect(getTask(held).status).toBe("ready");
    expect(getTask(held).queuedAt).not.toBeNull();
  });

  it("holds a file the in-flight branch changed, not one main gained", async () => {
    const cwd = tmpDir();
    // Commit identity comes from test/setup.ts's GIT_AUTHOR_*/GIT_COMMITTER_* env.
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], { env: gitEnv() })
        .toString()
        .trim();
    const commit = (file: string) => {
      fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
      fs.writeFileSync(path.join(cwd, file), LARGE);
      git("add", "-A");
      git("commit", "-q", "-m", file);
      return git("rev-parse", "HEAD");
    };
    git("init", "-q", "-b", "main");
    const baseSha = commit("src/base.ts");
    // Someone else's work lands on the default branch; the task rebases onto it.
    git("update-ref", "refs/remotes/origin/main", commit("src/theirs.ts"));
    commit("src/mine.ts");

    const projectId = insertProject(cwd);
    insertTask(projectId, { status: "in_progress", worktreePath: cwd, baseSha });
    const candidate = (file: string) => ({
      id: insertTask(projectId),
      projectId,
      issueNumber: null,
      body: `\`${file}\``,
    });
    const mine = candidate("src/mine.ts");
    const theirs = candidate("src/theirs.ts");
    const later = candidate("src/later.ts");

    const gate = readyGate();
    const held: boolean[] = [];
    for (const c of [mine, theirs, later]) held.push(await gate.check(c));
    expect(held).toEqual([true, false, false]);

    // A new head is read again.
    commit("src/later.ts");
    const next = readyGate();
    expect(await next.check(later)).toBe(true);
  });

  /** A repo whose `kept` branch changed `src/x.ts`, checked out on `main`. */
  function repoWithKeptBranch(content = LARGE) {
    const cwd = tmpDir();
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], { env: gitEnv() })
        .toString()
        .trim();
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");
    git("checkout", "-q", "-b", "kept");
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "src/x.ts"), content);
    git("add", "-A");
    git("commit", "-q", "-m", "x");
    git("checkout", "-q", "main");
    return { cwd, baseSha };
  }

  it("holds what a task claimed earlier in the pass had already changed", async () => {
    const { cwd, baseSha } = repoWithKeptBranch();
    const projectId = insertProject(cwd);
    const resumed = insertTask(projectId);
    const other = { id: insertTask(projectId), projectId, issueNumber: null, body: "`src/x.ts`" };
    // Real timers: a sweep under fake ones would time the git calls out.
    const gate = readyGate();
    expect(await gate.check(other)).toBe(false);

    // What the claim of a park's resume leaves; its worktree is gone, so the
    // branch is read from the checkout.
    app.db
      .update(tasks)
      .set({
        status: "in_progress",
        resumeQueued: true,
        branchName: "kept",
        worktreePath: path.join(cwd, "gone"),
        baseSha,
      })
      .where(eq(tasks.id, resumed))
      .run();

    expect(await gate.check(other)).toBe(true);
    expect(getTask(other.id).failureReason).toBe(
      `${FILE_OVERLAP_HOLD_PREFIX}task #${resumed} is changing src/x.ts`,
    );
  });

  it("holds every task naming a file while a branch diff cannot be read", async () => {
    const { cwd } = repoWithKeptBranch();
    const projectId = insertProject(cwd);
    const holder = insertTask(projectId, {
      status: "in_progress",
      worktreePath: cwd,
      baseSha: "0".repeat(40),
    });
    const candidate = { id: insertTask(projectId), projectId, issueNumber: null };
    const named = { ...candidate, body: "`src/other.ts`" };

    const gate = readyGate();

    expect(await gate.check(named)).toBe(true);
    expect(getTask(named.id).failureReason).toBe(
      `${FILE_OVERLAP_HOLD_PREFIX}task #${holder} has branch changes that could not be read`,
    );
    expect(await gate.check({ ...candidate, body: "no files" })).toBe(false);
    expect(await gate.check({ ...candidate, body: "`docs/a.md`" })).toBe(false);
  });

  /**
   * A task in flight whose worktree changed the files `change` writes, on top
   * of a base holding `src/gone.ts` and `src/bin.dat`.
   */
  function inFlightChange(change: Record<string, string | null>, body: string | null = null) {
    const cwd = tmpDir();
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], { env: gitEnv() })
        .toString()
        .trim();
    const commit = (files: Record<string, string | null>) => {
      for (const [file, content] of Object.entries(files)) {
        const target = path.join(cwd, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        if (content === null) fs.rmSync(target);
        else fs.writeFileSync(target, content);
      }
      git("add", "-A");
      git("commit", "-q", "-m", "c");
      return git("rev-parse", "HEAD");
    };
    git("init", "-q", "-b", "main");
    const baseSha = commit({ "src/gone.ts": "gone\n", "src/bin.dat": "\0a" });
    git("checkout", "-q", "-b", "work");
    commit(change);

    const projectId = insertProject(cwd);
    const holder = insertTask(projectId, {
      status: "in_progress",
      worktreePath: cwd,
      baseSha,
      body,
    });
    const candidate = (...files: string[]) => ({
      id: insertTask(projectId),
      projectId,
      issueNumber: null,
      body: files.map((file) => `\`${file}\``).join(" "),
    });
    return { holder, candidate };
  }

  /** Two gates on one head: the second decides from the cached answer. */
  async function decideTwice(candidate: Candidate) {
    const decisions = [];
    for (let pass = 0; pass < 2; pass++) {
      const gate = readyGate();
      decisions.push(await gate.check(candidate));
    }
    return decisions;
  }

  it.each([
    [30, false],
    [31, true],
  ])("decides a %i-line change the same on both sweeps", async (count, held) => {
    const { candidate } = inFlightChange({ "src/a.ts": lines(count) });

    expect(await decideTwice(candidate("src/a.ts"))).toEqual([held, held]);
  });

  it("holds a small change to a file the in-flight task's issue names", async () => {
    const { candidate } = inFlightChange({ "src/a.ts": lines(30) }, "`src/a.ts`");

    expect(await decideTwice(candidate("src/a.ts"))).toEqual([true, true]);
  });

  it.each([
    ["a small journal change", "drizzle/meta/_journal.json", lines(2)],
    ["a small migration", "src/db/migrations/1.sql", lines(2)],
    ["a deleted file", "src/gone.ts", null],
    ["a binary change", "src/bin.dat", "\0b"],
  ])("holds %s", async (_what, file, content) => {
    const { candidate } = inFlightChange({ [file]: content });

    expect(await decideTwice(candidate(file))).toEqual([true, true]);
  });

  it("names and counts only the files that cause the hold", async () => {
    const { holder, candidate } = inFlightChange({ "src/a.ts": "a\n", "src/b.ts": LARGE });
    const both = candidate("src/a.ts", "src/b.ts");

    expect(await decideTwice(both)).toEqual([true, true]);
    expect(getTask(both.id).failureReason).toBe(
      `${FILE_OVERLAP_HOLD_PREFIX}task #${holder} is changing src/b.ts`,
    );
  });

  // #4317 — the holder's worker is on an agent; the primary asks it over the
  // host channel. The fake agent answers with the real reader.
  describe("a holder whose worker is on a remote host", () => {
    async function withRemoteHolder(
      answer: "current" | "unsized" | "older" | "offline",
      run: (ctx: {
        holder: number;
        onlyBranch: number;
        named: number;
        asked: string[];
      }) => Promise<void>,
      content?: string,
    ) {
      const { cwd, baseSha } = repoWithKeptBranch(content);
      const asked: string[] = [];
      const agent = Fastify();
      if (answer !== "older") {
        agent.get<{ Querystring: Record<string, string> }>(
          "/internal/git-changed-files",
          async (req) => {
            asked.push(req.url);
            const { cwd: dir, base, branch, worktree, known } = req.query;
            const changes = await readBranchChanges({
              cwd: dir,
              worktreePath: worktree,
              branch,
              baseSha: base,
              knownKey: known,
            });
            // An agent from before the sizes answers with the files only.
            if (answer === "unsized") delete changes?.changedLines;
            return { changes };
          },
        );
      }
      await agent.ready();
      const host = await seedHost(app, { name: `overlap-${crypto.randomUUID()}`, token: "t" });
      const disconnect = answer === "offline" ? null : connectTestChannel(app, agent, host.id);
      try {
        // The project is local; only the worker was placed on the host, and
        // the checkout there is the repo above.
        const projectId = insertProject();
        app.db
          .update(projects)
          .set({ hostCwds: JSON.stringify({ [host.id]: cwd }) })
          .where(eq(projects.id, projectId))
          .run();
        const holder = insertTask(projectId, {
          status: "in_progress",
          body: "`src/named.ts`",
          branchName: "kept",
          worktreePath: path.join(cwd, "gone"),
          baseSha,
        });
        const [session] = app.db
          .insert(sessions)
          .values({ projectId, hostId: host.id, command: "true", cwd })
          .returning({ id: sessions.id })
          .all();
        app.db.update(tasks).set({ sessionId: session.id }).where(eq(tasks.id, holder)).run();
        const onlyBranch = insertTask(projectId, { boardOrder: 0, body: "`src/x.ts`" });
        const named = insertTask(projectId, { body: "`src/named.ts`" });
        await run({ holder, onlyBranch, named, asked });
      } finally {
        disconnect?.();
        await agent.close();
        app.db.delete(tasks).run();
        app.db.delete(sessions).run();
        app.db.delete(hosts).run();
      }
    }

    /** Real timers: the channel and git both need them. */
    async function sweep(ids: number[]) {
      const candidates = ids.map(getTask);
      const gate = readyGate();
      return Promise.all(candidates.map((c) => gate.check(c)));
    }

    it("holds a file only its branch changed, reading it once per head", async () => {
      await withRemoteHolder("current", async ({ holder, onlyBranch, named, asked }) => {
        expect(await sweep([onlyBranch, named])).toEqual([true, true]);
        expect(getTask(onlyBranch).failureReason).toBe(
          `${FILE_OVERLAP_HOLD_PREFIX}task #${holder} is changing src/x.ts`,
        );
        // The second read names the head already held, and still holds.
        expect(await sweep([onlyBranch])).toEqual([true]);
        expect(asked).toHaveLength(2);
        expect(asked[1]).toContain("&known=");
      });
    });

    it("counts every listed file when the host reports no sizes", async () => {
      await withRemoteHolder(
        "unsized",
        async ({ onlyBranch }) => {
          expect(await sweep([onlyBranch])).toEqual([true]);
          expect(await sweep([onlyBranch])).toEqual([true]);
        },
        "x",
      );
    });

    it("holds nothing for a small change the host reports", async () => {
      await withRemoteHolder(
        "current",
        async ({ onlyBranch }) => {
          expect(await sweep([onlyBranch])).toEqual([false]);
          expect(await sweep([onlyBranch])).toEqual([false]);
        },
        "x",
      );
    });

    it.each(["older", "offline"] as const)(
      "counts only the named paths when the host is %s",
      async (answer) => {
        await withRemoteHolder(answer, async ({ onlyBranch, named }) => {
          expect(await sweep([onlyBranch, named])).toEqual([false, true]);
        });
      },
    );
  });
});
