import { describe, it, expect, vi } from "vitest";
import os from "node:os";
import { eq } from "drizzle-orm";
import {
  mockNodePtyFactory,
  mockChildProcessFactory,
  mockTaskPromoteFactory,
  setupTasksRouteTestLifecycle,
  createTaskProject,
  insertTaskRow,
} from "../helpers/tasks-routes-harness.js";
import { tasks, sessions, projects } from "../../src/db/schema.js";
import { MAX_WORKER_NUDGES } from "../../src/services/task-nudge.js";
import { GET } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("node-pty", () => mockNodePtyFactory());
vi.mock("node:child_process", (io) => mockChildProcessFactory(io));
vi.mock("../../src/services/task-promote.js", () => mockTaskPromoteFactory());

// Inserts a task with `values` into a fresh project and asserts both GET paths
// carry `expected` — through the GET paths, not a `.returning()`, which
// bypasses TASK_ROW_COLUMNS entirely.
async function expectOnBothGets(
  name: string,
  values: Omit<typeof tasks.$inferInsert, "projectId">,
  expected: Record<string, unknown>,
) {
  const app = await buildTestApp();
  const projectId = await createTaskProject(app, `/tmp/${name}`, name);
  const [row] = app.db
    .insert(tasks)
    .values({ projectId, ...values })
    .returning({ id: tasks.id })
    .all();

  const listRes = await GET(app, "/api/tasks");
  const listed = (listRes.json() as { id: number }[]).find((t) => t.id === row.id);
  expect(listed).toMatchObject(expected);

  const singleRes = await GET(app, `/api/tasks/${row.id}`);
  expect(singleRes.json()).toMatchObject(expected);
}

// The four describes below were folded in from their own files
// (tasks-park/-nudge/-review-post-pending/-retry-host-id.test.ts, #3734).
// They sit before "tasks route" because that block's lifecycle swaps the
// database out in its own beforeAll/afterAll; these use test/setup.ts's.

// #2940 — a rate-limit park clears `sessionId`, so the board needs the reset
// time and the task timeline needs the old worker sessions (not the review).
describe("tasks route: rate-limit park fields", () => {
  it("exposes rateLimitUntil and workerSessionIds on both GETs", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp/demo-park", "demo-park");
    const reset = new Date(Date.now() + 60 * 60 * 1000);
    reset.setMilliseconds(0);

    const row = await insertTaskRow(app, {
      projectId,
      issueNumber: 46,
      title: "A parked task",
      status: "ready",
      rateLimitUntil: reset,
      failureReason: "rate limited; held until the provider reset",
    });
    const mk = (name: string) =>
      app.db
        .insert(sessions)
        .values({ projectId, command: "codex", status: "killed", taskId: row.id, name })
        .returning({ id: sessions.id })
        .get().id;
    mk(`Task #${row.id} · worker`);
    mk(`Task #${row.id} · review`);
    const second = mk(`Task #${row.id} · worker`);

    const expected = { rateLimitUntil: reset.toISOString(), workerSessionIds: [second] };
    const list = (await GET(app, "/api/tasks")).json() as { id: number }[];
    expect(list.find((t) => t.id === row.id)).toMatchObject(expected);
    expect((await GET(app, `/api/tasks/${row.id}`)).json()).toMatchObject(expected);
  });
});

// The task API payload's worker-nudge fields (#3179): this spell's count, the
// cap and the last nudge time, applied by the serializer so the card never
// re-derives the spell rule.
describe("GET /api/tasks nudge fields (#3179)", () => {
  const CLAIMED = new Date("2026-11-16T11:00:00Z");
  const NUDGED = new Date("2026-11-16T11:30:00Z");

  it("carries this spell's count, the cap and the last nudge time; a stale spell reads 0", async () => {
    const app = await buildTestApp();
    // Booted before seeding: startup re-queues a sessionless in_progress row (#4408).
    await app.ready();
    const [project] = app.db
      .insert(projects)
      .values({ name: "nudge-route", cwd: os.tmpdir() })
      .returning()
      .all();
    const add = (issueNumber: number, lastNudgedAt: Date) =>
      insertTaskRow(app, {
        projectId: project.id,
        issueNumber,
        title: `t${issueNumber}`,
        status: "in_progress",
        claimedAt: CLAIMED,
        nudgeCount: 2,
        lastNudgedAt,
      });
    const fresh = await add(1, NUDGED);
    const stale = await add(2, new Date(CLAIMED.getTime() - 60_000));

    const list = (await GET(app, "/api/tasks")).json() as {
      id: number;
      nudgeCount: number;
      nudgeLimit: number;
      lastNudgedAt: string | null;
    }[];
    expect(list.find((t) => t.id === fresh.id)).toMatchObject({
      nudgeCount: 2,
      nudgeLimit: MAX_WORKER_NUDGES,
      lastNudgedAt: NUDGED.toISOString(),
    });
    expect(list.find((t) => t.id === stale.id)!.nudgeCount).toBe(0);

    const one = (await GET(app, `/api/tasks/${fresh.id}`)).json();
    expect(one).toMatchObject({ nudgeCount: 2, nudgeLimit: MAX_WORKER_NUDGES });
  });
});

