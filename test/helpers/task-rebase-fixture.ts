/**
 * Fixtures for an auto-rebase worker on a done task whose PR conflicts —
 * shared by test/services/task-auto-rebase-worker-exit.test.ts (what
 * task-auto-rebase.ts decides) and test/services/task-reconciler-rapid-exit.test.ts
 * (what the reconciler's own holds decide). The suites own their module
 * mocks and hand this the mock functions they registered.
 */
import type { Mock } from "vitest";
import { eq } from "drizzle-orm";
import { tasks, sessions } from "../../src/db/schema.js";
import {
  mockPr as prFixture,
  mockSessionInfo,
  openApp,
  type TestApp,
} from "./task-reconciler-harness.js";

export type RebaseOpts = {
  ranMs: number;
  attempts?: number;
  aborted?: number;
  outruns?: number;
  headAtSpawn?: string | null;
  /** Push-time ancestry fact. Omitted leaves it unknown (null). */
  contained?: boolean | null;
};

export function rebaseFixture(m: { repo: Mock; token: Mock; getPr: Mock; resume: Mock }) {
  function mockPr(
    headSha: string,
    state: { mergeable: boolean | null; mergeableState: string } = {
      mergeable: false,
      mergeableState: "dirty",
    },
  ) {
    m.getPr.mockResolvedValue(prFixture({ headSha, ...state }));
  }

  const getTask = (app: TestApp, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
  const addSession = (app: TestApp, projectId: number) =>
    app.db
      .insert(sessions)
      .values({ projectId, command: "claude", cwd: "/tmp", status: "active" })
      .returning()
      .get();

  /** An autoApprove project whose PR conflicts, and a session row in it. */
  async function setupProject(name: string) {
    m.repo.mockResolvedValue({ owner: "o", repo: "r" });
    m.token.mockResolvedValue("tok");
    m.resume.mockResolvedValue({
      path: "/tmp/.mullion-worktrees/mullion-task-x",
      branch: "mullion/task-x",
    });
    mockPr("sha-head");
    const app = await openApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name, cwd: "/tmp" },
    });
    const projectId = created.json().id as number;
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      payload: { autoApprove: true },
    });
    return { app, projectId, session: addSession(app, projectId) };
  }

  /** A done task whose PR conflicts, with `values` on top. */
  function insertDoneTask(app: TestApp, projectId: number, values: Record<string, unknown> = {}) {
    return app.db
      .insert(tasks)
      .values({
        projectId,
        title: "conflicted",
        status: "done",
        claimedAt: new Date(),
        completedAt: new Date(),
        prNumber: 9,
        prUrl: "https://github.com/o/r/pull/9",
        mergeRequestedAt: new Date(),
        branchName: "mullion/task-x",
        agentCommand: "claude",
        ...values,
      })
      .returning()
      .get();
  }

  /**
   * A done task whose PR conflicts and whose last rebase worker was spawned
   * ten minutes ago, finishing `ranMs` after that.
   */
  async function rebaseTask(name: string, opts: RebaseOpts) {
    const { app, projectId, session } = await setupProject(name);
    const spawnedAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 10 * 60_000);
    const task = insertDoneTask(app, projectId, {
      sessionId: session.id,
      rebaseAttempts: opts.attempts ?? 1,
      rebaseAbortedAttempts: opts.aborted ?? 0,
      rebaseOutrunCount: opts.outruns ?? 0,
      rebasePushContainedBaseTip: opts.contained ?? null,
      rebaseStartedAt: spawnedAt,
      rebaseSpawnHeadSha: opts.headAtSpawn === undefined ? "sha-head" : opts.headAtSpawn,
    });
    const finishedAt = spawnedAt.getTime() + opts.ranMs;
    mockSessionInfo(app, { lastTurnEndedAt: finishedAt, workFinishedAt: finishedAt });
    return { app, task };
  }

  return {
    mockPr,
    getTask,
    addSession,
    setupProject,
    insertDoneTask,
    rebaseTask,
    // createSessionRecord succeeds with the given (pre-inserted) session.
    spawnsAs: (create: { mockResolvedValue: (v: never) => unknown }, id: number) =>
      create.mockResolvedValue({ ok: true, row: { id }, initialPromptApplied: true } as never),
  };
}
