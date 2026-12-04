import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { projects, tasks } from "../../src/db/schema.js";
import {
  TEST_SECRET,
  createMatchingGitRepo,
  signPayload,
  useWebhooksDb,
} from "../helpers/webhooks-routes.js";

describe("webhook routes", () => {
  useWebhooksDb("merge-signal");

  describe("pull_request merge signal (#1015)", () => {
    it("sets mergedAt and archivedAt on a done task when its PR merges", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-merge-signal");
      const app = await buildApp();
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

      const payload = JSON.stringify({
        action: "closed",
        pull_request: { number: 77, merged: true },
        repository: { full_name: "acme/widgets-merge-signal" },
      });
      const sig = signPayload(payload, TEST_SECRET);
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": sig,
          "x-github-event": "pull_request",
        },
        payload,
      });
      expect(res.statusCode).toBe(200);

      const [updated] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(updated.mergedAt).not.toBeNull();
      expect(updated.archivedAt).not.toBeNull();

      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("ends a REVIEWING task as done and archived when its PR merges (#2103)", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-merge-signal-early");
      const app = await buildApp();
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

      const payload = JSON.stringify({
        action: "closed",
        pull_request: { number: 78, merged: true },
        repository: { full_name: "acme/widgets-merge-signal-early" },
      });
      const sig = signPayload(payload, TEST_SECRET);
      await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": sig,
          "x-github-event": "pull_request",
        },
        payload,
      });

      const [updated] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(updated.status).toBe("done");
      expect(updated.mergedAt).not.toBeNull();
      expect(updated.archivedAt).not.toBeNull();

      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("a closed-without-merge webhook only starts a REVIEWING task's grace window (#2103, #2140)", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-closed-reviewing");
      const app = await buildApp();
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

      const payload = JSON.stringify({
        action: "closed",
        pull_request: { number: 81, merged: false },
        repository: { full_name: "acme/widgets-closed-reviewing" },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signPayload(payload, TEST_SECRET),
          "x-github-event": "pull_request",
        },
        payload,
      });
      expect(res.statusCode).toBe(200);

      // It only starts the grace window (#2140): the reconciler's later
      // observation ends the task (see task-review-end.test.ts).
      const { closedPrFirstSeenAtForTests } = await import("../../src/services/task-review-end.js");
      await vi.waitFor(() => expect(closedPrFirstSeenAtForTests(task.id)).toBeTypeOf("number"));
      const [row] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(row.status).toBe("reviewing");
      expect(row.mergedAt).toBeNull();

      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("does not set mergedAt when a PR is closed WITHOUT merging", async () => {
      const cwd = createMatchingGitRepo("acme", "widgets-merge-signal-unmerged");
      const app = await buildApp();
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

      const payload = JSON.stringify({
        action: "closed",
        pull_request: { number: 79, merged: false },
        repository: { full_name: "acme/widgets-merge-signal-unmerged" },
      });
      const sig = signPayload(payload, TEST_SECRET);
      await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": sig,
          "x-github-event": "pull_request",
        },
        payload,
      });

      const [updated] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
      expect(updated.mergedAt).toBeNull();
      expect(updated.archivedAt).toBeNull();

      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    });
  });
});
