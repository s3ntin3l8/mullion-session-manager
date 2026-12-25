// A review ingested as `inconclusive` can still be answered later (a human
// re-prompts the reviewer after its quota recovers): the reconciler re-reads
// the findings file while that verdict stays latched. Its own file: the
// reconciler's test file is at its file-size ceiling.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import { repoRefMocks } from "../helpers/pr-review-defaults.js";
import * as h from "../helpers/task-reconciler-harness.js";
import { closeOpenApps, fakeInfo, openApp, setTask } from "../helpers/task-reconciler-harness.js";
import type { TestApp } from "../helpers/task-reconciler-harness.js";

const {
  mockResolveRepoRef,
  mockResolveGitHubToken,
  mockGetPullRequestByNumber,
  mockCreatePullRequestReview,
  mockReadFindings,
  mockParse,
} = vi.hoisted(() => ({
  mockReadFindings: vi.fn(),
  mockParse: vi.fn(),
  mockResolveRepoRef: vi.fn(),
  mockResolveGitHubToken: vi.fn(),
  mockGetPullRequestByNumber: vi.fn(),
  mockCreatePullRequestReview: vi.fn(),
}));

vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...repoRefMocks(mockResolveRepoRef),
}));
vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: mockResolveGitHubToken,
  resolveReviewerToken: vi.fn().mockResolvedValue(null),
  resolveMullionReviewLogins: vi.fn().mockResolvedValue(new Set()),
}));
vi.mock("../../src/services/github-write.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPullRequestByNumber: mockGetPullRequestByNumber,
  createPullRequestReview: mockCreatePullRequestReview,
}));
// Counts findings reads while delegating to the real backend.
vi.mock("../../src/services/session-backend.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const resolve = actual.resolveBackend as (...a: unknown[]) => Record<string, unknown>;
  return {
    ...actual,
    resolveBackend: (...args: unknown[]) => {
      const backend = resolve(...args);
      const read = (backend.readTaskReviewFindings as (...a: unknown[]) => unknown).bind(backend);
      return new Proxy(backend, {
        get: (t, k, r) =>
          k === "readTaskReviewFindings"
            ? (...a: unknown[]) => {
                mockReadFindings(...a);
                return read(...a);
              }
            : Reflect.get(t, k, r),
      });
    },
  };
});
// Counts findings parses while delegating to the real parser.
vi.mock("../../src/services/task-prompt.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const parse = actual.parseReviewFindings as (text: string) => unknown;
  return {
    ...actual,
    parseReviewFindings: (text: string) => {
      mockParse(text);
      return parse(text);
    },
  };
});
vi.mock("node-pty", () => h.mockNodePtyFactory());
vi.mock("node:child_process", (io) => h.mockChildProcessFactory(io));

const { closeDb } = await import("../../src/db/client.js");
const { reconcileTasks } = await import("../../src/services/task-reconciler.js");
const { lastLateReadKey } = await import("../../src/services/task-late-findings-cache.js");
const { taskReviewFindingsPath } = await import("../../src/services/task-prompt.js");
const { tasks, sessions } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");
// Load the app up front: openApp() imports it lazily, and the first test
// would otherwise pay that import inside its own timeout.
await import("../../src/app.js");

// Fixed: the read-dedupe key includes the turn end, so a clock-derived value
// would make whether two reads share a key depend on the millisecond.
const TURN_ENDED_AT = Date.now();

const finishedInfo = () => fakeInfo({ lastTurnEndedAt: TURN_ENDED_AT });

