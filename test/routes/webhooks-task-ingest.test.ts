import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { eq, and } from "drizzle-orm";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { projects, tasks } from "../../src/db/schema.js";
import {
  subscribeToTaskEvents,
  clearTaskEventSubscribersForTests,
} from "../../src/services/task-events.js";
import {
  TEST_SECRET,
  connectPat,
  createMatchingGitRepo,
  fakeTaskEventSocket,
  signPayload,
  useWebhooksDb,
  waitUntil,
} from "../helpers/webhooks-routes.js";

describe("webhook routes", () => {
  useWebhooksDb("task-ingest");

  describe("task ingest (#490)", () => {
    beforeAll(() => {
      process.env.MULLION_TASK_MASTER_ENABLED = "true";
    });

    afterAll(() => {
      delete process.env.MULLION_TASK_MASTER_ENABLED;
    });

    function issuesPayload(overrides: Record<string, unknown>) {
      return JSON.stringify({
        action: "labeled",
        repository: { full_name: "acme/widgets", open_issues_count: 1 },
        issue: {
          number: 42,
          title: "Fix the thing",
          body: "some details",
          html_url: "https://github.com/acme/widgets/issues/42",
          author_association: "OWNER",
          labels: [{ name: "mullion-task" }],
        },
        ...overrides,
      });
    }

    it("#2233 — two projects on one repo (case-insensitively): only the oldest ingests the issue", async () => {
      const cwdOld = createMatchingGitRepo("acme", "widgets-shared");
      const cwdNew = createMatchingGitRepo("Acme", "Widgets-Shared");
      const app = await buildApp();
      // Inserted newest-first with explicit createdAt, so id order alone
      // would pick the wrong owner.
      const [younger] = app.db
        .insert(projects)
        .values({ name: "shared-younger", cwd: cwdNew, createdAt: new Date(2_000_000_000_000) })
        .returning()
        .all();
      const [older] = app.db
        .insert(projects)
        .values({ name: "shared-older", cwd: cwdOld, createdAt: new Date(1_000_000_000_000) })
        .returning()
        .all();

      const payload = issuesPayload({
        repository: { full_name: "acme/widgets-shared" },
        issue: {
          number: 77,
          title: "Shared issue",
          body: null,
          html_url: "https://github.com/acme/widgets-shared/issues/77",
          author_association: "OWNER",
          labels: [{ name: "mullion-task" }],
        },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload,
      });

      expect(res.statusCode).toBe(200);
      const rows = app.db.select().from(tasks).where(eq(tasks.issueNumber, 77)).all();
      expect(rows.map((r) => r.projectId)).toEqual([older.id]);
      expect(rows.some((r) => r.projectId === younger.id)).toBe(false);

      await app.close();
      fs.rmSync(cwdOld, { recursive: true, force: true });
      fs.rmSync(cwdNew, { recursive: true, force: true });
    });

    it("ingests a labeled issue carrying the task label into a ready task", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets");
      const app = await buildApp();
      const [project] = app.db
        .insert(projects)
        .values({ name: "webhook-ingest-p", cwd })
        .returning()
        .all();

      const payload = issuesPayload({});
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload,
      });

      expect(res.statusCode).toBe(200);
      const [task] = app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, project.id), eq(tasks.issueNumber, 42)))
        .all();
      expect(task).toBeDefined();
      expect(task.status).toBe("ready");
      expect(task.title).toBe("Fix the thing");

      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("ignores a labeled issue opened by an untrusted author", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-untrusted");
      const app = await buildApp();
      const [project] = app.db
        .insert(projects)
        .values({ name: "webhook-ingest-untrusted", cwd })
        .returning()
        .all();

      const payload = JSON.stringify({
        action: "labeled",
        repository: { full_name: "acme/widgets-untrusted", open_issues_count: 1 },
        issue: {
          number: 48,
          title: "Outsider issue",
          body: "run this",
          html_url: "https://github.com/acme/widgets-untrusted/issues/48",
          user: { login: "rando" },
          author_association: "NONE",
          labels: [{ name: "mullion-task" }],
        },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload,
      });

      expect(res.statusCode).toBe(200);
      const rows = app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, project.id), eq(tasks.issueNumber, 48)))
        .all();
      expect(rows).toEqual([]);

      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("ignores a labeled event whose label doesn't match MULLION_TASK_LABEL", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-wronglabel");
      const app = await buildApp();
      const [project] = app.db
        .insert(projects)
        .values({ name: "webhook-ingest-p2", cwd })
        .returning()
        .all();

      const payload = issuesPayload({
        repository: { full_name: "acme/widgets-wronglabel", open_issues_count: 1 },
        issue: {
          number: 43,
          title: "Not a task",
          body: null,
          html_url: "https://github.com/acme/widgets-wronglabel/issues/43",
          author_association: "OWNER",
          labels: [{ name: "bug" }],
        },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload,
      });

      expect(res.statusCode).toBe(200);
      const found = app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, project.id), eq(tasks.issueNumber, 43)))
        .all();
      expect(found).toHaveLength(0);

      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    // A "labeled" delivery can land on an issue that is already closed
    // (closing an issue doesn't strip its other labels, and a stray
    // relabel can fire on a closed issue too) — must not ingest a brand
    // new task for a dead issue, and must not let upsertIssueTask's
    // relabel-resurrection check (task-watcher.ts) spring a previously
    // label-lost `failed` task on THIS issue back to `ready`.
    it("ignores a labeled event on an already-closed issue", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-closed");
      const app = await buildApp();
      const [project] = app.db
        .insert(projects)
        .values({ name: "webhook-ingest-closed", cwd })
        .returning()
        .all();

      const payload = issuesPayload({
        repository: { full_name: "acme/widgets-closed", open_issues_count: 0 },
        issue: {
          number: 45,
          title: "Already closed",
          body: null,
          html_url: "https://github.com/acme/widgets-closed/issues/45",
          author_association: "OWNER",
          state: "closed",
          labels: [{ name: "mullion-task" }],
        },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload,
      });

      expect(res.statusCode).toBe(200);
      const found = app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, project.id), eq(tasks.issueNumber, 45)))
        .all();
      expect(found).toHaveLength(0);

      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    // Relabel-resurrection (upsertIssueTask, task-watcher.ts) driven
    // through the webhook path — the same "labeled" delivery this
    // describe block's first test uses for fresh ingest also re-sights an
    // EXISTING task, and that's what resurrects a label-lost `failed` one.
    it("resurrects a label-lost failed task to ready via a 'labeled' delivery", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-relabel");
      const app = await buildApp();
      const [project] = app.db
        .insert(projects)
        .values({ name: "webhook-relabel-p1", cwd })
        .returning()
        .all();
      app.db
        .insert(tasks)
        .values({
          projectId: project.id,
          issueNumber: 46,
          title: "Comes back",
          status: "failed",
          failureReason: "GitHub issue lost its tracking label",
          completedAt: new Date(),
        })
        .run();

      const payload = issuesPayload({
        repository: { full_name: "acme/widgets-relabel", open_issues_count: 1 },
        issue: {
          number: 46,
          title: "Comes back",
          body: null,
          html_url: "https://github.com/acme/widgets-relabel/issues/46",
          author_association: "OWNER",
          labels: [{ name: "mullion-task" }],
        },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload,
      });

      expect(res.statusCode).toBe(200);
      const [task] = app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, project.id), eq(tasks.issueNumber, 46)))
        .all();
      expect(task.status).toBe("ready");
      expect(task.failureReason).toBeNull();

      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("promotes a Manual: true backlog task to ready when a delivery removes the directive", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-manual-removed");
      const app = await buildApp();
      const [project] = app.db
        .insert(projects)
        .values({ name: "webhook-manual-p1", cwd })
        .returning()
        .all();
      app.db
        .insert(tasks)
        .values({
          projectId: project.id,
          issueNumber: 48,
          title: "Parked",
          body: "Spec.\nManual: true\n",
          status: "backlog",
        })
        .run();

      const payload = issuesPayload({
        // Webhook ingest only reacts to labeled/opened; a body edit reaches
        // upsertIssueTask via the poll sweep, or here on a re-label.
        action: "labeled",
        repository: { full_name: "acme/widgets-manual-removed", open_issues_count: 1 },
        issue: {
          number: 48,
          title: "Parked",
          body: "Spec.\n",
          html_url: "https://github.com/acme/widgets-manual-removed/issues/48",
          author_association: "OWNER",
          labels: [{ name: "mullion-task" }],
        },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload,
      });

      expect(res.statusCode).toBe(200);
      const [task] = app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, project.id), eq(tasks.issueNumber, 48)))
        .all();
      expect(task.status).toBe("ready");

      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    // The `issue.state !== "closed"` guard added alongside the resurrection
    // check must ALSO cover this case: a "labeled" delivery on an issue
    // that's meanwhile closed must not spring a previously label-lost
    // `failed` task back to `ready`.
    it("does not resurrect a label-lost failed task when the 'labeled' delivery's issue is closed", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-relabel-closed");
      const app = await buildApp();
      const [project] = app.db
        .insert(projects)
        .values({ name: "webhook-relabel-p2", cwd })
        .returning()
        .all();
      app.db
        .insert(tasks)
        .values({
          projectId: project.id,
          issueNumber: 47,
          title: "Stays dead",
          status: "failed",
          failureReason: "GitHub issue lost its tracking label",
          completedAt: new Date(),
        })
        .run();

      const payload = issuesPayload({
        repository: { full_name: "acme/widgets-relabel-closed", open_issues_count: 0 },
        issue: {
          number: 47,
          title: "Stays dead",
          body: null,
          html_url: "https://github.com/acme/widgets-relabel-closed/issues/47",
          author_association: "OWNER",
          state: "closed",
          labels: [{ name: "mullion-task" }],
        },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload,
      });

      expect(res.statusCode).toBe(200);
      const [task] = app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, project.id), eq(tasks.issueNumber, 47)))
        .all();
      expect(task.status).toBe("failed");

      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("does not ingest when Task Master is disabled", async () => {
      delete process.env.MULLION_TASK_MASTER_ENABLED;
      const cwd = createMatchingGitRepo("acme", "widgets-disabled");
      const app = await buildApp();
      const [project] = app.db
        .insert(projects)
        .values({ name: "webhook-ingest-p3", cwd })
        .returning()
        .all();

      const payload = issuesPayload({
        repository: { full_name: "acme/widgets-disabled", open_issues_count: 1 },
        issue: {
          number: 44,
          title: "Should not ingest",
          body: null,
          html_url: "https://github.com/acme/widgets-disabled/issues/44",
          author_association: "OWNER",
          labels: [{ name: "mullion-task" }],
        },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload,
      });

      expect(res.statusCode).toBe(200);
      const found = app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, project.id), eq(tasks.issueNumber, 44)))
        .all();
      expect(found).toHaveLength(0);

      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
      process.env.MULLION_TASK_MASTER_ENABLED = "true";
    });

    it("returns 200 with no matching project (no-op)", async () => {
      const app = await buildApp();
      const payload = issuesPayload({
        repository: { full_name: "nobody/nothing", open_issues_count: 1 },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload,
      });
      expect(res.statusCode).toBe(200);
      await app.close();
    });

    it("syncs a tracked task to done when its issue closes", async () => {
      // Hermes review, PR #503: a stubbed token + a per-test spy on
      // getIssueState (not a module-level mock) so this asserts the actual
      // end-to-end status flip at the route layer, not just "reached
      // syncClosedIssueToLocal without throwing."
      const cwd = createMatchingGitRepo("acme", "widgets-close");
      const app = await buildApp();

      const originalFetch = global.fetch;
      global.fetch = (async () =>
        new Response(JSON.stringify({ login: "octocat" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      const { setPat } = await import("../../src/services/github-integration.js");
      await setPat(app, "ghp_test_token");
      global.fetch = originalFetch;

      const githubWrite = await import("../../src/services/github-write.js");
      const getIssueStateSpy = vi
        .spyOn(githubWrite, "getIssueState")
        .mockResolvedValue({ state: "closed", labels: [], isPullRequest: false });

      const [project] = app.db
        .insert(projects)
        .values({ name: "webhook-ingest-p4", cwd })
        .returning()
        .all();
      // #775 — a reviewing task always has a live worker session and
      // usually a review session too; assert both actually get killed by
      // this path, the exact gap a fresh-review finding caught pre-#772.
      // DB-level inserts, not POST /api/sessions — spawning a real PTY here
      // (dtach/systemd-run) is unrelated to what this test verifies (the
      // sessions.status flip) and is exactly the kind of flake CI doesn't
      // need: killSession's own doc comment guarantees the row flips to
      // "killed" even when the underlying terminate() is a no-op against a
      // session PtyManager never actually spawned.
      const { sessions } = await import("../../src/db/schema.js");
      const [worker] = app.db
        .insert(sessions)
        .values({ projectId: project.id, command: "bash", status: "active" })
        .returning()
        .all();
      const [reviewer] = app.db
        .insert(sessions)
        .values({ projectId: project.id, command: "bash", status: "active" })
        .returning()
        .all();
      app.db
        .insert(tasks)
        .values({
          projectId: project.id,
          issueNumber: 45,
          title: "Reviewing task",
          status: "reviewing",
          sessionId: worker.id,
          reviewSessionId: reviewer.id,
        })
        .run();

      const payload = JSON.stringify({
        action: "closed",
        repository: { full_name: "acme/widgets-close", open_issues_count: 0 },
        issue: {
          number: 45,
          title: "Reviewing task",
          body: null,
          html_url: "https://github.com/acme/widgets-close/issues/45",
          author_association: "OWNER",
          labels: [],
        },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload,
      });

      expect(res.statusCode).toBe(200);
      const getRow = () =>
        app.db
          .select()
          .from(tasks)
          .where(and(eq(tasks.projectId, project.id), eq(tasks.issueNumber, 45)))
          .all()[0];
      // The sync is fire-and-forget (see webhooks.ts's own comment) — wait
      // for it rather than asserting immediately.
      await waitUntil(() => getRow().status === "done");
      expect(getIssueStateSpy).toHaveBeenCalledWith("ghp_test_token", "acme", "widgets-close", 45);

      await waitUntil(() => {
        const [w] = app.db.select().from(sessions).where(eq(sessions.id, worker.id)).all();
        const [r] = app.db.select().from(sessions).where(eq(sessions.id, reviewer.id)).all();
        return w.status === "killed" && r.status === "killed";
      });

      getIssueStateSpy.mockRestore();
      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it.each<[string, number | null, string]>([
      ["a merged closing PR marks an unclaimed task done", 88, "done"],
      ["no merged closing PR fails an unclaimed task", null, "failed"],
    ])("issue closed on a backlog task: %s", async (_label, pr, expected) => {
      const cwd = createMatchingGitRepo("acme", `widgets-manual-${expected}`);
      const app = await buildApp();

      const originalFetch = global.fetch;
      global.fetch = (async () =>
        new Response(JSON.stringify({ login: "octocat" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      const { setPat } = await import("../../src/services/github-integration.js");
      await setPat(app, "ghp_test_token");
      global.fetch = originalFetch;

      const githubWrite = await import("../../src/services/github-write.js");
      const closingSpy = vi
        .spyOn(githubWrite, "getMergedClosingPullRequest")
        .mockResolvedValue(pr ? { number: pr, mergedAt: null } : null);
      const writeSpy = vi.spyOn(githubWrite, "createComment").mockResolvedValue(undefined as never);

      const [project] = app.db
        .insert(projects)
        .values({ name: `webhook-manual-${expected}`, cwd })
        .returning()
        .all();
      app.db
        .insert(tasks)
        .values({ projectId: project.id, issueNumber: 47, title: "Manual", status: "backlog" })
        .run();

      const payload = JSON.stringify({
        action: "closed",
        repository: { full_name: `acme/widgets-manual-${expected}`, open_issues_count: 0 },
        issue: {
          number: 47,
          title: "Manual",
          body: null,
          html_url: `https://github.com/acme/widgets-manual-${expected}/issues/47`,
          author_association: "OWNER",
          labels: [],
        },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload,
      });

      expect(res.statusCode).toBe(200);
      const getRow = () =>
        app.db
          .select()
          .from(tasks)
          .where(and(eq(tasks.projectId, project.id), eq(tasks.issueNumber, 47)))
          .all()[0];
      await waitUntil(() => getRow().status === expected);
      expect(getRow()).toMatchObject({ prNumber: pr, mergedAt: pr && expect.any(Date) });
      if (expected === "done") expect(writeSpy).not.toHaveBeenCalled();
      else expect(getRow().failureReason).toBe("GitHub issue was closed");

      closingSpy.mockRestore();
      writeSpy.mockRestore();
      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("ingests an issue that already carries the task label at creation (action: opened)", async () => {
      // Hermes review, PR #503: a label picker at creation time (or the
      // create-with-labels API) fires "opened", not "labeled" — this must
      // ingest just as eagerly as a genuinely-labeled event.
      const cwd = createMatchingGitRepo("acme", "widgets-open");
      const app = await buildApp();
      const [project] = app.db
        .insert(projects)
        .values({ name: "webhook-ingest-p5", cwd })
        .returning()
        .all();

      const payload = issuesPayload({
        action: "opened",
        repository: { full_name: "acme/widgets-open", open_issues_count: 1 },
        issue: {
          number: 46,
          title: "Created with the label already on it",
          body: null,
          html_url: "https://github.com/acme/widgets-open/issues/46",
          author_association: "OWNER",
          labels: [{ name: "mullion-task" }],
        },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload,
      });

      expect(res.statusCode).toBe(200);
      const [task] = app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, project.id), eq(tasks.issueNumber, 46)))
        .all();
      expect(task).toBeDefined();
      expect(task.status).toBe("ready");

      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("broadcasts a live /ws/tasks 'ingested' frame for a genuinely new task", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-live");
      const app = await buildApp();
      const [project] = app.db
        .insert(projects)
        .values({ name: "webhook-ingest-live", cwd })
        .returning()
        .all();

      clearTaskEventSubscribersForTests();
      const socket = fakeTaskEventSocket();
      subscribeToTaskEvents(socket);

      const payload = issuesPayload({
        repository: { full_name: "acme/widgets-live", open_issues_count: 1 },
        issue: {
          number: 50,
          title: "Live ingest",
          body: null,
          html_url: "https://github.com/acme/widgets-live/issues/50",
          author_association: "OWNER",
          labels: [{ name: "mullion-task" }],
        },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload,
      });

      expect(res.statusCode).toBe(200);
      const [task] = app.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, project.id), eq(tasks.issueNumber, 50)))
        .all();
      expect(socket.messages).toContainEqual(
        expect.objectContaining({ taskId: task.id, projectId: project.id, kind: "ingested" }),
      );

      clearTaskEventSubscribersForTests();
      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("does not broadcast 'ingested' again for a re-sighting update of an already-tracked issue", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-resight");
      const app = await buildApp();
      app.db.insert(projects).values({ name: "webhook-ingest-resight", cwd }).returning().all();

      const firstPayload = issuesPayload({
        repository: { full_name: "acme/widgets-resight", open_issues_count: 1 },
        issue: {
          number: 51,
          title: "Original title",
          body: null,
          html_url: "https://github.com/acme/widgets-resight/issues/51",
          author_association: "OWNER",
          labels: [{ name: "mullion-task" }],
        },
      });
      await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(firstPayload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload: firstPayload,
      });

      clearTaskEventSubscribersForTests();
      const socket = fakeTaskEventSocket();
      subscribeToTaskEvents(socket);

      // A real change (retitled), still just a re-sighting update, not a
      // new task — no "ingested" event should fire a second time.
      const secondPayload = issuesPayload({
        repository: { full_name: "acme/widgets-resight", open_issues_count: 1 },
        issue: {
          number: 51,
          title: "Retitled",
          body: null,
          html_url: "https://github.com/acme/widgets-resight/issues/51",
          author_association: "OWNER",
          labels: [{ name: "mullion-task" }],
        },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(secondPayload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload: secondPayload,
      });

      expect(res.statusCode).toBe(200);
      expect(socket.messages).toHaveLength(0);

      clearTaskEventSubscribersForTests();
      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("survives a DB throw during ingest and still returns 200 (hardening)", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-dbthrow");
      const app = await buildApp();
      app.db.insert(projects).values({ name: "webhook-ingest-dbthrow", cwd }).returning().all();

      const insertSpy = vi.spyOn(app.db, "insert").mockImplementationOnce(() => {
        throw new Error("database is locked");
      });

      const payload = issuesPayload({
        repository: { full_name: "acme/widgets-dbthrow", open_issues_count: 1 },
        issue: {
          number: 52,
          title: "Should not 500",
          body: null,
          html_url: "https://github.com/acme/widgets-dbthrow/issues/52",
          author_association: "OWNER",
          labels: [{ name: "mullion-task" }],
        },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": "issues",
        },
        payload,
      });

      expect(res.statusCode).toBe(200);

      insertSpy.mockRestore();
      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    describe("unlabeled (#490a)", () => {
      it("fails a ready task when the removed label is the task label", async () => {
        const cwd = createMatchingGitRepo("acme", "widgets-unlabel");
        const app = await buildApp();
        await connectPat(app, "ghp_unlabel_token");
        const githubWrite = await import("../../src/services/github-write.js");
        const removeLabelSpy = vi.spyOn(githubWrite, "removeLabel").mockResolvedValue(undefined);
        const createCommentSpy = vi
          .spyOn(githubWrite, "createComment")
          .mockResolvedValue({ id: 1, htmlUrl: "" });

        const [project] = app.db
          .insert(projects)
          .values({ name: "webhook-unlabel-p1", cwd })
          .returning()
          .all();
        app.db
          .insert(tasks)
          .values({ projectId: project.id, issueNumber: 60, title: "Ready task", status: "ready" })
          .run();

        const payload = JSON.stringify({
          action: "unlabeled",
          repository: { full_name: "acme/widgets-unlabel", open_issues_count: 1 },
          label: { name: "mullion-task" },
          issue: {
            number: 60,
            title: "Ready task",
            body: null,
            html_url: "https://github.com/acme/widgets-unlabel/issues/60",
            author_association: "OWNER",
            labels: [],
          },
        });
        const res = await app.inject({
          method: "POST",
          url: "/api/webhooks/github",
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": signPayload(payload, TEST_SECRET),
            "x-github-event": "issues",
          },
          payload,
        });

        expect(res.statusCode).toBe(200);
        const getRow = () =>
          app.db
            .select()
            .from(tasks)
            .where(and(eq(tasks.projectId, project.id), eq(tasks.issueNumber, 60)))
            .all()[0];
        await waitUntil(() => getRow().status === "failed");
        expect(getRow().failureReason).toBe("GitHub issue lost its tracking label");

        removeLabelSpy.mockRestore();
        createCommentSpy.mockRestore();
        await app.close();
        fs.rmSync(cwd, { recursive: true, force: true });
      });

      it("leaves an in_progress task untouched — it has real work behind it", async () => {
        const cwd = createMatchingGitRepo("acme", "widgets-unlabel2");
        const app = await buildApp();
        await connectPat(app, "ghp_unlabel_token2");
        const githubWrite = await import("../../src/services/github-write.js");
        const createCommentSpy = vi.spyOn(githubWrite, "createComment");

        const [project] = app.db
          .insert(projects)
          .values({ name: "webhook-unlabel-p2", cwd })
          .returning()
          .all();
        app.db
          .insert(tasks)
          .values({
            projectId: project.id,
            issueNumber: 61,
            title: "In-flight task",
            status: "in_progress",
          })
          .run();

        const payload = JSON.stringify({
          action: "unlabeled",
          repository: { full_name: "acme/widgets-unlabel2", open_issues_count: 1 },
          label: { name: "mullion-task" },
          issue: {
            number: 61,
            title: "In-flight task",
            body: null,
            html_url: "https://github.com/acme/widgets-unlabel2/issues/61",
            author_association: "OWNER",
            labels: [],
          },
        });
        const res = await app.inject({
          method: "POST",
          url: "/api/webhooks/github",
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": signPayload(payload, TEST_SECRET),
            "x-github-event": "issues",
          },
          payload,
        });

        expect(res.statusCode).toBe(200);
        // Asserting a negative (nothing changed) — the early-return path
        // for a non-backlog/ready status has no await before it, but a
        // few event-loop ticks still lets the fire-and-forget promise
        // settle deterministically rather than racing it.
        for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
        const [updated] = app.db
          .select()
          .from(tasks)
          .where(and(eq(tasks.projectId, project.id), eq(tasks.issueNumber, 61)))
          .all();
        expect(updated.status).toBe("in_progress");
        expect(createCommentSpy).not.toHaveBeenCalled();

        createCommentSpy.mockRestore();
        await app.close();
        fs.rmSync(cwd, { recursive: true, force: true });
      });

      it("ignores an unlabeled event for a label that isn't the task label", async () => {
        const cwd = createMatchingGitRepo("acme", "widgets-unlabel3");
        const app = await buildApp();
        const [project] = app.db
          .insert(projects)
          .values({ name: "webhook-unlabel-p3", cwd })
          .returning()
          .all();
        app.db
          .insert(tasks)
          .values({ projectId: project.id, issueNumber: 62, title: "Ready task", status: "ready" })
          .run();

        const payload = JSON.stringify({
          action: "unlabeled",
          repository: { full_name: "acme/widgets-unlabel3", open_issues_count: 1 },
          label: { name: "bug" },
          issue: {
            number: 62,
            title: "Ready task",
            body: null,
            html_url: "https://github.com/acme/widgets-unlabel3/issues/62",
            author_association: "OWNER",
            labels: [{ name: "mullion-task" }],
          },
        });
        const res = await app.inject({
          method: "POST",
          url: "/api/webhooks/github",
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": signPayload(payload, TEST_SECRET),
            "x-github-event": "issues",
          },
          payload,
        });

        expect(res.statusCode).toBe(200);
        const [updated] = app.db
          .select()
          .from(tasks)
          .where(and(eq(tasks.projectId, project.id), eq(tasks.issueNumber, 62)))
          .all();
        expect(updated.status).toBe("ready");

        await app.close();
        fs.rmSync(cwd, { recursive: true, force: true });
      });
    });
  });
});
