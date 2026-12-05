import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { buildTestApp } from "../helpers/app.js";
import { projects, tasks } from "../../src/db/schema.js";
import { createMatchingGitRepo, deliver, useWebhooksDb } from "../helpers/webhooks-routes.js";

describe("webhook routes", () => {
  useWebhooksDb();

  describe("pull_request merge signal (#1015)", () => {
    it("sets mergedAt and archivedAt on a done task when its PR merges", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-merge-signal");
      const app = await buildTestApp();
      const [project] = app.db
        .insert(projects)
        .values({ name: "webhook-merge-signal-p1", cwd })
        .returning()
        .all();
      const [task] = app.db
        .insert(tasks)
        .values({ projectId: project.id, title: "shipped", status: "done", prNumber: 77 })
        .returning()
        .all();
      const res = await deliver(app, "pull_request", {
        action: "closed",
        pull_request: { number: 77, merged: true },
        repository: { full_name: "acme/widgets-merge-signal" },
      });
      expect(res.statusCode).toBe(200);

      const [updated] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(updated.mergedAt).not.toBeNull();
      expect(updated.archivedAt).not.toBeNull();
    });

    it("ends a REVIEWING task as done and archived when its PR merges (#2103)", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-merge-signal-early");
      const app = await buildTestApp();
      const [project] = app.db
        .insert(projects)
        .values({ name: "webhook-merge-signal-p2", cwd })
        .returning()
        .all();
      const [task] = app.db
        .insert(tasks)
        .values({ projectId: project.id, title: "merged early", status: "reviewing", prNumber: 78 })
        .returning()
        .all();
      await deliver(app, "pull_request", {
        action: "closed",
        pull_request: { number: 78, merged: true },
        repository: { full_name: "acme/widgets-merge-signal-early" },
      });

      const [updated] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(updated.status).toBe("done");
      expect(updated.mergedAt).not.toBeNull();
      expect(updated.archivedAt).not.toBeNull();
    });

    it("a closed-without-merge webhook only starts a REVIEWING task's grace window (#2103, #2140)", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-closed-reviewing");
      const app = await buildTestApp();
      const [project] = app.db
        .insert(projects)
        .values({ name: "webhook-closed-reviewing-p", cwd })
        .returning()
        .all();
      const [task] = app.db
        .insert(tasks)
        .values({
          projectId: project.id,
          title: "abandoned",
          status: "reviewing",
          prNumber: 81,
          rebaseStartedAt: new Date(),
          mergeError: "Conflicts with main — an auto-rebase attempt is in progress",
        })
        .returning()
        .all();
      const res = await deliver(app, "pull_request", {
        action: "closed",
        pull_request: { number: 81, merged: false },
        repository: { full_name: "acme/widgets-closed-reviewing" },
      });
      expect(res.statusCode).toBe(200);

      // It only starts the grace window (#2140): the reconciler's later
      // observation ends the task (see task-review-end.test.ts).
      const { closedPrFirstSeenAtForTests } = await import("../../src/services/task-review-end.js");
      await vi.waitFor(() => expect(closedPrFirstSeenAtForTests(task.id)).toBeTypeOf("number"));
      const [row] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(row.status).toBe("reviewing");
      expect(row.mergedAt).toBeNull();
    });

    it("does not set mergedAt when a PR is closed WITHOUT merging", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-merge-signal-unmerged");
      const app = await buildTestApp();
      const [project] = app.db
        .insert(projects)
        .values({ name: "webhook-merge-signal-p3", cwd })
        .returning()
        .all();
      const [task] = app.db
        .insert(tasks)
        .values({ projectId: project.id, title: "closed unmerged", status: "done", prNumber: 79 })
        .returning()
        .all();
      await deliver(app, "pull_request", {
        action: "closed",
        pull_request: { number: 79, merged: false },
        repository: { full_name: "acme/widgets-merge-signal-unmerged" },
      });

      const [updated] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(updated.mergedAt).toBeNull();
      expect(updated.archivedAt).toBeNull();
    });
  });
});

describe("webhook merge of a held task", () => {
  useWebhooksDb();

  it("clears a review-post-failed hold when the task's PR merges externally", async () => {
    const cwd = createMatchingGitRepo("acme", "widgets-merge-held");
    const app = await buildTestApp();
    const [project] = app.db
      .insert(projects)
      .values({ name: "webhook-merge-held-p1", cwd })
      .returning()
      .all();
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId: project.id,
        title: "held",
        status: "done",
        prNumber: 91,
        needsHumanReason: "review-post-failed",
        reviewPostPending: "review-post-failed",
      })
      .returning()
      .all();
    const res = await deliver(app, "pull_request", {
      action: "closed",
      pull_request: { number: 91, merged: true },
      repository: { full_name: "acme/widgets-merge-held" },
    });
    expect(res.statusCode).toBe(200);

    const [updated] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
    expect(updated.mergedAt).not.toBeNull();
    expect(updated.needsHumanReason).toBeNull();
    expect(updated.reviewPostPending).toBeNull();
  });
});