describe("late review findings after an inconclusive ingest", () => {
  // test/setup.ts gives every test file its own temp DATABASE_URL.
  beforeAll(() => vi.stubEnv("MULLION_TASK_MASTER_ENABLED", "true"));

  afterAll(() => {
    closeDb();
    vi.unstubAllEnvs();
  });

  afterEach(closeOpenApps);

  beforeEach(() => {
    mockReadFindings.mockReset();
    mockParse.mockReset();
    mockCreatePullRequestReview.mockReset();
    mockCreatePullRequestReview.mockResolvedValue({ id: 1, htmlUrl: "https://x/pr/9#r1" });
    mockResolveRepoRef.mockResolvedValue({ owner: "o", repo: "r" });
    mockResolveGitHubToken.mockResolvedValue("tok");
    mockGetPullRequestByNumber.mockResolvedValue({
      number: 9,
      htmlUrl: "https://github.com/o/r/pull/9",
      nodeId: "PR_node9",
      draft: false,
      headSha: "sha-head",
    });
  });

  async function setup(
    opts: {
      task?: Partial<typeof tasks.$inferInsert>;
      info?: Record<string, unknown>;
      sessionStatus?: "exited";
      turnEndedOffsetMs?: number; // lastTurnEndedAt relative to the verdict
    } = {},
  ) {
    const app = await openApp();
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p-late", cwd: "/tmp" },
    });
    const mk = async () =>
      (
        await app.inject({
          method: "POST",
          url: "/api/sessions",
          payload: { projectId: project.json().id, command: "bash" },
        })
      ).json().id as number;
    const workerId = await mk();
    const reviewId = await mk();
    const verdictAt = new Date(Date.now() - 5 * 60_000);
    if (opts.sessionStatus) {
      app.db
        .update(sessions)
        .set({ status: opts.sessionStatus })
        .where(eq(sessions.id, reviewId))
        .run();
    }
    const [task] = app.db
      .insert(tasks)
      .values({
        projectId: project.json().id,
        title: "inconclusive review, reviewer later answers",
        status: "reviewing",
        sessionId: workerId,
        reviewSessionId: reviewId,
        reviewFindingsIngestedSessionId: reviewId,
        lastReviewVerdict: "inconclusive",
        lastReviewVerdictAt: verdictAt,
        reviewFindings: "## Round 1\n\nReview agent ended without writing a findings file",
        worktreePath: "/tmp",
        agentCommand: "claude",
        prNumber: 9,
        claimedAt: new Date(),
        ...opts.task,
      })
      .returning()
      .all();
    vi.spyOn(app.pty, "get").mockImplementation(
      () =>
        ({
          toInfo: () => ({
            ...finishedInfo(),
            ...(opts.turnEndedOffsetMs !== undefined
              ? { lastTurnEndedAt: verdictAt.getTime() + opts.turnEndedOffsetMs }
              : {}),
            ...opts.info,
          }),
        }) as never,
    );
    return { app, task };
  }

  function writeFindings(app: TestApp, taskId: number, body: string) {
    fs.writeFileSync(taskReviewFindingsPath(path.dirname(app.pty.hookSocketPath), taskId, 0), body);
  }

  const getTask = (app: TestApp, id: number) =>
    app.db.select().from(tasks).where(eq(tasks.id, id)).all()[0];

  it("ingests a valid late file once and posts one PR review; a second tick adds nothing", async () => {
    const { app, task } = await setup();
    writeFindings(app, task.id, JSON.stringify({ verdict: "approved", summary: "Late OK." }));

    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.lastReviewVerdict).toBe("approved");
    expect(row.reviewFindings).toContain("Late OK.");
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);

    await reconcileTasks(app);
    expect(mockCreatePullRequestReview).toHaveBeenCalledTimes(1);
    expect(getTask(app, task.id).lastReviewVerdict).toBe("approved");
  });

  it("retries a late approval whose PR head could not be read (#4544)", async () => {
    const { app, task } = await setup();
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${task.projectId}`,
      payload: { autoApprove: true },
    });
    mockGetPullRequestByNumber.mockRejectedValueOnce(new Error("502"));
    writeFindings(app, task.id, JSON.stringify({ verdict: "approved", summary: "Late OK." }));

    await reconcileTasks(app);
    expect(getTask(app, task.id).lastReviewVerdict).toBe("inconclusive");

    await reconcileTasks(app);
    expect(getTask(app, task.id).lastReviewVerdict).toBe("approved");
    // The file shares one database: keep this auto-approve row out of later sweeps.
    await setTask(app, task.id, { status: "failed" });
  });

  it("leaves the verdict inconclusive for an unstructured late file and posts nothing", async () => {
    const { app, task } = await setup();
    writeFindings(app, task.id, "Looks fine to me, no blocking issues.");

    await reconcileTasks(app);
    await reconcileTasks(app);

    const row = getTask(app, task.id);
    expect(row.lastReviewVerdict).toBe("inconclusive");
    expect(row.autoReturnRounds).toBe(task.autoReturnRounds);
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
  });

  it("leaves the task unchanged when no file exists", async () => {
    const { app, task } = await setup();

    await reconcileTasks(app);

    expect(getTask(app, task.id).lastReviewVerdict).toBe("inconclusive");
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
  });

  it("does not apply once the review handle was cleared by a re-arm", async () => {
    const { app, task } = await setup();
    await setTask(app, task.id, { reviewSessionId: null, reviewFindingsIngestedSessionId: null });
    writeFindings(app, task.id, JSON.stringify({ verdict: "approved", summary: "Late OK." }));

    await reconcileTasks(app);

    expect(getTask(app, task.id).lastReviewVerdict).toBe("inconclusive");
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();
  });

  // Tasks from earlier tests stay latched in the shared DB, so count per task.
  const autoApprovePolls = (pr: number) =>
    mockGetPullRequestByNumber.mock.calls.filter((c) => c[3] === pr).length;
  const readsFor = (taskId: number) =>
    mockReadFindings.mock.calls.filter((c) => c[0] === taskId).length;

  const APPROVED = JSON.stringify({ verdict: "approved", summary: "Late OK." });

  async function expectUntouched(opts: Parameters<typeof setup>[0]) {
    const { app, task } = await setup(opts);
    writeFindings(app, task.id, APPROVED);
    await reconcileTasks(app);
    const row = getTask(app, task.id);
    expect(row.lastReviewVerdict).toBe("inconclusive");
    expect(row.reviewFindings).toBe(task.reviewFindings);
    expect(readsFor(task.id)).toBe(0);
  }

  it("skips a Hermes run (reviewRunId set)", async () => {
    await expectUntouched({ task: { reviewRunId: "run-1" } });
  });

  it("does not read while the reviewer is mid-turn", async () => {
    await expectUntouched({ info: { activity: "working", lastTurnEndedAt: null } });
  });

  it("does not read after a turn that ended well before the verdict", async () => {
    await expectUntouched({ turnEndedOffsetMs: -60_000 });
  });

  it("does not read after a turn that ended just outside the skew tolerance", async () => {
    await expectUntouched({ turnEndedOffsetMs: -6_000 });
  });

  it("still reads a turn end 3 s before the verdict (clock skew)", async () => {
    const { app, task } = await setup({ turnEndedOffsetMs: -3_000 });
    writeFindings(app, task.id, APPROVED);
    await reconcileTasks(app);
    expect(getTask(app, task.id).lastReviewVerdict).toBe("approved");
  });

  it("reads an exited reviewer with no file once across two ticks", async () => {
    const { app, task } = await setup({ sessionStatus: "exited" });
    await reconcileTasks(app);
    await reconcileTasks(app);
    expect(readsFor(task.id)).toBe(1);
    expect(getTask(app, task.id).lastReviewVerdict).toBe("inconclusive");
  });

  // The `ignoredUnstructured` early return: `lastLateReadKey` already stops a
  // re-read within one turn, so the content hash only matters when the same
  // freeform text is written again in a NEW turn (a moved `lastTurnEndedAt`).
  it("does not re-parse the same freeform text rewritten in a new turn, but parses a changed one", async () => {
    const info = { lastTurnEndedAt: Date.now() };
    const { app, task } = await setup({ info });
    // Unique text: earlier tests leave their tasks in the shared DB and the pty spy answers for every session, so their files would otherwise add to the parse count.
    const FREEFORM = "Reads fine overall; nothing blocking in this one.";
    const parsesOf = (text: string) => mockParse.mock.calls.filter((c) => c[0] === text).length;

    writeFindings(app, task.id, FREEFORM);
    await reconcileTasks(app);
    expect(readsFor(task.id)).toBe(1);
    expect(parsesOf(FREEFORM)).toBe(1);

    // A new turn: the reviewer rewrites the very same text.
    info.lastTurnEndedAt += 1_000;
    writeFindings(app, task.id, FREEFORM);
    await reconcileTasks(app);
    expect(readsFor(task.id)).toBe(2); // read again (new turn)...
    expect(parsesOf(FREEFORM)).toBe(1); // ...but not re-parsed
    expect(getTask(app, task.id).lastReviewVerdict).toBe("inconclusive");
    expect(mockCreatePullRequestReview).not.toHaveBeenCalled();

    // Different freeform text is looked at afresh.
    const OTHER = "Actually, still no blocking issues.";
    info.lastTurnEndedAt += 1_000;
    writeFindings(app, task.id, OTHER);
    await reconcileTasks(app);
    expect(parsesOf(OTHER)).toBe(1);
    expect(getTask(app, task.id).lastReviewVerdict).toBe("inconclusive");
  });

  it("contains a persistently throwing ingest: bounded attempts, other tasks unaffected", async () => {
    const { app, task: a } = await setup({ task: { prNumber: 9 } });
    const projectB = (
      await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, createDir: true, name: "p-late-b", cwd: "/tmp" },
      })
    ).json().id as number;
    const reviewB = (
      await app.inject({
        method: "POST",
        url: "/api/sessions",
        payload: { projectId: projectB, command: "bash" },
      })
    ).json().id as number;
    const b = app.db
      .insert(tasks)
      .values({
        ...a,
        id: undefined,
        title: "task B",
        projectId: projectB,
        sessionId: a.sessionId,
        reviewSessionId: reviewB,
        reviewFindingsIngestedSessionId: reviewB,
        prNumber: 10,
      })
      .returning()
      .get();
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${projectB}`,
      payload: { autoApprove: true },
    });
    writeFindings(app, a.id, APPROVED);
    writeFindings(app, b.id, JSON.stringify({ verdict: "approved", summary: "B OK." }));
    // Resolving task A's repo ref throws on every attempt; B's works.
    mockResolveRepoRef.mockImplementation(async (_app: unknown, project: { name: string }) => {
      if (project.name === "p-late") throw new Error("persistent failure");
      return { owner: "o", repo: "r" };
    });
    const errors = vi.spyOn(app.log, "error");

    for (let i = 0; i < 6; i++) await expect(reconcileTasks(app)).resolves.not.toThrow();

    expect(getTask(app, b.id).lastReviewVerdict).toBe("approved");
    expect(getTask(app, b.id).reviewFindings).toContain("B OK.");
    expect(getTask(app, a.id).lastReviewVerdict).toBe("inconclusive");
    // Bounded: the file is read MAX attempts times, not once per tick.
    expect(readsFor(a.id)).toBe(3);
    const aErrors = errors.mock.calls.filter((c) => (c[0] as { taskId?: number })?.taskId === a.id);
    expect(aErrors.length).toBe(2); // the first failure, then the cap-reaching one
    // The sweeps after the late-findings pass still ran in the same tick: B's
    // approving review was posted and its auto-approve gates were evaluated.
    expect(mockCreatePullRequestReview).toHaveBeenCalled();
    // processAutoApprovals ran after the failing late-findings pass: B (an
    // auto-approve project) is polled once by the review sweep and once more by
    // attemptAutoApprove, so a skipped sweep leaves exactly one.
    expect(autoApprovePolls(10)).toBeGreaterThanOrEqual(2);
  });

  it("the sweep prunes a task's read caches when it leaves reviewing", async () => {
    const { app, task } = await setup({ sessionStatus: "exited" });
    await reconcileTasks(app);
    expect(lastLateReadKey.has(task.id)).toBe(true);
    await setTask(app, task.id, { status: "done" });
    await reconcileTasks(app);
    expect(lastLateReadKey.has(task.id)).toBe(false);
  });
});
