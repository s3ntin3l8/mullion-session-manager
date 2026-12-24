// Issue #4170 — a worker's follow-up issue: reported over the hook socket,
// linked at ingest, auto-approved when the rule holds.
import { describe, it, expect, vi, afterEach } from "vitest";
import type * as ChildProcess from "node:child_process";
import os from "node:os";
import { eq } from "drizzle-orm";
import {
  closeHooksApp,
  fakeChildProcess,
  fakeNodePty,
  handshake,
  openSession,
} from "../helpers/hooks-socket.js";

vi.mock("node-pty", () => fakeNodePty());
vi.mock("node:child_process", async (actual) =>
  fakeChildProcess(await actual<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");
const { projects, sessions, tasks, taskIssueOrigins } = await import("../../src/db/schema.js");
const { upsertIssueTask } = await import("../../src/services/task-watcher.js");

type App = Awaited<ReturnType<typeof buildApp>>;

let app: App | null = null;

afterEach(async () => {
  app?.db.delete(taskIssueOrigins).run();
  app?.db.delete(tasks).run();
  app?.db.delete(sessions).run();
  app?.db.delete(projects).run();
  await closeHooksApp(app);
  app = null;
});

const url = (n: number) => `https://github.com/o/r/issues/${n}`;
const CLEAN =
  "## Scope\n\n- [ ] one thing\n\nAcceptance criteria: it works.\n\nOut of scope: more.";

/** A running worker task on a live session, the setting as given. */
async function boot({ enabled = true, origin = {} as Record<string, unknown> } = {}) {
  app = await buildApp();
  await app.ready();
  await app.inject({
    method: "PATCH",
    url: "/api/settings",
    payload: { taskMaster: { autoApproveFollowUps: enabled } },
  });
  const { projectId, taskId, hookToken } = addWorker(undefined, origin);
  return { projectId, originId: taskId, hookToken };
}

/** Another running worker task, in `projectId` or a project of its own. */
function addWorker(projectId?: number, over: Record<string, unknown> = {}) {
  const pid =
    projectId ??
    app!.db.insert(projects).values({ name: "p", cwd: os.tmpdir() }).returning().get().id;
  const session = app!.db
    .insert(sessions)
    .values({ projectId: pid, name: "t · worker", command: "bash" })
    .returning()
    .get();
  const task = app!.db
    .insert(tasks)
    .values({
      projectId: pid,
      title: "origin",
      status: "in_progress",
      sessionId: session.id,
      ...over,
    })
    .returning()
    .get();
  const { hookToken } = openSession(app!, { id: String(session.id) });
  return { projectId: pid, taskId: task.id, hookToken };
}

/** Reports `url(n)` through the hooks plugin, as the `gh` wrapper does. */
async function report(hookToken: string, n: number, claims = 1) {
  const socket = await handshake(app!, hookToken);
  const closed = new Promise((resolve) => socket.once("close", resolve));
  socket.end(`${JSON.stringify({ kind: "issue_created", url: url(n) })}\n`);
  socket.resume();
  await closed;
  await vi.waitFor(() =>
    expect(app!.db.select().from(taskIssueOrigins).all()).toHaveLength(claims),
  );
}

function ingest(projectId: number, n: number, over: { body?: string; createdAt?: string } = {}) {
  upsertIssueTask(
    app!,
    projectId,
    {
      number: n,
      title: "fix(tasks): follow up",
      body: CLEAN,
      htmlUrl: url(n),
      authorLogin: "bot[bot]",
      authorAssociation: "NONE",
      createdAt: new Date().toISOString(),
      ...over,
    },
    "bot[bot]",
  );
  return app!.db.select().from(tasks).where(eq(tasks.issueNumber, n)).get()!;
}

describe("follow-up auto-approval", () => {
  it("approves a lint-clean follow-up, and re-proposes it after an edit", async () => {
    const { projectId, originId, hookToken } = await boot();
    await report(hookToken, 7);
    expect(ingest(projectId, 7)).toMatchObject({
      status: "ready",
      proposalState: "approved",
      approvedVia: "auto-approved-follow-up",
      originTaskId: originId,
    });
    for (let sweep = 0; sweep < 2; sweep++) {
      expect(ingest(projectId, 7, { body: `${CLEAN}\nedited` })).toMatchObject({
        status: "backlog",
        proposalState: "proposed",
      });
    }
  });

  it("links a report that arrives after the first sighting", async () => {
    const { projectId, hookToken } = await boot();
    expect(ingest(projectId, 7).status).toBe("backlog");
    await report(hookToken, 7);
    expect(ingest(projectId, 7).status).toBe("ready");
  });

  it("leaves a lint-failing follow-up proposed, with its findings", async () => {
    const { projectId, hookToken } = await boot();
    await report(hookToken, 7);
    const row = ingest(projectId, 7, { body: "Priority: urgent" });
    expect(row).toMatchObject({ status: "backlog", proposalState: "proposed" });
    expect(JSON.parse(row.proposalLintFindings!)).toEqual([expect.stringContaining("Priority")]);
    // Fixing the issue clears the findings; it still waits for a human.
    expect(ingest(projectId, 7)).toMatchObject({
      proposalState: "proposed",
      proposalLintFindings: null,
    });
  });

  it.each([
    ["the setting is off", { enabled: false }, {}],
    ["the body says Manual: true", {}, { body: `${CLEAN}\nManual: true` }],
    [
      "the origin was itself auto-approved",
      { origin: { proposalState: "approved", approvedVia: "auto-approved-follow-up" } },
      {},
    ],
    [
      "the origin was auto-approved by the nit sweep",
      { origin: { proposalState: "approved", approvedVia: "auto-approved-nit-sweep" } },
      {},
    ],
  ])("leaves it proposed when %s", async (_name, setup, issue) => {
    const { projectId, hookToken } = await boot(setup);
    await report(hookToken, 7);
    expect(ingest(projectId, 7, issue)).toMatchObject({
      status: "backlog",
      proposalState: "proposed",
    });
  });

  it("does not let a worker claim an issue filed earlier", async () => {
    const { projectId, hookToken } = await boot();
    await report(hookToken, 7);
    const createdAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    expect(ingest(projectId, 7, { createdAt })).toMatchObject({
      proposalState: "proposed",
      originTaskId: null,
    });
  });

  it("does not let a worker claim another proposal filed a minute earlier", async () => {
    const { projectId, hookToken } = await boot();
    await report(hookToken, 7);
    const createdAt = new Date(Date.now() - 60 * 1000).toISOString();
    expect(ingest(projectId, 7, { createdAt })).toMatchObject({
      status: "backlog",
      proposalState: "proposed",
      originTaskId: null,
    });
  });

  it("does not let a worker claim an issue not filed yet", async () => {
    const { projectId, hookToken } = await boot();
    await report(hookToken, 7);
    const createdAt = new Date(Date.now() + 60 * 1000).toISOString();
    expect(ingest(projectId, 7, { createdAt })).toMatchObject({
      proposalState: "proposed",
      originTaskId: null,
    });
  });

  it("ignores a claim from another project, which does not shut out the real one", async () => {
    const { projectId, originId, hookToken } = await boot();
    const other = addWorker();
    await report(other.hookToken, 7);
    expect(ingest(projectId, 7)).toMatchObject({
      proposalState: "proposed",
      originTaskId: null,
    });
    await report(hookToken, 7, 2);
    expect(ingest(projectId, 7)).toMatchObject({ status: "ready", originTaskId: originId });
  });

  it("links neither of two tasks claiming one issue", async () => {
    const { projectId, hookToken } = await boot();
    const other = addWorker(projectId);
    await report(other.hookToken, 7);
    await report(hookToken, 7, 2);
    for (let sweep = 0; sweep < 2; sweep++) {
      expect(ingest(projectId, 7)).toMatchObject({
        proposalState: "proposed",
        originTaskId: null,
      });
    }
  });

  it("records nothing for a session that is not a running task's worker", async () => {
    const { hookToken } = await boot({ origin: { status: "done" } });
    const socket = await handshake(app!, hookToken);
    const closed = new Promise((resolve) => socket.once("close", resolve));
    socket.end(`${JSON.stringify({ kind: "issue_created", url: url(7) })}\n`);
    socket.resume();
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app!.db.select().from(taskIssueOrigins).all()).toEqual([]);
  });
});