// The `reviewPostPending` boolean that withAutoReturnCapped derives from the
// raw retry marker (#2749).
describe("task responses carry reviewPostPending (#2749)", () => {
  it("is true on the list and detail while a marker is set, false once it clears, and never leaks the raw payload", async () => {
    const app = await buildTestApp();
    const projectId = await createTaskProject(app, "/tmp", "post-pending");
    const marker = JSON.stringify({
      key: "1-1",
      body: "<!-- mullion-review-post:1-1 -->\nsecret body",
      verdict: "approved",
      posted: false,
      createdAt: Date.now(),
    });
    const task = await insertTaskRow(app, {
      projectId,
      title: "pending post",
      status: "reviewing",
      reviewPostPending: marker,
    });

    const read = async () => {
      const list = await GET(app, "/api/tasks");
      const detail = await GET(app, `/api/tasks/${task.id}`);
      expect(detail.statusCode).toBe(200);
      return {
        list: (list.json() as Array<{ id: number }>).find((t) => t.id === task.id) as Record<
          string,
          unknown
        >,
        detail: detail.json() as Record<string, unknown>,
      };
    };

    let { list, detail } = await read();
    expect(list.reviewPostPending).toBe(true);
    expect(detail.reviewPostPending).toBe(true);
    expect(JSON.stringify(detail)).not.toContain("secret body");

    app.db.update(tasks).set({ reviewPostPending: null }).where(eq(tasks.id, task.id)).run();
    ({ list, detail } = await read());
    expect(list.reviewPostPending).toBe(false);
    expect(detail.reviewPostPending).toBe(false);
  });
});

// Issue #3194 — `tasks.retryHostId` reaches the API. The column names the
// host a QUEUED RETRY waits for (its original worker's host, whose preserved
// branch the retry resumes); the frontend's "Start fresh" action keys off
// exactly this field, on both the board card and the task sidebar.
// TASK_ROW_COLUMNS (src/services/task-store.ts) has silently dropped a new
// column four times already, so this is asserted through the GET paths.
describe("tasks.retryHostId on the GET paths (#3194)", () => {
  it("exposes retryHostId on GET /api/tasks and GET /api/tasks/:id", async () => {
    await expectOnBothGets(
      "demo-retry-host",
      {
        title: "waits for its host",
        status: "claimed",
        resumeQueued: true,
        retryHostId: "macbook-host-id",
      },
      { retryHostId: "macbook-host-id" },
    );
  });
});

