import { describe, it, expect, vi } from "vitest";
import {
  type TestApp,
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  createGitRepo,
  createTaskProject as createProject,
  setupTasksRouteTestLifecycle,
} from "../helpers/tasks-routes-harness.js";
import { tasks } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { applySettingsPatch } from "../../src/services/settings.js";
import { clearHermesKey, setHermesKey } from "../../src/services/hermes-integration.js";
import { DELETE, GET, PATCH, POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());

const insertTask = (app: TestApp, values: typeof tasks.$inferInsert) =>
  app.db.insert(tasks).values(values).returning().all()[0];
const taskRow = (app: TestApp, id: number) =>
  app.db.select().from(tasks).where(eq(tasks.id, id)).all()[0];

// A project plus one local task created through POST /api/tasks.
async function projectWithTask(app: TestApp, cwd: string, title: string) {
  const projectId = await createProject(app, cwd);
  const created = (await POST(app, "/api/tasks", { projectId, title })).json();
  return { projectId, created };
}

describe("local task CRUD (6.9/#233)", () => {
  setupTasksRouteTestLifecycle("tasks-local-crud-route-test");

  it("POST /api/tasks creates a local task with no GitHub issue, flag-off included", async () => {
    const app = (await buildTestApp()) as TestApp;
    const projectId = await createProject(app, "/tmp/local-crud-1");

    const res = await POST(app, "/api/tasks", { projectId, title: "Write the docs" });
    expect(res.statusCode).toBe(201);
    const created = res.json();
    expect(created).toMatchObject({
      projectId,
      title: "Write the docs",
      issueNumber: null,
      htmlUrl: null,
      status: "backlog",
      boardOrder: 0,
    });
  });

  it("POST /api/tasks puts a new task at the bottom of its column (#4148)", async () => {
    const app = (await buildTestApp()) as TestApp;
    const projectId = await createProject(app, "/tmp/local-crud-order");
    const create = async (extra: object) =>
      (await POST(app, "/api/tasks", { projectId, title: "t", status: "ready", ...extra })).json();

    const top = await create({ boardOrder: 7 });
    const next = await create({});

    expect(next.boardOrder).toBe(top.boardOrder + 1);
  });

  it("POST /api/tasks 404s for an unknown project", async () => {
    const app = (await buildTestApp()) as TestApp;
    const res = await POST(app, "/api/tasks", { projectId: 999999, title: "orphan" });
    expect(res.statusCode).toBe(404);
  });

  it("POST /api/tasks 400s on an unknown status value", async () => {
    const app = (await buildTestApp()) as TestApp;
    const projectId = await createProject(app, "/tmp/local-crud-2");
    const res = await POST(app, "/api/tasks", { projectId, title: "bad status", status: "done" });
    expect(res.statusCode).toBe(400);
  });

  it("PATCH /api/tasks/:id edits title/body/boardOrder and toggles backlog<->ready", async () => {
    const app = (await buildTestApp()) as TestApp;
    const { created } = await projectWithTask(app, "/tmp/local-crud-3", "Original title");

    const patched = await PATCH(app, `/api/tasks/${created.id}`, {
      title: "New title",
      body: "spec",
      boardOrder: 3,
      status: "ready",
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({
      title: "New title",
      body: "spec",
      boardOrder: 3,
      status: "ready",
    });
  });

  it("PATCH /api/tasks/:id refuses to edit title/body of a GitHub-linked task (Hermes review, PR #471)", async () => {
    // The watcher's onConflictDoUpdate resyncs title/body/htmlUrl from
    // the issue on every poll, so an edit here would be silently
    // reverted within one poll cycle with no error if this route let it
    // through — see task-watcher.ts.
    const app = (await buildTestApp()) as TestApp;
    const projectId = await createProject(app, "/tmp/local-crud-linked-patch");
    const row = insertTask(app, {
      projectId,
      issueNumber: 55,
      title: "From the issue",
      htmlUrl: "https://x/55",
      status: "backlog",
    });

    const titleEdit = await PATCH(app, `/api/tasks/${row.id}`, { title: "Edited locally" });
    expect(titleEdit.statusCode).toBe(409);

    const bodyEdit = await PATCH(app, `/api/tasks/${row.id}`, { body: "edited body" });
    expect(bodyEdit.statusCode).toBe(409);

    // boardOrder and status remain editable regardless of the link.
    const orderEdit = await PATCH(app, `/api/tasks/${row.id}`, { boardOrder: 5, status: "ready" });
    expect(orderEdit.statusCode).toBe(200);
    expect(orderEdit.json()).toMatchObject({
      title: "From the issue",
      boardOrder: 5,
      status: "ready",
    });
  });

  it("PATCH /api/tasks/:id 404s for an unknown task", async () => {
    const app = (await buildTestApp()) as TestApp;
    const res = await PATCH(app, "/api/tasks/999999", { title: "x" });
    expect(res.statusCode).toBe(404);
  });

  it("PATCH /api/tasks/:id 400s on a status outside backlog/ready (needs 6.2's state machine)", async () => {
    const app = (await buildTestApp()) as TestApp;
    const { created } = await projectWithTask(app, "/tmp/local-crud-4", "t");

    const res = await PATCH(app, `/api/tasks/${created.id}`, { status: "reviewing" });
    expect(res.statusCode).toBe(400);
  });

  it("PATCH /api/tasks/:id 409s attempting to edit status once a task is already past backlog/ready", async () => {
    const app = (await buildTestApp()) as TestApp;
    const projectId = await createProject(app, "/tmp/local-crud-5");
    const row = insertTask(app, { projectId, title: "already running", status: "in_progress" });

    const res = await PATCH(app, `/api/tasks/${row.id}`, { status: "backlog" });
    expect(res.statusCode).toBe(409);
  });

  it("POST /api/tasks creates a task with explicit agent and reviewAgent", async () => {
    const app = (await buildTestApp()) as TestApp;
    const projectId = await createProject(app, "/tmp/local-crud-agent-1");

    const res = await POST(app, "/api/tasks", {
      projectId,
      title: "Task with agents",
      agent: "codex",
      reviewAgent: "agy",
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      projectId,
      title: "Task with agents",
      agent: "codex",
      reviewAgent: "agy",
    });
  });

  it("PATCH /api/tasks/:id updates agent and reviewAgent on backlog/ready tasks", async () => {
    const app = (await buildTestApp()) as TestApp;
    const { created } = await projectWithTask(
      app,
      "/tmp/local-crud-agent-2",
      "Task to patch agent",
    );

    const patched = await PATCH(app, `/api/tasks/${created.id}`, {
      agent: "opencode",
      reviewAgent: "none",
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({
      agent: "opencode",
      reviewAgent: "none",
    });
  });

  it("PATCH /api/tasks/:id 400s on invalid agent name", async () => {
    const app = (await buildTestApp()) as TestApp;
    const { created } = await projectWithTask(
      app,
      "/tmp/local-crud-agent-3",
      "Task to test bad agent",
    );

    const res = await PATCH(app, `/api/tasks/${created.id}`, { agent: "not-a-real-agent" });
    expect(res.statusCode).toBe(400);
  });

  it("PATCH /api/tasks/:id 409s attempting to edit agent once past backlog/ready", async () => {
    const app = (await buildTestApp()) as TestApp;
    const projectId = await createProject(app, "/tmp/local-crud-agent-4");
    const row = insertTask(app, { projectId, title: "in progress task", status: "in_progress" });

    const res = await PATCH(app, `/api/tasks/${row.id}`, { agent: "codex" });
    expect(res.statusCode).toBe(409);
  });

  it("PATCH /api/tasks/:id allows editing agent and reviewAgent on a failed task", async () => {
    const app = (await buildTestApp()) as TestApp;
    const projectId = await createProject(app, "/tmp/local-crud-agent-failed");
    const row = insertTask(app, {
      projectId,
      title: "failed task",
      status: "failed",
      agent: "claude",
    });

    const res = await PATCH(app, `/api/tasks/${row.id}`, { agent: "codex", reviewAgent: "none" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ agent: "codex", reviewAgent: "none" });
  });

  describe("hermes as a review agent (#2369)", () => {
    // Keep the teardown so withHermes leaves settings clean if a test throws
    // mid-run (setupTasksRouteTestLifecycle also resets them in beforeEach).
    async function withHermes<T>(app: TestApp, run: () => Promise<T>): Promise<T> {
      applySettingsPatch(app, {
        reviewRelay: { apiUrl: "http://hermes.test:8643", taskMasterReviewer: true },
      });
      setHermesKey(app, "test-key"); // pragma: allowlist secret
      try {
        return await run();
      } finally {
        clearHermesKey(app);
        applySettingsPatch(app, { reviewRelay: { apiUrl: "", taskMasterReviewer: false } });
      }
    }

    it("POST /api/tasks 400s on hermes while it isn't set up, and creates nothing", async () => {
      const app = (await buildTestApp()) as TestApp;
      const projectId = await createProject(app, "/tmp/local-crud-hermes-1");
      const count = () =>
        app.db.select().from(tasks).where(eq(tasks.projectId, projectId)).all().length;
      const before = count();

      const res = await POST(app, "/api/tasks", {
        projectId,
        title: "Hermes-reviewed",
        reviewAgent: "hermes",
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toContain("GitHub & reviews");
      expect(count()).toBe(before);
    });

    it("POST /api/tasks stores hermes once it is set up", async () => {
      const app = (await buildTestApp()) as TestApp;
      const projectId = await createProject(app, "/tmp/local-crud-hermes-2");

      const res = await withHermes(app, () =>
        POST(app, "/api/tasks", { projectId, title: "Hermes-reviewed", reviewAgent: "hermes" }),
      );
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ reviewAgent: "hermes" });
    });

    it("PATCH /api/tasks/:id 400s on hermes while it isn't set up, and accepts it once it is", async () => {
      const app = (await buildTestApp()) as TestApp;
      const { created } = await projectWithTask(
        app,
        "/tmp/local-crud-hermes-3",
        "Task to point at hermes",
      );

      const refused = await PATCH(app, `/api/tasks/${created.id}`, { reviewAgent: "hermes" });
      expect(refused.statusCode).toBe(400);
      expect(taskRow(app, created.id).reviewAgent).toBeNull();

      const accepted = await withHermes(app, () =>
        PATCH(app, `/api/tasks/${created.id}`, { reviewAgent: "hermes" }),
      );
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json()).toMatchObject({ reviewAgent: "hermes" });
    });

    it("PATCH /api/tasks/:id still switches a task off hermes after Hermes stopped being usable", async () => {
      const app = (await buildTestApp()) as TestApp;
      const projectId = await createProject(app, "/tmp/local-crud-hermes-4");
      const row = insertTask(app, {
        projectId,
        title: "named hermes earlier",
        reviewAgent: "hermes",
      });

      const res = await PATCH(app, `/api/tasks/${row.id}`, { reviewAgent: "agy" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ reviewAgent: "agy" });
    });

    it("POST /api/tasks/:id/claim 400s on a hermes override while it isn't set up", async () => {
      const app = (await buildTestApp()) as TestApp;
      const projectId = await createProject(app, "/tmp/local-crud-hermes-5");
      const task = insertTask(app, { projectId, title: "Claim with hermes", status: "ready" });

      const res = await POST(app, `/api/tasks/${task.id}/claim`, { reviewAgent: "hermes" });
      expect(res.statusCode).toBe(400);
      expect(taskRow(app, task.id).status).toBe("ready");
    });

    it("POST /api/tasks/:id/retry 400s on a hermes override while it isn't set up", async () => {
      const app = (await buildTestApp()) as TestApp;
      const projectId = await createProject(app, "/tmp/local-crud-hermes-6");
      const task = insertTask(app, { projectId, title: "Retry with hermes", status: "failed" });

      const res = await POST(app, `/api/tasks/${task.id}/retry`, { reviewAgent: "hermes" });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toContain("GitHub & reviews");
    });

    it("still rejects a review agent that is neither a known CLI, hermes, nor none", async () => {
      const app = (await buildTestApp()) as TestApp;
      const projectId = await createProject(app, "/tmp/local-crud-hermes-7");

      for (const reviewAgent of ["not-a-real-agent", "Hermes"]) {
        const res = await POST(app, "/api/tasks", {
          projectId,
          title: "Bad reviewer",
          reviewAgent,
        });
        expect(res.statusCode).toBe(400);
      }
    });
  });

  it("POST /api/tasks/:id/claim applies agent override from request body", async () => {
    const app = (await buildTestApp()) as TestApp;
    const cwd = createGitRepo();
    const projectId = await createProject(app, cwd);
    const task = insertTask(app, { projectId, title: "Claim with override", status: "ready" });

    const res = await POST(app, `/api/tasks/${task.id}/claim`, {
      agent: "codex",
      reviewAgent: "none",
    });
    expect(res.statusCode).toBe(202);

    // agentCommand is stamped when the worker starts.
    await vi.waitFor(async () => {
      const started = await GET(app, `/api/tasks/${task.id}`);
      expect(started.json().sessionId).not.toBeNull();
    });

    const check = await GET(app, `/api/tasks/${task.id}`);
    expect(check.json()).toMatchObject({
      agent: "codex",
      reviewAgent: "none",
      agentCommand: "codex",
    });
  });

  it("DELETE /api/tasks/:id removes a local task", async () => {
    const app = (await buildTestApp()) as TestApp;
    const { created } = await projectWithTask(app, "/tmp/local-crud-6", "to delete");

    const res = await DELETE(app, `/api/tasks/${created.id}`);
    expect(res.statusCode).toBe(204);

    const listed = await GET(app, "/api/tasks");
    expect((listed.json() as { id: number }[]).some((t) => t.id === created.id)).toBe(false);
  });

  it("DELETE /api/tasks/:id refuses a GitHub-linked task", async () => {
    const app = (await buildTestApp()) as TestApp;
    const projectId = await createProject(app, "/tmp/local-crud-7");
    const row = insertTask(app, {
      projectId,
      issueNumber: 99,
      title: "linked",
      htmlUrl: "https://x/99",
      status: "backlog",
    });

    const res = await DELETE(app, `/api/tasks/${row.id}`);
    expect(res.statusCode).toBe(409);
  });

  it("DELETE /api/tasks/:id refuses a task past backlog/ready", async () => {
    const app = (await buildTestApp()) as TestApp;
    const projectId = await createProject(app, "/tmp/local-crud-8");
    const row = insertTask(app, { projectId, title: "running local", status: "in_progress" });
    // Waiting to continue earlier work: its branch is kept the same way.
    const retry = insertTask(app, { projectId, title: "retry", resumeQueued: true });

    for (const { id } of [row, retry]) {
      expect((await DELETE(app, `/api/tasks/${id}`)).statusCode).toBe(409);
    }
  });

  // #729 — a GitHub-linked task auto-failed by a lost tracking label
  // (syncUnlabeledIssueToLocal) previously had no way out: not local
  // (issueNumber !== null) and past backlog/ready (failed), so it hit
  // both refusals above forever. These cases match isIssueStillTrackable's
  // own contract (task-github-sync.test.ts) at the route layer — confirmed
  // closed or unlabeled deletes a never-claimed (`branchName === null`)
  // task; still tracked, or unconfirmable, refuses — plus the separate
  // `branchName !== null` guard for a task that WAS claimed and has a
  // real branch Retry can resume, regardless of what its issue is doing.
});
