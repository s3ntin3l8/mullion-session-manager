import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import { buildTestApp } from "../helpers/app.js";
import { createTaskGitRepo, createTaskProject, git } from "../helpers/task-retry-fixture.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type * as ChildProcess from "node:child_process";

// #4253 — GET /api/github/request-stats after the real PR poller, the real task
// reconciler and a user's request have each sent something to a stubbed GitHub.

vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual, { passthrough: ["git"] });
});

const { closeDb } = await import("../../src/db/client.js");
const { tasks, integrations } = await import("../../src/db/schema.js");
const { startGitHubPRPoller } = await import("../../src/services/github-pr-poller.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { resetGitHubRequestStatsForTests } =
  await import("../../src/services/github-request-stats.js");

const tmpDb = path.join(os.tmpdir(), `github-request-stats-test-${process.pid}.db`);

interface Stats {
  total: number;
  requests: { method: string; route: string; caller: string; count: number }[];
}

describe("GET /api/github/request-stats", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MASTER_ENABLED = "true";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("/pulls/5")
          ? Response.json({ state: "open", merged: false, head: {}, base: {} })
          : Response.json([]),
      ),
    );
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MASTER_ENABLED;
  });

  it("reports the poller, the reconciler and user requests under their own labels", async () => {
    const app = await buildTestApp();
    const cwd = createTaskGitRepo("request-stats-repo-");
    git(cwd, ["remote", "add", "origin", "https://github.com/acme/widget.git"]);
    const projectId = await createTaskProject(app, cwd, "request-stats-p");
    app.db
      .insert(integrations)
      .values({
        provider: "github",
        authTokenEnc: app.encryption.encryptString("human-token"),
        tokenType: "oauth",
        login: "me",
        scopes: "repo",
        connectedAt: new Date(),
      })
      .run();
    app.db.insert(tasks).values({ projectId, title: "t", status: "reviewing", prNumber: 5 }).run();
    resetGitHubRequestStatsForTests();

    const stats = async () =>
      (await app.inject({ method: "GET", url: "/api/github/request-stats" })).json<Stats>();
    const routesOf = (s: Stats, caller: string) =>
      s.requests.filter((r) => r.caller === caller).map((r) => `${r.method} ${r.route}`);

    // The reconciler's own tick.
    await reconcileTasks(app);
    expect(routesOf(await stats(), "task-reconciler")).toContain(
      "GET /repos/:owner/:repo/pulls/:n",
    );

    // The poller's own timers: the first fetch, then the next due one. Date is
    // faked too, because each repo's due time is read from the clock.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const stop = startGitHubPRPoller(app);
    try {
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(async () => expect(routesOf(await stats(), "pr-poller")).not.toEqual([]));
      resetGitHubRequestStatsForTests();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      await vi.waitFor(async () => expect(routesOf(await stats(), "pr-poller")).not.toEqual([]));
    } finally {
      stop();
      vi.useRealTimers();
    }

    // A request with a body: the label has to survive body parsing.
    await app.inject({
      method: "PUT",
      url: "/api/integrations/github/token",
      payload: { token: "ghp_typed_by_a_user" },
    });
    const after = await stats();
    expect(routesOf(after, "request")).toContain("GET /user");

    const body = JSON.stringify(after);
    for (const leak of ["acme", "widget", "human-token", "ghp_typed_by_a_user", "?"]) {
      expect(body).not.toContain(leak);
    }
  });
});
