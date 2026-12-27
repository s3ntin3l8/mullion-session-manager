// #2504 — before #2503, an issue closed by a hand-merged PR settled its
// never-claimed task straight to `done` with `prNumber` set but no `mergedAt`
// (task-github-sync.ts wrote only status, completedAt and prNumber). The board
// shows "PR open — needs merge" for such a row until `mergedAt` is recorded.
// No dedicated heal sweep exists for them: the re-poll of approved tasks
// nobody asked Mullion to merge (task-merge-repoll.ts, #2878) reads exactly
// that shape. This pins that it heals the legacy row as written — no branch,
// worktree, session or claim — driven through reconcileTasks, the real entry
// point. The re-poll's open / closed-unmerged / lookup-failure / interval /
// archived / grace behaviour is pinned in task-reconciler-pr-outcome.test.ts.

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";

const mocks = vi.hoisted(() => ({
  resolveRepoRef: vi.fn(),
  resolveGitHubToken: vi.fn(),
  getPullRequestByNumber: vi.fn(),
  closeIssue: vi.fn(),
  getIssueState: vi.fn(),
}));

// #4636 — reads the same tasks on the same tick; it has its own suite, and
// these tests count the lookups of the other sweeps.
vi.mock("../../src/services/task-pr-blocked.js", () => ({ processBlockedPrs: vi.fn() }));
vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveRepoRef: mocks.resolveRepoRef,
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: mocks.resolveGitHubToken,
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPullRequestByNumber: mocks.getPullRequestByNumber,
  closeIssue: mocks.closeIssue,
  getIssueState: mocks.getIssueState,
}));
// Never let a real systemd-run fire (test/global-setup.ts, issue #2003).
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  spawn: vi.fn(() => {
    const ee = new EventEmitter();
    setImmediate(() => ee.emit("exit", 0));
    return ee;
  }),
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { resetRepollLedgerForTests, REPOLL_GRACE_MS } =
  await import("../../src/services/task-merge-repoll.js");
const { tasks } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

const tmpDb = path.join(os.tmpdir(), `task-merged-heal-${process.pid}.db`);

describe("#2504 — a done task stuck on 'PR open — needs merge' after a hand-merge", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  beforeEach(() => {
    resetRepollLedgerForTests();
    mocks.resolveRepoRef.mockReset().mockResolvedValue({ owner: "o", repo: "r" });
    mocks.resolveGitHubToken.mockReset().mockResolvedValue("tok");
    mocks.closeIssue.mockReset().mockResolvedValue(undefined);
    // The human's PR already closed the issue.
    mocks.getIssueState.mockReset().mockResolvedValue({ state: "closed", labels: [] });
    mocks.getPullRequestByNumber.mockReset().mockResolvedValue({
      number: 9,
      state: "closed",
      merged: true,
      mergedAt: "2026-10-20T00:00:00Z",
      mergeable: null,
      mergeableState: "unknown",
      headSha: "sha-head",
      headRef: "fix-by-hand",
      baseRef: "main",
      title: "fix: by hand",
    });
  });

  it("records the merge and archives the legacy row in one reconciler tick", async () => {
    const app = await buildApp();
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "heal", cwd: "/tmp" },
    });
    // Exactly what the pre-#2503 issue-closed settle wrote: an unclaimed task
    // moved to done with the closing PR's number, and nothing else.
    const [legacy] = app.db
      .insert(tasks)
      .values({
        projectId: project.json().id as number,
        title: "fixed by a hand-merged PR",
        status: "done",
        issueNumber: 55,
        completedAt: new Date(Date.now() - REPOLL_GRACE_MS - 60_000),
        prNumber: 9,
      })
      .returning()
      .all();
    expect(legacy.claimedAt).toBeNull();
    expect(legacy.branchName).toBeNull();
    expect(legacy.worktreePath).toBeNull();
    expect(legacy.sessionId).toBeNull();

    await reconcileTasks(app);

    expect(mocks.getPullRequestByNumber).toHaveBeenCalledWith("tok", "o", "r", 9);
    const row = app.db.select().from(tasks).where(eq(tasks.id, legacy.id)).get()!;
    // `mergedAt` is what clears the board's badge (awaitingMerge.ts).
    expect(row.mergedAt).toEqual(new Date("2026-10-20T00:00:00Z"));
    expect(row.archivedAt).not.toBeNull();
    expect(row.status).toBe("done");
    expect(row.needsHumanReason).toBeNull();

    // Healed once: a later tick finds nothing left to poll.
    resetRepollLedgerForTests();
    await reconcileTasks(app);
    expect(mocks.getPullRequestByNumber).toHaveBeenCalledTimes(1);
    await app.close();
  });
});
