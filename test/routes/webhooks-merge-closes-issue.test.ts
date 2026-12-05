// A PR merged by hand on github.com is observed only by the `pull_request`
// webhook, which writes mergedAt inline and never reaches markTaskMerged. The
// `→ done` sync leaves the issue open while the PR awaits its merge, so this
// path must close it too.
import { describe, it, expect, vi } from "vitest";
import { eq } from "drizzle-orm";
import type * as GithubIntegration from "../../src/services/github-integration.js";
import type * as GithubWrite from "../../src/services/github-write.js";

const mocks = vi.hoisted(() => ({ closeIssue: vi.fn(), getIssueState: vi.fn() }));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<typeof GithubIntegration>()),
  resolveGitHubToken: vi.fn().mockResolvedValue("ghp_token"),
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<typeof GithubWrite>()),
  closeIssue: mocks.closeIssue,
  getIssueState: mocks.getIssueState,
}));

const { buildTestApp } = await import("../helpers/app.js");
const { projects, tasks } = await import("../../src/db/schema.js");
const { createMatchingGitRepo, deliver, useWebhooksDb } =
  await import("../helpers/webhooks-routes.js");

describe("webhook merge closes the task's still-open issue", () => {
  useWebhooksDb();

  it("closes the issue of a done task when its PR is merged by hand", async () => {
    mocks.getIssueState.mockResolvedValue({ state: "open", labels: [] });
    const cwd = createMatchingGitRepo("acme", "widgets-merge-closes");
    const app = await buildTestApp();
    const [project] = app.db
      .insert(projects)
      .values({ name: "webhook-merge-closes-p1", cwd })
      .returning()
      .all();
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId: project.id,
        title: "approved",
        status: "done",
        issueNumber: 321,
        prNumber: 92,
      })
      .returning()
      .all();
    const res = await deliver(app, "pull_request", {
      action: "closed",
      pull_request: { number: 92, merged: true },
      repository: { full_name: "acme/widgets-merge-closes" },
    });
    expect(res.statusCode).toBe(200);

    const [updated] = app.db.select().from(tasks).where(eq(tasks.id, task.id)).all();
    expect(updated.mergedAt).not.toBeNull();
    await vi.waitFor(() =>
      expect(mocks.closeIssue).toHaveBeenCalledWith(
        "ghp_token",
        "acme",
        "widgets-merge-closes",
        321,
      ),
    );
  });
});
