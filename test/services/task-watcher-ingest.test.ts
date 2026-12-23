// #490a — upsertIssueTask's "ingested" /ws/tasks broadcast, tested against
// a real app+DB (not the hand-mocked db object task-watcher.test.ts uses
// for startTaskWatcher's own scheduling logic): the existed-check +
// onConflictDoUpdate + returning() sequence this depends on is real SQLite
// upsert semantics that a hand mock can't faithfully replicate. Kept in its
// own file, not appended to task-watcher.test.ts, because that file's
// module-level vi.mock() calls replace github-integration.js/task-claim.js
// etc. wholesale — fine for unit-testing startTaskWatcher's scheduling in
// isolation, but would break buildApp()'s real route registration if a
// real-DB test shared the same module registry.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const mockBroadcastTaskEvent = vi.fn();
vi.mock("../../src/services/task-events.js", () => ({
  broadcastTaskEvent: mockBroadcastTaskEvent,
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks, sessions } = await import("../../src/db/schema.js");
const { upsertIssueTask } = await import("../../src/services/task-watcher.js");
const { FAILURE_REASON_LABEL_LOST, FAILURE_REASON_ISSUE_CLOSED } =
  await import("../../src/services/task-github-sync.js");
const { eq, and } = await import("drizzle-orm");

const tmpDb = path.join(os.tmpdir(), `task-watcher-ingest-test-${process.pid}.db`);

describe("upsertIssueTask (#490a)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let projectId: number;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    app = await buildApp();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "task-watcher-ingest-test-project-"));
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "ingest-test-project", cwd },
    });
    projectId = res.json().id;
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  beforeEach(() => {
    mockBroadcastTaskEvent.mockClear();
  });

  it("broadcasts an 'ingested' event with the new row's id on first sighting", () => {
    upsertIssueTask(app, projectId, {
      number: 900,
      title: "New issue",
      body: null,
      htmlUrl: "https://x/900",
      authorAssociation: "OWNER",
    });

    const [row] = app.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, 900)))
      .all();
    expect(mockBroadcastTaskEvent).toHaveBeenCalledExactlyOnceWith({
      taskId: row.id,
      projectId,
      kind: "ingested",
      ts: expect.any(Number),
    });
  });

  it("does not broadcast again on a re-sighting that changes a real column", () => {
    upsertIssueTask(app, projectId, {
      number: 901,
      title: "Original",
      body: null,
      htmlUrl: "https://x/901",
      authorAssociation: "OWNER",
    });
    mockBroadcastTaskEvent.mockClear();

    upsertIssueTask(app, projectId, {
      number: 901,
      title: "Retitled",
      body: null,
      htmlUrl: "https://x/901",
      authorAssociation: "OWNER",
    });

    expect(mockBroadcastTaskEvent).not.toHaveBeenCalled();
    const [row] = app.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, 901)))
      .all();
    expect(row.title).toBe("Retitled");
  });

  it("does not broadcast on a genuine no-op re-sighting (nothing changed)", () => {
    upsertIssueTask(app, projectId, {
      number: 902,
      title: "Stable",
      body: null,
      htmlUrl: "https://x/902",
      authorAssociation: "OWNER",
    });
    mockBroadcastTaskEvent.mockClear();

    upsertIssueTask(app, projectId, {
      number: 902,
      title: "Stable",
      body: null,
      htmlUrl: "https://x/902",
      authorAssociation: "OWNER",
    });

    expect(mockBroadcastTaskEvent).not.toHaveBeenCalled();
  });

  it("lands a first sighting at the bottom of its column (#4148)", () => {
    const issue = (number: number) => ({
      number,
      title: `Issue ${number}`,
      body: null,
      htmlUrl: `https://x/${number}`,
      authorAssociation: "OWNER",
    });
    const orderOf = (number: number) =>
      app.db.select().from(tasks).where(eq(tasks.issueNumber, number)).all()[0].boardOrder;

    upsertIssueTask(app, projectId, issue(950));
    app.db.update(tasks).set({ boardOrder: 40 }).where(eq(tasks.issueNumber, 950)).run();
    upsertIssueTask(app, projectId, issue(951));

    expect(orderOf(951)).toBe(41);
  });

  it("does not reset status/boardOrder on a re-sighting, and does not re-broadcast", () => {
    upsertIssueTask(app, projectId, {
      number: 903,
      title: "Claim me",
      body: null,
      htmlUrl: "https://x/903",
      authorAssociation: "OWNER",
    });
    app.db
      .update(tasks)
      .set({ status: "claimed" })
      .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, 903)))
      .run();
    mockBroadcastTaskEvent.mockClear();

    upsertIssueTask(app, projectId, {
      number: 903,
      title: "Claim me (edited)",
      body: null,
      htmlUrl: "https://x/903",
      authorAssociation: "OWNER",
    });

    expect(mockBroadcastTaskEvent).not.toHaveBeenCalled();
    const [row] = app.db
      .select()
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, 903)))
      .all();
    expect(row.status).toBe("claimed");
  });

  // #701 — the CASE WHEN title-invalidation logic in upsertIssueTask relies
  // on SQLite's ON CONFLICT DO UPDATE scoping rule (a bare/table-qualified
  // column reference in the SET/WHERE clause reads the row's CURRENT,
  // pre-update value). That's a real-DB semantic, not something a mocked
  // app.db could exercise faithfully — hence this file, not a unit test.
  describe("sub-issue hierarchy (#701)", () => {
    function rowFor(issueNumber: number) {
      return app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, issueNumber)))
        .get()!;
    }

    it("writes parentIssueNumber/parentIssueRepo on first sighting, title stays null", () => {
      upsertIssueTask(app, projectId, {
        number: 910,
        title: "Child",
        body: null,
        htmlUrl: "https://x/910",
        authorAssociation: "OWNER",
        parent: { repo: "owner/repo", number: 21 },
      });
      const row = rowFor(910);
      expect(row.parentIssueNumber).toBe(21);
      expect(row.parentIssueRepo).toBe("owner/repo");
      expect(row.parentIssueTitle).toBeNull();
    });

    it("a poll-sourced null parent clears a previously-stored one", () => {
      upsertIssueTask(app, projectId, {
        number: 911,
        title: "Was a child",
        body: null,
        htmlUrl: "https://x/911",
        authorAssociation: "OWNER",
        parent: { repo: "owner/repo", number: 22 },
      });
      upsertIssueTask(app, projectId, {
        number: 911,
        title: "Was a child",
        body: null,
        htmlUrl: "https://x/911",
        authorAssociation: "OWNER",
        parent: null,
      });
      const row = rowFor(911);
      expect(row.parentIssueNumber).toBeNull();
      expect(row.parentIssueRepo).toBeNull();
    });

    it("a webhook-sourced re-sighting (parent field omitted) preserves a stored parent", () => {
      upsertIssueTask(app, projectId, {
        number: 912,
        title: "Child",
        body: null,
        htmlUrl: "https://x/912",
        authorAssociation: "OWNER",
        parent: { repo: "owner/repo", number: 23 },
      });
      // Simulates routes/webhooks.ts's ingest path, which has no
      // parent_issue_url to read and never sets the field at all.
      upsertIssueTask(app, projectId, {
        number: 912,
        title: "Child (retitled)",
        body: null,
        htmlUrl: "https://x/912",
        authorAssociation: "OWNER",
      });
      const row = rowFor(912);
      expect(row.parentIssueNumber).toBe(23);
      expect(row.parentIssueRepo).toBe("owner/repo");
      expect(row.title).toBe("Child (retitled)");
    });

    it("a changed parent nulls a previously-filled title", () => {
      upsertIssueTask(app, projectId, {
        number: 913,
        title: "Child",
        body: null,
        htmlUrl: "https://x/913",
        authorAssociation: "OWNER",
        parent: { repo: "owner/repo", number: 24 },
      });
      app.db
        .update(tasks)
        .set({ parentIssueTitle: "Phase 4 — old title" })
        .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, 913)))
        .run();
      expect(rowFor(913).parentIssueTitle).toBe("Phase 4 — old title");

      upsertIssueTask(app, projectId, {
        number: 913,
        title: "Child",
        body: null,
        htmlUrl: "https://x/913",
        authorAssociation: "OWNER",
        parent: { repo: "owner/repo", number: 25 }, // re-parented
      });

      const row = rowFor(913);
      expect(row.parentIssueNumber).toBe(25);
      expect(row.parentIssueTitle).toBeNull();
    });

    it("an unchanged parent preserves a previously-filled title", () => {
      upsertIssueTask(app, projectId, {
        number: 914,
        title: "Child",
        body: null,
        htmlUrl: "https://x/914",
        authorAssociation: "OWNER",
        parent: { repo: "owner/repo", number: 26 },
      });
      app.db
        .update(tasks)
        .set({ parentIssueTitle: "Phase 6 — title" })
        .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, 914)))
        .run();

      // Re-sighted with the SAME parent, but a real column (title) also
      // changes — must still go through the onConflictDoUpdate branch
      // without touching parentIssueTitle.
      upsertIssueTask(app, projectId, {
        number: 914,
        title: "Child (edited)",
        body: null,
        htmlUrl: "https://x/914",
        authorAssociation: "OWNER",
        parent: { repo: "owner/repo", number: 26 },
      });

      const row = rowFor(914);
      expect(row.parentIssueNumber).toBe(26);
      expect(row.parentIssueTitle).toBe("Phase 6 — title");
      expect(row.title).toBe("Child (edited)");
    });

    it("writes subIssueTotal/subIssueCompleted and updates them on re-sighting", () => {
      upsertIssueTask(app, projectId, {
        number: 915,
        title: "Parent-shaped task",
        body: null,
        htmlUrl: "https://x/915",
        authorAssociation: "OWNER",
        subIssues: { total: 3, completed: 1 },
      });
      expect(rowFor(915).subIssueTotal).toBe(3);
      expect(rowFor(915).subIssueCompleted).toBe(1);

      upsertIssueTask(app, projectId, {
        number: 915,
        title: "Parent-shaped task",
        body: null,
        htmlUrl: "https://x/915",
        authorAssociation: "OWNER",
        subIssues: { total: 3, completed: 2 },
      });
      expect(rowFor(915).subIssueCompleted).toBe(2);
    });

    it("a webhook-sourced re-sighting (subIssues omitted) preserves stored sub-issue counts", () => {
      upsertIssueTask(app, projectId, {
        number: 916,
        title: "Parent-shaped task",
        body: null,
        htmlUrl: "https://x/916",
        authorAssociation: "OWNER",
        subIssues: { total: 4, completed: 0 },
      });
      upsertIssueTask(app, projectId, {
        number: 916,
        title: "Parent-shaped task (retitled)",
        body: null,
        htmlUrl: "https://x/916",
        authorAssociation: "OWNER",
      });
      const row = rowFor(916);
      expect(row.subIssueTotal).toBe(4);
      expect(row.subIssueCompleted).toBe(0);
    });
  });

  // #1016 — an issue with GitHub sub-issues is a tracking epic, not leaf
  // work: it must never be auto-claimable. Real-DB tests, same reasoning as
  // #701 above (the demotion path relies on a real UPDATE...WHERE CAS, not
  // something a mocked app.db could exercise faithfully).
  describe("epic guard (#1016)", () => {
    function rowFor(issueNumber: number) {
      return app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, issueNumber)))
        .get()!;
    }

    it("ingests an issue with sub-issues into backlog, not ready", () => {
      upsertIssueTask(app, projectId, {
        number: 960,
        title: "Tracking epic",
        body: null,
        htmlUrl: "https://x/960",
        authorAssociation: "OWNER",
        subIssues: { total: 5, completed: 0 },
      });

      expect(rowFor(960).status).toBe("backlog");
    });

    it("still ingests a leaf issue (no sub-issues) into ready", () => {
      upsertIssueTask(app, projectId, {
        number: 961,
        title: "Leaf work",
        body: null,
        htmlUrl: "https://x/961",
        authorAssociation: "OWNER",
        subIssues: { total: 0, completed: 0 },
      });

      expect(rowFor(961).status).toBe("ready");
    });

    it("demotes a ready task to backlog when a later sighting reveals sub-issues", () => {
      upsertIssueTask(app, projectId, {
        number: 962,
        title: "Was leaf-shaped",
        body: null,
        htmlUrl: "https://x/962",
        authorAssociation: "OWNER",
      });
      expect(rowFor(962).status).toBe("ready");
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, {
        number: 962,
        title: "Was leaf-shaped",
        body: null,
        htmlUrl: "https://x/962",
        authorAssociation: "OWNER",
        subIssues: { total: 2, completed: 0 },
      });

      const row = rowFor(962);
      expect(row.status).toBe("backlog");
      expect(mockBroadcastTaskEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: row.id,
          projectId,
          kind: "transition",
          from: "ready",
          to: "backlog",
        }),
      );
    });

    it("does not demote a claimed task when a later sighting reveals sub-issues", () => {
      upsertIssueTask(app, projectId, {
        number: 963,
        title: "Already claimed",
        body: null,
        htmlUrl: "https://x/963",
        authorAssociation: "OWNER",
      });
      app.db
        .update(tasks)
        .set({ status: "claimed" })
        .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, 963)))
        .run();
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, {
        number: 963,
        title: "Already claimed",
        body: null,
        htmlUrl: "https://x/963",
        authorAssociation: "OWNER",
        subIssues: { total: 2, completed: 0 },
      });

      const row = rowFor(963);
      expect(row.status).toBe("claimed");
      expect(mockBroadcastTaskEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ kind: "transition" }),
      );
    });

    // Regression test — caught in review before merge: without the
    // subIssueTotal-transition guard, this exact sequence silently flipped a
    // human's manual "drag back to ready" straight back to backlog on the
    // very next poll sweep, because GitHub's sub_issues_summary.total does
    // NOT drop when children close (only when unlinked) — so re-demoting on
    // every re-sighting of an already-known epic defeated the escape hatch
    // docs/tasks.md promises.
    it("does not re-demote a task a human dragged back to ready, once the epic count is already known", () => {
      upsertIssueTask(app, projectId, {
        number: 9631,
        title: "Epic",
        body: null,
        htmlUrl: "https://x/9631",
        authorAssociation: "OWNER",
        subIssues: { total: 3, completed: 0 },
      });
      expect(rowFor(9631).status).toBe("backlog");

      // A human overrides the guard, exactly as docs/tasks.md's own escape
      // hatch describes.
      app.db
        .update(tasks)
        .set({ status: "ready" })
        .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, 9631)))
        .run();
      mockBroadcastTaskEvent.mockClear();

      // Next poll sweep re-sights the same issue. All three children may
      // even have closed by now — GitHub's total is unchanged either way.
      upsertIssueTask(app, projectId, {
        number: 9631,
        title: "Epic",
        body: null,
        htmlUrl: "https://x/9631",
        authorAssociation: "OWNER",
        subIssues: { total: 3, completed: 3 },
      });

      const row = rowFor(9631);
      expect(row.status).toBe("ready");
      expect(mockBroadcastTaskEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ kind: "transition" }),
      );
    });

    it("a webhook-sourced re-sighting (subIssues omitted) never demotes", () => {
      upsertIssueTask(app, projectId, {
        number: 964,
        title: "Leaf-shaped",
        body: null,
        htmlUrl: "https://x/964",
        authorAssociation: "OWNER",
      });
      expect(rowFor(964).status).toBe("ready");

      upsertIssueTask(app, projectId, {
        number: 964,
        title: "Leaf-shaped (retitled)",
        body: null,
        htmlUrl: "https://x/964",
        authorAssociation: "OWNER",
      });

      expect(rowFor(964).status).toBe("ready");
    });
  });

  // Relabel-resurrection — a task auto-failed by syncUnlabeledIssueToLocal
  // for losing the tracking label springs back to ready/backlog the moment
  // a re-sighting confirms the label is present again. Real-DB tests, same
  // reasoning as #701 above: the CASE WHEN guard relies on SQLite's
  // ON-CONFLICT "bare column reads the pre-update value" semantics.
  describe("relabel resurrection", () => {
    function rowFor(issueNumber: number) {
      return app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, issueNumber)))
        .get()!;
    }

    function cancelTask(
      issueNumber: number,
      overrides: { failureReason?: string; branchName?: string; worktreePath?: string } = {},
    ) {
      app.db
        .update(tasks)
        .set({
          status: "cancelled",
          failureReason: overrides.failureReason ?? FAILURE_REASON_LABEL_LOST,
          completedAt: new Date(),
          branchName: overrides.branchName,
          worktreePath: overrides.worktreePath,
        })
        .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, issueNumber)))
        .run();
    }

    it("resurrects a label-lost cancelled task to ready on re-sighting", () => {
      upsertIssueTask(app, projectId, {
        number: 950,
        title: "Comes back",
        body: null,
        htmlUrl: "https://x/950",
        authorAssociation: "OWNER",
      });
      cancelTask(950);
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, {
        number: 950,
        title: "Comes back",
        body: null,
        htmlUrl: "https://x/950",
        authorAssociation: "OWNER",
      });

      const row = rowFor(950);
      expect(row.status).toBe("ready");
      expect(row.failureReason).toBeNull();
      expect(row.completedAt).toBeNull();
      expect(mockBroadcastTaskEvent).toHaveBeenCalledExactlyOnceWith({
        taskId: row.id,
        projectId,
        kind: "transition",
        from: "cancelled",
        to: "ready",
        ts: expect.any(Number),
      });
    });

    it("resurrects to backlog, not ready, when the body carries Manual: true", () => {
      upsertIssueTask(app, projectId, {
        number: 951,
        title: "Manual task",
        body: "## Notes\n\nManual: true\n",
        htmlUrl: "https://x/951",
        authorAssociation: "OWNER",
      });
      cancelTask(951);

      upsertIssueTask(app, projectId, {
        number: 951,
        title: "Manual task",
        body: "## Notes\n\nManual: true\n",
        htmlUrl: "https://x/951",
        authorAssociation: "OWNER",
      });

      expect(rowFor(951).status).toBe("backlog");
    });

    it("resurrects to backlog, not ready, when the issue carries sub-issues (#1016)", () => {
      upsertIssueTask(app, projectId, {
        number: 9510,
        title: "Epic task",
        body: null,
        htmlUrl: "https://x/9510",
        authorAssociation: "OWNER",
        subIssues: { total: 3, completed: 0 },
      });
      cancelTask(9510);

      upsertIssueTask(app, projectId, {
        number: 9510,
        title: "Epic task",
        body: null,
        htmlUrl: "https://x/9510",
        authorAssociation: "OWNER",
        subIssues: { total: 3, completed: 0 },
      });

      expect(rowFor(9510).status).toBe("backlog");
    });

    it("does not resurrect a task cancelled because its issue was closed", () => {
      upsertIssueTask(app, projectId, {
        number: 952,
        title: "Was closed",
        body: null,
        htmlUrl: "https://x/952",
        authorAssociation: "OWNER",
      });
      cancelTask(952, { failureReason: FAILURE_REASON_ISSUE_CLOSED });
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, {
        number: 952,
        title: "Was closed",
        body: null,
        htmlUrl: "https://x/952",
        authorAssociation: "OWNER",
      });

      expect(rowFor(952).status).toBe("cancelled");
      expect(mockBroadcastTaskEvent).not.toHaveBeenCalled();
    });

    // The mirror of the case above, but with a real column ALSO changing on
    // re-sighting — the ingest upsert's own `where` clause fires (title
    // changed) independently of resurrection, since resurrection is a
    // separate, independently-guarded UPDATE. Confirms the two don't get
    // confused: an ordinary title-changing re-sighting must not resurrect a
    // closed-reason cancelled task just because the main upsert wrote.
    it("does not resurrect a closed-reason cancelled task even when its title also changes", () => {
      upsertIssueTask(app, projectId, {
        number: 956,
        title: "Was closed",
        body: null,
        htmlUrl: "https://x/956",
        authorAssociation: "OWNER",
      });
      cancelTask(956, { failureReason: FAILURE_REASON_ISSUE_CLOSED });
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, {
        number: 956,
        title: "Was closed (retitled)",
        body: null,
        htmlUrl: "https://x/956",
        authorAssociation: "OWNER",
      });

      const row = rowFor(956);
      expect(row.status).toBe("cancelled");
      expect(row.title).toBe("Was closed (retitled)");
      expect(mockBroadcastTaskEvent).not.toHaveBeenCalled();
    });

    it("does not resurrect a label-lost task that has a branch (real work behind it)", () => {
      upsertIssueTask(app, projectId, {
        number: 953,
        title: "Had a branch",
        body: null,
        htmlUrl: "https://x/953",
        authorAssociation: "OWNER",
      });
      cancelTask(953, { branchName: "mullion/task-953" });
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, {
        number: 953,
        title: "Had a branch",
        body: null,
        htmlUrl: "https://x/953",
        authorAssociation: "OWNER",
      });

      expect(rowFor(953).status).toBe("cancelled");
      expect(mockBroadcastTaskEvent).not.toHaveBeenCalled();
    });

    it("does not resurrect a label-lost task that has a worktree (real work behind it)", () => {
      upsertIssueTask(app, projectId, {
        number: 954,
        title: "Had a worktree",
        body: null,
        htmlUrl: "https://x/954",
        authorAssociation: "OWNER",
      });
      cancelTask(954, { worktreePath: "/tmp/mullion-task-954" });
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, {
        number: 954,
        title: "Had a worktree",
        body: null,
        htmlUrl: "https://x/954",
        authorAssociation: "OWNER",
      });

      expect(rowFor(954).status).toBe("cancelled");
      expect(mockBroadcastTaskEvent).not.toHaveBeenCalled();
    });

    it("does not resurrect a task in a non-cancelled status", () => {
      upsertIssueTask(app, projectId, {
        number: 955,
        title: "Fine as-is",
        body: null,
        htmlUrl: "https://x/955",
        authorAssociation: "OWNER",
      });
      app.db
        .update(tasks)
        .set({ status: "claimed" })
        .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, 955)))
        .run();
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, {
        number: 955,
        title: "Fine as-is (retitled)",
        body: null,
        htmlUrl: "https://x/955",
        authorAssociation: "OWNER",
      });

      expect(rowFor(955).status).toBe("claimed");
      expect(mockBroadcastTaskEvent).not.toHaveBeenCalled();
    });
  });

  describe("Manual: true addition demotes an untouched ready task", () => {
    const issue = (number: number, body: string | null) => ({
      htmlUrl: "https://x/980",
      authorAssociation: "OWNER",
      number,
      title: `Issue ${number}`,
      body,
    });
    const rowFor = (n: number) =>
      app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, n)))
        .all()[0];
    const transitions = () =>
      mockBroadcastTaskEvent.mock.calls.filter(([e]) => e.kind === "transition").map(([e]) => e);

    it("the edit that adds the directive moves ready to backlog and records the transition", () => {
      upsertIssueTask(app, projectId, issue(980, "Spec.\n"));
      expect(rowFor(980).status).toBe("ready");
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, issue(980, "Spec.\nManual: true\n"));

      const row = rowFor(980);
      expect(row.status).toBe("backlog");
      expect(transitions()).toEqual([
        expect.objectContaining({ taskId: row.id, from: "ready", to: "backlog" }),
      ]);
    });

    it("a later re-sighting does not demote a task a human moved back to ready", () => {
      upsertIssueTask(app, projectId, issue(981, "Spec.\n"));
      upsertIssueTask(app, projectId, issue(981, "Spec.\nManual: true\n"));
      app.db
        .update(tasks)
        .set({ status: "ready" })
        .where(eq(tasks.id, rowFor(981).id))
        .run();
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, issue(981, "Spec.\nManual: true\nedited"));

      expect(rowFor(981).status).toBe("ready");
      expect(transitions()).toEqual([]);
    });

    it("leaves a task that is not ready untouched", () => {
      upsertIssueTask(app, projectId, issue(982, "Spec.\n"));
      app.db
        .update(tasks)
        .set({ status: "claimed" })
        .where(eq(tasks.id, rowFor(982).id))
        .run();
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, issue(982, "Spec.\nManual: true\n"));

      expect(rowFor(982).status).toBe("claimed");
      expect(transitions()).toEqual([]);
    });

    it("leaves a ready task that already has a session untouched", () => {
      upsertIssueTask(app, projectId, issue(983, "Spec.\n"));
      const [session] = app.db
        .insert(sessions)
        .values({ projectId, command: "bash", status: "active" })
        .returning()
        .all();
      app.db
        .update(tasks)
        .set({ sessionId: session.id })
        .where(eq(tasks.id, rowFor(983).id))
        .run();
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, issue(983, "Spec.\nManual: true\n"));

      expect(rowFor(983).status).toBe("ready");
      expect(transitions()).toEqual([]);
    });
  });

  describe("Manual: true removal promotes a parked task", () => {
    const base = { htmlUrl: "https://x/970", authorAssociation: "OWNER" };
    const MANUAL = "Spec.\nManual: true\n";
    const issue = (number: number, body: string | null, extra: object = {}) => ({
      ...base,
      number,
      title: `Issue ${number}`,
      body,
      ...extra,
    });
    function rowFor(issueNumber: number) {
      const [row] = app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, issueNumber)))
        .all();
      return row;
    }
    const transitions = () =>
      mockBroadcastTaskEvent.mock.calls.filter(([e]) => e.kind === "transition").map(([e]) => e);

    it("the edit that removes the directive moves backlog to ready and records the transition", () => {
      upsertIssueTask(app, projectId, issue(970, MANUAL));
      expect(rowFor(970).status).toBe("backlog");
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, issue(970, "Spec.\n"));

      const row = rowFor(970);
      expect(row.status).toBe("ready");
      expect(transitions()).toEqual([
        expect.objectContaining({ taskId: row.id, from: "backlog", to: "ready" }),
      ]);
    });

    it("a re-sighting that leaves the directive in place does not promote", () => {
      upsertIssueTask(app, projectId, issue(971, MANUAL));
      upsertIssueTask(app, projectId, issue(971, `${MANUAL}more`));
      expect(rowFor(971).status).toBe("backlog");
    });

    it("a later re-sighting does not promote a task a human moved back to backlog", () => {
      upsertIssueTask(app, projectId, issue(972, MANUAL));
      upsertIssueTask(app, projectId, issue(972, "Spec.\n"));
      expect(rowFor(972).status).toBe("ready");
      app.db
        .update(tasks)
        .set({ status: "backlog" })
        .where(eq(tasks.id, rowFor(972).id))
        .run();
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, issue(972, "Spec.\nedited"));

      expect(rowFor(972).status).toBe("backlog");
      expect(transitions()).toEqual([]);
    });

    it("leaves a task that is not in backlog untouched", () => {
      upsertIssueTask(app, projectId, issue(973, MANUAL));
      app.db
        .update(tasks)
        .set({ status: "claimed" })
        .where(eq(tasks.id, rowFor(973).id))
        .run();
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, issue(973, "Spec.\n"));

      expect(rowFor(973).status).toBe("claimed");
      expect(transitions()).toEqual([]);
    });

    it("leaves a backlog task that already has a session untouched", () => {
      upsertIssueTask(app, projectId, issue(974, MANUAL));
      const [session] = app.db
        .insert(sessions)
        .values({ projectId, command: "bash", status: "active" })
        .returning()
        .all();
      app.db
        .update(tasks)
        .set({ sessionId: session.id })
        .where(eq(tasks.id, rowFor(974).id))
        .run();
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, issue(974, "Spec.\n"));

      expect(rowFor(974).status).toBe("backlog");
      expect(transitions()).toEqual([]);
    });

    it("keeps an epic with open sub-issues parked", () => {
      upsertIssueTask(app, projectId, issue(975, MANUAL));
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(
        app,
        projectId,
        issue(975, "Spec.\n", { subIssues: { total: 2, completed: 1 } }),
      );

      expect(rowFor(975).status).toBe("backlog");
      expect(transitions()).toEqual([]);
    });

    it("an unrelated body edit on a task that never had the directive is a no-op", () => {
      upsertIssueTask(app, projectId, issue(976, "Spec.\n"));
      app.db
        .update(tasks)
        .set({ status: "backlog" })
        .where(eq(tasks.id, rowFor(976).id))
        .run();
      mockBroadcastTaskEvent.mockClear();

      upsertIssueTask(app, projectId, issue(976, "Spec, edited.\n"));

      expect(rowFor(976).status).toBe("backlog");
      expect(transitions()).toEqual([]);
    });
  });
});