describe("tasks route", () => {
  setupTasksRouteTestLifecycle("tasks-route-test");

  it("returns [] when no tasks exist", async () => {
    const app = await buildTestApp();
    const res = await GET(app, "/api/tasks");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
  });

  it("lists tasks joined with their project name", async () => {
    const app = await buildTestApp();

    const projectId = await createTaskProject(app, "/tmp/demo", "demo");

    app.db
      .insert(tasks)
      .values({
        projectId,
        issueNumber: 7,
        title: "Add feature",
        body: "some body",
        htmlUrl: "https://github.com/o/r/issues/7",
        // Phase 6 (6.9/#233) changed the column default to "backlog" —
        // pinned explicitly here since this test is asserting the row's
        // status verbatim, not exercising the claim route (which gates on
        // "ready", not "pending" — see routes/tasks.ts).
        status: "pending",
      })
      .run();

    const res = await GET(app, "/api/tasks");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({
      projectId,
      projectName: "demo",
      issueNumber: 7,
      title: "Add feature",
      body: "some body",
      htmlUrl: "https://github.com/o/r/issues/7",
      status: "pending",
      sessionId: null,
    });
  });

  // #701 — sub-issue hierarchy columns, on both GET /api/tasks and
  // GET /api/tasks/:id (TASK_ROW_COLUMNS is shared between the two, but
  // this pins both endpoints so a future column added to only one of them
  // is caught here rather than at the frontend).
  it("exposes the sub-issue hierarchy columns on GET /api/tasks and GET /api/tasks/:id", async () => {
    const hierarchy = {
      parentIssueNumber: 30,
      parentIssueRepo: "s3ntin3l8/branchdam",
      parentIssueTitle: "Phase 5 — Tier-1 project introspection",
      subIssueTotal: 4,
      subIssueCompleted: 1,
    };
    await expectOnBothGets(
      "demo-hierarchy",
      { issueNumber: 44, title: "A child issue", status: "backlog", ...hierarchy },
      hierarchy,
    );
  });

  // Issue #957/#958 — model/smallModel columns were added to the tasks table
  // (drizzle 0056) but omitted from TASK_ROW_COLUMNS, the exact silent-drop
  // that previously bit #816/#818 (see this suite's own comment above).
  // Pins both endpoints, same posture as the sub-issue hierarchy test above —
  // deliberately reading the GET path, not a POST's `.returning()`, since a
  // `.returning()` bypasses TASK_ROW_COLUMNS entirely and would pass either way.
  it("exposes the model and smallModel columns on GET /api/tasks and GET /api/tasks/:id", async () => {
    const models = { model: "anthropic/claude-sonnet-4-5", smallModel: "openrouter/minimax-m3" };
    await expectOnBothGets(
      "demo-model",
      { issueNumber: 45, title: "An opencode-backed task", status: "backlog", ...models },
      models,
    );
  });

  // Issue #1954 — `placementRequirement` is written at dispatch; without an
  // entry in TASK_ROW_COLUMNS it would never reach either GET (the silent drop
  // the test below records). Asserted through the GET paths, not a POST's
  // `.returning()`, which bypasses TASK_ROW_COLUMNS entirely.
  it("exposes placementRequirement on GET /api/tasks and GET /api/tasks/:id", async () => {
    const requirement = JSON.stringify({ platform: "darwin" });
    await expectOnBothGets(
      "demo-placement-req",
      { title: "needs a Mac", status: "failed", placementRequirement: requirement },
      { placementRequirement: requirement },
    );
  });

  // Issue #1038 — the first route-level test for autoReturnCapAnnouncedAt.
  // TASK_ROW_COLUMNS has silently dropped a new column four times already
  // (#816, #818, #957, lastReviewVerdict — see this file's own doc comment
  // on that list) — every prior case typechecked clean while every GET
  // response returned `undefined` at runtime. Asserted through the actual
  // GET path, not a POST's `.returning()`, which bypasses TASK_ROW_COLUMNS
  // entirely and would pass even if this column were missing from it.
  it("exposes autoReturnCapAnnouncedAt on GET /api/tasks and GET /api/tasks/:id", async () => {
    const announcedAt = new Date("2026-09-04T09:34:44.000Z");
    await expectOnBothGets(
      "demo-cap-announced",
      {
        title: "capped and announced",
        status: "reviewing",
        autoReturnRounds: 2,
        autoReturnCapAnnouncedAt: announcedAt,
      },
      { autoReturnCapAnnouncedAt: announcedAt.toISOString() },
    );
  });

  it("lists a locally-created task with a null issue link", async () => {
    const app = await buildTestApp();

    const projectId = await createTaskProject(app, "/tmp/demo-local", "demo-local");

    app.db.insert(tasks).values({ projectId, title: "Local-only task", status: "backlog" }).run();

    const res = await GET(app, `/api/tasks?projectId=${projectId}`);
    expect(res.statusCode).toBe(200);
    const own = res.json() as { projectId: number }[];
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({
      projectId,
      title: "Local-only task",
      issueNumber: null,
      htmlUrl: null,
      status: "backlog",
    });
  });

  it("allows multiple locally-created tasks (null issueNumber) in the same project", async () => {
    const app = await buildTestApp();

    const projectId = await createTaskProject(app, "/tmp/demo-multi-local", "demo-multi-local");

    // Verifies the unique index on (projectId, issueNumber) treats NULLs as
    // distinct (6.9) — this would throw a constraint violation if it didn't.
    app.db.insert(tasks).values({ projectId, title: "Local task one" }).run();
    app.db.insert(tasks).values({ projectId, title: "Local task two" }).run();

    const res = await GET(app, "/api/tasks");
    expect(res.statusCode).toBe(200);
    const own = (res.json() as { projectId: number }[]).filter((t) => t.projectId === projectId);
    expect(own).toHaveLength(2);
  });
});
