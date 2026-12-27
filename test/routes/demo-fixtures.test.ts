import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { eq } from "drizzle-orm";
import { sessions, tasks } from "../../src/db/schema.js";

// MULLION_DEMO registers the demo-only fixture routes; without it they must
// not exist at all (src/routes/demo-fixtures.ts).

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(path.join(os.tmpdir(), "demo-fixtures-"));
});
afterEach(() => {
  delete process.env.MULLION_DEMO;
  rmSync(cwd, { recursive: true, force: true });
});

async function project(app: Awaited<ReturnType<typeof buildApp>>): Promise<number> {
  const res = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { name: "demo-fixture-project", cwd },
  });
  return res.json().id;
}

describe("demo fixture routes", () => {
  it("do not exist without MULLION_DEMO", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/demo/fixtures/tasks",
      payload: { projectId: 1, tasks: [{ title: "x", status: "failed" }] },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("store mergeWaiting as the boolean the fixture asked for", async () => {
    process.env.MULLION_DEMO = "true";
    const app = await buildApp();
    const projectId = await project(app);

    const res = await app.inject({
      method: "POST",
      url: "/api/demo/fixtures/tasks",
      payload: {
        projectId,
        tasks: [
          { title: "Failed merge", status: "done", mergeWaiting: false },
          { title: "Waiting merge", status: "done", mergeWaiting: true },
        ],
      },
    });
    expect(res.statusCode).toBe(201);

    const rows = app.db.select().from(tasks).where(eq(tasks.projectId, projectId)).all();
    expect(Object.fromEntries(rows.map((r) => [r.title, r.mergeWaiting]))).toEqual({
      "Failed merge": false,
      "Waiting merge": true,
    });
    await app.close();
  });

  it("store what blocks a task's PR, for the tasks-pr-blocked scene", async () => {
    process.env.MULLION_DEMO = "true";
    const app = await buildApp();
    const projectId = await project(app);
    const blocked = { prBlockedNote: "CodeQL: 1 new alert", prBlockedKind: "code-scanning" };

    const res = await app.inject({
      method: "POST",
      url: "/api/demo/fixtures/tasks",
      payload: { projectId, tasks: [{ title: "Blocked PR", status: "done", ...blocked }] },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().tasks[0]).toMatchObject(blocked);
    await app.close();
  });

  it("insert tasks in states the REST API refuses, with timestamps as dates", async () => {
    process.env.MULLION_DEMO = "true";
    const app = await buildApp();
    const projectId = await project(app);
    const startedAt = "2026-01-02T03:04:05.000Z";

    const res = await app.inject({
      method: "POST",
      url: "/api/demo/fixtures/tasks",
      payload: {
        projectId,
        tasks: [
          { title: "Running", status: "in_progress", issueNumber: 10, prNumber: 12, startedAt },
          {
            title: "Awaiting approval",
            status: "reviewing",
            prNumber: 14,
            lastReviewVerdict: "approved",
            reviewRunId: "r1",
            reviewRunIngestedId: "r1",
          },
          { title: "Failed", status: "failed", failureReason: "out of budget" },
          { title: "Merge pending", status: "done", prNumber: 16, mergeRequestedAt: startedAt },
          {
            title: "Held",
            status: "in_progress",
            workflowChange: '{"sha":"abc","files":[".github/workflows/ci.yml"]}',
          },
          {
            title: "CI timeout",
            status: "reviewing",
            prNumber: 17,
            autoReturnCapAnnouncedAt: startedAt,
            needsHumanReason: "ci-still-red",
            ciHoldNote: "test-backend",
            ciFailureKind: "timeout",
            ciFailureCause: "CI timed out in test-backend, likely a flake",
            lastReviewedHeadSha: "sha-1",
          },
          {
            title: "CI timeout rerun requested",
            status: "reviewing",
            prNumber: 18,
            autoReturnCapAnnouncedAt: startedAt,
            needsHumanReason: "ci-still-red",
            ciFailureKind: "timeout",
            ciFailureCause: "CI timed out in test-backend, likely a flake",
            lastReviewedHeadSha: "sha-1",
            ciManualRerunHeadSha: "sha-1",
          },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().tasks).toHaveLength(7);

    // Through the real board route, so derived fields come out too.
    const board = (await app.inject({ method: "GET", url: "/api/tasks" })).json();
    const byTitle = Object.fromEntries(board.map((t: { title: string }) => [t.title, t]));
    expect(byTitle["Running"]).toMatchObject({ status: "in_progress", prNumber: 12 });
    expect(new Date(byTitle["Running"].startedAt).toISOString()).toBe(startedAt);
    expect(new Date(byTitle["Merge pending"].mergeRequestedAt).toISOString()).toBe(startedAt);
    expect(byTitle["Failed"]).toMatchObject({ status: "failed", failureReason: "out of budget" });
    expect(byTitle["Awaiting approval"].approvalState).toBe("awaiting-human");
    expect(byTitle["Held"].workflowChange).toBe(
      '{"sha":"abc","files":[".github/workflows/ci.yml"]}',
    );
    expect(byTitle["CI timeout"]).toMatchObject({
      needsHumanReason: "ci-still-red",
      ciFailureKind: "timeout",
      ciFailureCause: "CI timed out in test-backend, likely a flake",
      ciRerun: "offered",
    });
    expect(new Date(byTitle["CI timeout"].autoReturnCapAnnouncedAt).toISOString()).toBe(startedAt);
    expect(byTitle["CI timeout rerun requested"].ciRerun).toBe("requested");
    await app.close();
  });

  it("stores a boolean column and the auto-approve hold reason", async () => {
    process.env.MULLION_DEMO = "true";
    const app = await buildApp();
    const projectId = await project(app);
    const res = await app.inject({
      method: "POST",
      url: "/api/demo/fixtures/tasks",
      payload: {
        projectId,
        tasks: [
          {
            title: "Unfinished review",
            status: "reviewing",
            lastReviewUnfinished: true,
            autoApproveHold: "ci-missing",
          },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    const id = res.json().tasks[0].id;
    const row = app.db
      .select()
      .from(tasks)
      .all()
      .find((t) => t.id === id);
    expect(row).toMatchObject({ lastReviewUnfinished: true, autoApproveHold: "ci-missing" });
    await app.close();
  });

  it("rejects a malformed timestamp and a bad needsHumanReason", async () => {
    process.env.MULLION_DEMO = "true";
    const app = await buildApp();
    const projectId = await project(app);
    const post = (task: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: "/api/demo/fixtures/tasks",
        payload: { projectId, tasks: [{ title: "x", status: "ready", ...task }] },
      });
    expect((await post({ startedAt: "not-a-date" })).statusCode).toBe(400);
    expect((await post({ needsHumanReason: "typo" })).statusCode).toBe(400);
    expect((await post({ mergeRequestedAt: "not-a-date" })).statusCode).toBe(400);
    expect((await post({ startedAt: "2026-01-02T03:04:05Z" })).statusCode).toBe(201);
    await app.close();
  });

  it("hold a task's review at the reviewer's usage limit", async () => {
    process.env.MULLION_DEMO = "true";
    const app = await buildApp();
    const projectId = await project(app);
    const created = await app.inject({
      method: "POST",
      url: "/api/demo/fixtures/tasks",
      payload: { projectId, tasks: [{ title: "Held", status: "reviewing" }] },
    });
    const taskId = created.json().tasks[0].id as number;
    const hold = (id: number) =>
      app.inject({
        method: "POST",
        url: "/api/demo/fixtures/reviewer-limited",
        payload: { taskId: id, resetAt: "2026-10-01T14:42:00.000Z" },
      });

    expect((await hold(999_999)).statusCode).toBe(404);
    expect((await hold(taskId)).statusCode).toBe(204);
    const listed = (await app.inject({ method: "GET", url: "/api/tasks" }))
      .json()
      .find((t: { id: number }) => t.id === taskId);
    expect(listed.reviewProviderLimit).toEqual({
      resetAt: "2026-10-01T14:42:00.000Z",
      reviewer: "Codex",
    });
    await app.close();
  });

  it("insert an open blocker, so a demo card can show what it unblocks", async () => {
    process.env.MULLION_DEMO = "true";
    const app = await buildApp();
    const projectId = await project(app);
    const blocker = { owner: "acme", repo: "orbit-api", number: 3, title: "x", htmlUrl: null };
    const res = await app.inject({
      method: "POST",
      url: "/api/demo/fixtures/tasks",
      payload: {
        projectId,
        tasks: [
          {
            title: "Blocked",
            status: "ready",
            issueNumber: 8,
            dependencyCount: 1,
            blockedBy: JSON.stringify([blocker]),
            blockedByCheckedAt: "2026-01-02T03:04:05.000Z",
          },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    const list = await app.inject({ method: "GET", url: "/api/tasks" });
    const row = (list.json() as Array<{ title: string }>).find((t) => t.title === "Blocked");
    expect(row).toMatchObject({ blockedState: "blocked", blockers: [blocker] });
    await app.close();
  });

  it("is all or nothing: a duplicate issue number rolls the whole batch back", async () => {
    process.env.MULLION_DEMO = "true";
    const app = await buildApp();
    const projectId = await project(app);
    const res = await app.inject({
      method: "POST",
      url: "/api/demo/fixtures/tasks",
      payload: {
        projectId,
        tasks: [
          { title: "first", status: "ready", issueNumber: 5 },
          { title: "dup", status: "ready", issueNumber: 5 },
        ],
      },
    });
    expect(res.statusCode).toBe(500);
    const after = (await app.inject({ method: "GET", url: "/api/tasks" })).json();
    expect(after.map((t: { title: string }) => t.title)).not.toContain("first");
    await app.close();
  });

  it("rejects an unknown project and status, and drops a column outside the allow-list", async () => {
    process.env.MULLION_DEMO = "true";
    const app = await buildApp();
    const projectId = await project(app);
    const post = (payload: Record<string, unknown>) =>
      app.inject({ method: "POST", url: "/api/demo/fixtures/tasks", payload });

    expect(
      (await post({ projectId: 9999, tasks: [{ title: "x", status: "ready" }] })).statusCode,
    ).toBe(404);
    expect((await post({ projectId, tasks: [{ title: "x", status: "bogus" }] })).statusCode).toBe(
      400,
    );
    // Fastify's ajv strips unknown properties rather than failing, so a column
    // outside the allow-list is dropped, never written.
    const dropped = await post({
      projectId,
      tasks: [{ title: "x", status: "ready", sessionId: 1 }],
    });
    expect(dropped.statusCode).toBe(201);
    expect(dropped.json().tasks[0].sessionId).toBeNull();
    await app.close();
  });

  it("seed devices and report both platforms and the simulators without a toolchain", async () => {
    process.env.MULLION_DEMO = "true";
    const app = await buildApp();
    const seeded = await app.inject({ method: "POST", url: "/api/demo/fixtures/devices" });
    expect(seeded.statusCode).toBe(201);

    const list = (await app.inject({ method: "GET", url: "/api/devices" })).json();
    expect(
      list.map((d: { platform: string; kind: string }) => `${d.platform}/${d.kind}`).sort(),
    ).toEqual(["android/emulator", "android/physical", "ios/emulator"]);

    const [local] = (await app.inject({ method: "GET", url: "/api/devices/hosts" })).json();
    expect(local.platforms).toEqual(["android", "ios"]);
    expect(local.deviceKinds).toEqual(["physical", "emulator"]);

    const sims = (await app.inject({ method: "GET", url: "/api/simulators" })).json();
    const iosUdids = list
      .filter((d: { platform: string }) => d.platform === "ios")
      .map((d: { udid: string }) => d.udid);
    expect(iosUdids).toHaveLength(1);
    expect(sims.map((x: { udid: string }) => x.udid)).toContain(iosUdids[0]);
    const catalog = (await app.inject({ method: "GET", url: "/api/simulators/catalog" })).json();
    expect(catalog.runtimes.length).toBeGreaterThan(0);
    const created = await app.inject({
      method: "POST",
      url: "/api/simulators",
      payload: {
        name: "x",
        deviceTypeId: catalog.deviceTypes[0].id,
        runtimeId: catalog.runtimes[0].id,
      },
    });
    expect(created.statusCode).toBe(400);
    await app.close();
  });

  it("seed a paired remote host that stays pending, while a pinned task still places here", async () => {
    process.env.MULLION_DEMO = "true";
    const app = await buildApp();
    const seeded = await app.inject({ method: "POST", url: "/api/demo/fixtures/hosts" });
    expect(seeded.statusCode).toBe(201);
    expect(seeded.json().host.name).toBe("mac-mini");

    const hosts = (await app.inject({ method: "GET", url: "/api/hosts" })).json();
    const remote = hosts.find((h: { name: string }) => h.name === "mac-mini");
    expect(remote).toMatchObject({
      id: seeded.json().host.id,
      platform: "darwin",
      hasMachineIdentity: true,
      approvalPending: false,
      health: "pending",
    });

    // The tasks-host-choice scene's preview: the project is pinned to this
    // machine, so the remote host's (missing) load never moves the answer.
    const projectId = await project(app);
    const task = await app.inject({
      method: "POST",
      url: "/api/tasks",
      payload: { projectId, title: "Ready", status: "ready" },
    });
    const preview = await app.inject({
      method: "GET",
      url: `/api/tasks/${task.json().id}/placement-preview`,
    });
    expect(preview.json()).toMatchObject({ hostId: "local", source: "project" });
    await app.close();
  });

  it("host fixtures do not exist without MULLION_DEMO", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/api/demo/fixtures/hosts" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("device fixtures do not exist without MULLION_DEMO", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/api/demo/fixtures/devices" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("seed one show_html item for a session", async () => {
    process.env.MULLION_DEMO = "true";
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/demo/fixtures/html-item",
      payload: { sessionId: 4242 },
    });
    expect(res.statusCode).toBe(201);
    const list = await app.inject("/api/sessions/4242/html-items");
    expect(list.json()).toMatchObject([{ id: 1, title: "Login attempts per minute" }]);
    await app.close();
  });

  it("links a task to a session and marks that session's setup failed", async () => {
    process.env.MULLION_DEMO = "true";
    const app = await buildApp();
    const projectId = await project(app);
    const sessionId = Number(
      app.db.insert(sessions).values({ projectId, command: "claude" }).run().lastInsertRowid,
    );
    const taskId = Number(
      app.db.insert(tasks).values({ projectId, title: "t", status: "in_progress" }).run()
        .lastInsertRowid,
    );
    const post = (payload: object) =>
      app.inject({ method: "POST", url: "/api/demo/fixtures/setup-failed", payload });
    expect((await post({ taskId: 999999, sessionId })).statusCode).toBe(404);
    expect((await post({ taskId, sessionId })).statusCode).toBe(204);
    expect(app.db.select().from(sessions).where(eq(sessions.id, sessionId)).get()).toMatchObject({
      setupStatus: "failed",
    });
    expect(app.db.select().from(tasks).where(eq(tasks.id, taskId)).get()).toMatchObject({
      sessionId,
    });
    await app.close();
  });
});
