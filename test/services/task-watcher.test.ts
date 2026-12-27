import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import type { SQL } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";

const mockListLabeledIssues = vi.hoisted(() => vi.fn());
const mockResolveGitHubToken = vi.hoisted(() => vi.fn());
const mockResolveRepoRef = vi.hoisted(() => vi.fn());
const mockGetStoredSettings = vi.hoisted(() => vi.fn());
// Task-claim queueing (rate-limit-storm fix) — task-watcher.ts's auto-claim
// sweep calls enqueueTask now, not the removed claimTask (see task-claim.ts's
// enqueueTask/dispatchClaimedTask split). dispatchQueuedTasks is also
// mocked, separately — pollOnce's periodic dispatch call is task-dispatch.ts's
// own concern (covered in test/services/task-claim.test.ts's dispatch
// coverage), not something this file's auto-claim tests need to exercise for
// real.
const mockEnqueueTask = vi.hoisted(() => vi.fn());
const mockDispatchQueuedTasks = vi.hoisted(() => vi.fn());
const mockGetIssueState = vi.hoisted(() => vi.fn());
const mockSyncClosedIssueToLocal = vi.hoisted(() => vi.fn());
const mockSyncUnlabeledIssueToLocal = vi.hoisted(() => vi.fn());

vi.mock("../../src/services/github.js", () => ({
  GitHubApiError: class extends Error {
    statusCode: number;
    constructor(m: string, code: number) {
      super(m);
      this.name = "GitHubApiError";
      this.statusCode = code;
    }
  },
  listLabeledIssues: mockListLabeledIssues,
}));

vi.mock("../../src/services/github-integration.js", () => ({
  // #489 — task-watcher.ts resolves its per-project token via
  // resolveGitHubToken(app, repoRef) now, not getToken(app) directly (the
  // App-token path needs the repo to decide whether an installation covers
  // it, falling back to the shared PAT — see github-integration.ts). The
  // mock's return value is used directly with `await`, which works fine on
  // a plain (non-Promise) value.
  resolveGitHubToken: mockResolveGitHubToken,
  // The poll asks for the install's own bot login before upserting; none here.
  resolveOwnBotLogin: async () => null,
}));

// #484 — the ingest sweep resolves each project's repo via
// resolveRepoRef(app, {cwd, hostId}) now, not parseGitRemote(cwd) directly —
// that host-aware resolution is what makes the sweep reach a remote-hosted
// project's repo at all. Mocked at the same seam task-github-sync.test.ts
// already mocks it at.
vi.mock("../../src/services/host-git.js", () => ({
  resolveRepoRef: mockResolveRepoRef,
  // #2233 — repo-key.ts resolves ownership through the Result variant; the
  // same mock answers both so a test sets one repo value per project.
  resolveRepoRefResult: async (...args: unknown[]) => {
    const value = await mockResolveRepoRef(...args);
    return value === undefined ? { ok: false, error: "unreachable" } : { ok: true, value };
  },
}));

vi.mock("../../src/services/settings.js", () => ({
  getStoredSettings: mockGetStoredSettings,
}));

vi.mock("../../src/services/task-claim.js", () => ({
  enqueueTask: mockEnqueueTask,
}));

vi.mock("../../src/services/task-dispatch.js", () => ({
  dispatchQueuedTasks: mockDispatchQueuedTasks,
  // app.ts calls this unconditionally at buildApp() time (must register the
  // onClose hook before the app starts — see registerDispatchCleanup's own
  // doc comment in task-dispatch.ts for why it can't be done lazily), so
  // this module mock needs a no-op stand-in too, not just dispatchQueuedTasks.
  registerDispatchCleanup: vi.fn(),
}));

// #490a — the read-back's unlabel half calls getIssueState directly and
// dispatches to syncUnlabeledIssueToLocal; both are mocked here so these
// tests exercise task-watcher.ts's own orchestration (which candidates get
// checked, the confirm-before-acting gate, the two independent caps) without
// re-exercising syncUnlabeledIssueToLocal's own decision logic — that's
// covered against a real DB in task-github-sync.test.ts. syncClosedIssueToLocal
// is mocked too so the pre-existing "closed" read-back path (unaffected by
// this file's earlier tests, which never populated trackedNonTerminal) stays
// isolated the same way.
vi.mock("../../src/services/github-write.js", () => ({
  getIssueState: mockGetIssueState,
}));
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncClosedIssueToLocal: mockSyncClosedIssueToLocal,
  syncUnlabeledIssueToLocal: mockSyncUnlabeledIssueToLocal,
  // Relabel-resurrection — task-watcher.ts imports these two reason
  // constants (not just the two functions above) from this module.
  FAILURE_REASON_LABEL_LOST: "GitHub issue lost its tracking label",
  FAILURE_REASON_ISSUE_CLOSED: "GitHub issue was closed",
}));

import { resetRepoKeyCache } from "../../src/services/repo-key.js";
import type * as GitHubModule from "../../src/services/github.js";
import { startTaskWatcher } from "../../src/services/task-watcher.js";

interface InsertedTaskRow {
  projectId: number;
  issueNumber: number;
  title: string;
  body: string | null;
  htmlUrl: string;
  status: string;
  dependencyCount?: number | null;
  // #701 — see upsertIssueTask's insert values.
  parentIssueNumber?: number | null;
  parentIssueRepo?: string | null;
  subIssueTotal?: number | null;
  subIssueCompleted?: number | null;
}

interface TrackedTaskRow {
  id: number;
  issueNumber: number;
  status: string;
}

// The `where` the auto-claim ready-tasks query was last built with, so a test
// can assert on its predicate (the mock below otherwise ignores it).
let lastReadyTasksWhere: unknown;

function mockApp(
  rows: { id: number; cwd: string; hostId: string }[],
  inserted: InsertedTaskRow[],
  conflictConfigs: { set: object; where: unknown }[] = [],
  readyTasks: { id: number; rateLimitUntil?: Date | null; body?: string }[] = [],
  trackedNonTerminal: TrackedTaskRow[] = [],
  // #667 — rows counted toward the capacity pre-count in
  // autoClaimReadyTasks (CONCURRENCY_CAPPED_STATUSES). Empty by default so
  // every pre-#667 test here keeps its original "capacity is never the
  // limiting factor, only claimTask's own mocked outcome is" behavior.
  inFlightRows: { id: number }[] = [],
  // Display-refresh pass — resolveStaleTaskBlockers' own candidate query.
  // Empty by default so every pre-existing test here (none of which know
  // this pass exists) sees zero candidates and makes zero extra calls.
  blockerCandidates: { id: number; projectId?: number; issueNumber?: number | null }[] = [],
  // #701 — fillParentIssueTitles' own candidate query. Empty by default,
  // same reasoning as blockerCandidates above. Told apart from it by
  // projection shape (see the select() routing below) even though both are
  // `select({...}).where(...).orderBy(...).all()` chains with no
  // `blockedBy` key.
  parentTitleCandidates: {
    id: number;
    projectId?: number;
    parentIssueNumber?: number | null;
    parentIssueRepo?: string | null;
  }[] = [],
): FastifyInstance {
  let nextInsertedId = 1;
  return {
    db: {
      // The ingest sweep's own project-discovery select (localProjectRows)
      // calls `.all()` directly with no `.where()` in its chain — that's
      // `rows`. Everything past `.where()` is told apart by CHAIN SHAPE, not
      // the projection value (real drizzle allows both `.where().all()` and
      // `.where().orderBy().all()`, so this mirrors that): a full-row
      // `select()` (no args) is the read-back's own trackedNonTerminal
      // query; a projected `select({...}).where(...).all()` with NO
      // `.orderBy()` in between is EITHER upsertIssueTask's existed-check
      // (`.get()`, a different terminal) or autoClaimReadyTasks's capacity
      // pre-count (`.all()`) — `inFlightRows`. autoClaimReadyTasks's own
      // ready-tasks query is the same shape but projects `boardOrder` —
      // `readyTasks` (claimOrder sorts them, not SQL). Every readyTasks row gets #667's new
      // columns defaulted to `issueNumber: null` (dependencyGate's "local
      // task, always clear" case) so a pre-#667 test's `{id}`-only row keeps
      // claiming exactly as before.
      //
      // Display-refresh pass — resolveStaleTaskBlockers' own query is a
      // `select({...}).where(...).orderBy(...).all()` chain
      // (blockerCandidates).
      //
      // #701 — fillParentIssueTitles' own query is a second such chain,
      // told apart from blockerCandidates' by projection shape too: its
      // projection includes `parentIssueNumber`, blockerCandidates' doesn't.
      select: (projection?: Record<string, unknown>) => {
        const isReadyTasksQuery = projection !== undefined && "boardOrder" in projection;
        const isParentTitleQuery = projection !== undefined && "parentIssueNumber" in projection;
        // #4629 — the slot count's own reads. No feature build here: its joins
        // answer nothing, and `inFlightRows` stands for the queued tasks alone.
        const isSlotWorkersQuery = projection !== undefined && "idle" in projection;
        const noRows = () => ({ all: () => [] });
        const joined = { innerJoin: () => joined, where: () => ({ ...noRows(), orderBy: noRows }) };
        return {
          from: () => ({
            innerJoin: () => joined,
            all: () => rows,
            orderBy: () => ({ all: () => rows }),
            where: (cond?: unknown) => ({
              all: () => {
                if (projection === undefined) return trackedNonTerminal;
                if (isSlotWorkersQuery) return [];
                if (!isReadyTasksQuery) return inFlightRows;
                lastReadyTasksWhere = cond;
                return readyTasks.map((t) => ({
                  projectId: 1,
                  issueNumber: null,
                  dependencyCount: null,
                  blockedBy: null,
                  blockedByCheckedAt: null,
                  rateLimitUntil: null,
                  boardOrder: 0,
                  body: null,
                  htmlUrl: null,
                  ...t,
                }));
              },
              orderBy: () => ({
                all: () =>
                  isParentTitleQuery
                    ? parentTitleCandidates.map((t) => ({
                        projectId: 1,
                        parentIssueNumber: null,
                        parentIssueRepo: null,
                        ...t,
                      }))
                    : blockerCandidates.map((t) => ({
                        projectId: 1,
                        issueNumber: null,
                        dependencyCount: null,
                        ...t,
                      })),
              }),
              // upsertIssueTask's existed-check — this mock always answers
              // "doesn't exist yet" (undefined), so every ingest in these
              // tests takes the fresh-insert path and gets a real
              // broadcastTaskEvent call (harmless no-op with zero WS
              // subscribers registered in this process).
              get: () => undefined,
            }),
          }),
        };
      },
      insert: () => ({
        values: (v: InsertedTaskRow) => {
          inserted.push(v);
          return {
            onConflictDoUpdate: (config: { set: object; where: unknown }) => {
              conflictConfigs.push(config);
              return {
                run: () => {},
                returning: () => ({ get: () => ({ id: nextInsertedId++ }) }),
              };
            },
          };
        },
      }),
    },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    config: {
      MULLION_ROLE: "primary",
      MULLION_TASK_LABEL: "mullion-task",
      MULLION_TASK_POLL_INTERVAL: 60,
      MULLION_TASK_MASTER_ENABLED: true,
      MULLION_TASK_MAX_CONCURRENT: 2,
      MULLION_TASK_BUDGET_MINUTES: 120,
      MULLION_TASK_PROGRESS_COMMENT_MINUTES: 15,
      MULLION_TASK_TRUSTED_LOGINS: "",
    },
  } as unknown as FastifyInstance;
}

describe("startTaskWatcher", () => {
  beforeEach(() => {
    mockListLabeledIssues.mockReset();
    mockListLabeledIssues.mockResolvedValue([]);
    mockResolveGitHubToken.mockReset();
    mockResolveRepoRef.mockReset();
    mockResolveRepoRef.mockResolvedValue({ owner: "test-owner", repo: "test-repo" });
    mockGetStoredSettings.mockReset();
    mockGetStoredSettings.mockReturnValue({
      taskMaster: {
        trustedLogins: [],
        autoClaimPaused: false,
        enabled: "inherit",
        maxConcurrent: -1,
        budgetMinutes: -1,
        progressCommentMinutes: -1,
      },
    });
    mockEnqueueTask.mockReset();
    mockEnqueueTask.mockResolvedValue({ ok: true });
    mockDispatchQueuedTasks.mockReset();
    mockDispatchQueuedTasks.mockResolvedValue(undefined);
    mockGetIssueState.mockReset();
    mockSyncClosedIssueToLocal.mockReset();
    mockSyncClosedIssueToLocal.mockResolvedValue(undefined);
    mockSyncUnlabeledIssueToLocal.mockReset();
    mockSyncUnlabeledIssueToLocal.mockResolvedValue(undefined);
  });

  it("starts interval immediately when no local projects exist", () => {
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    const app = mockApp([], []);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    vi.advanceTimersByTime(60_000);
    expect(mockListLabeledIssues).not.toHaveBeenCalled();
    cleanup();
    vi.useRealTimers();
  });

  it("skips polling when no GitHub token is configured", () => {
    mockResolveGitHubToken.mockReturnValue(null);
    const rows = [{ id: 1, cwd: "/tmp/one", hostId: "local" }];
    const app = mockApp(rows, []);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    vi.advanceTimersByTime(200_000);
    expect(mockListLabeledIssues).not.toHaveBeenCalled();
    cleanup();
    vi.useRealTimers();
  });

  it("#484 — polls a remote-hosted project too, resolving its repo via resolveRepoRef(app, {cwd, hostId})", async () => {
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    mockListLabeledIssues.mockResolvedValue([
      {
        number: 44,
        title: "Remote-hosted issue",
        body: null,
        htmlUrl: "https://x/44",
        authorAssociation: "OWNER",
      },
    ]);
    const rows = [{ id: 1, cwd: "/tmp/remote", hostId: "agent-1" }];
    const inserted: InsertedTaskRow[] = [];
    const app = mockApp(rows, inserted);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    await vi.advanceTimersByTimeAsync(1);

    expect(mockResolveRepoRef).toHaveBeenCalledWith(app, { cwd: "/tmp/remote", hostId: "agent-1" });
    expect(mockListLabeledIssues).toHaveBeenCalledWith(
      "ghp_token",
      "test-owner",
      "test-repo",
      "mullion-task",
      expect.any(Function),
    );
    expect(inserted).toHaveLength(1);

    cleanup();
    vi.useRealTimers();
  });

  it("#2233 — two projects on one repo import each issue once, into the oldest", async () => {
    resetRepoKeyCache();
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    // Same repo, different case: the key is lower-cased on both sides.
    mockResolveRepoRef.mockImplementation(async (_app: unknown, p: { cwd: string }) =>
      p.cwd === "/tmp/a"
        ? { owner: "Test-Owner", repo: "test-repo" }
        : { owner: "test-owner", repo: "Test-Repo" },
    );
    mockListLabeledIssues.mockResolvedValue([
      {
        number: 7,
        title: "Shared",
        body: null,
        htmlUrl: "https://x/7",
        authorAssociation: "OWNER",
      },
    ]);
    const rows = [
      { id: 1, cwd: "/tmp/a", hostId: "local" },
      { id: 2, cwd: "/tmp/b", hostId: "local" },
    ];
    const inserted: InsertedTaskRow[] = [];
    const app = mockApp(rows, inserted);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(mockListLabeledIssues).toHaveBeenCalledTimes(1); // startup pass, owner only
    expect(inserted.every((r) => r.projectId === 1)).toBe(true);
    expect(inserted.length).toBeGreaterThan(0);
    expect(app.log.info).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 2, ownerProjectId: 1 }),
      expect.stringContaining("another project owns (or may own) this repo"),
    );

    cleanup();
    vi.useRealTimers();
  });

  it("#2261 — resolves each project's repo once per startup pass and once per tick", async () => {
    resetRepoKeyCache();
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    const rows = [
      { id: 1, cwd: "/tmp/a", hostId: "agent-1" },
      { id: 2, cwd: "/tmp/b", hostId: "agent-1" },
    ];
    const app = mockApp(rows, []);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(mockResolveRepoRef).toHaveBeenCalledTimes(2);

    mockResolveRepoRef.mockClear();
    await vi.advanceTimersByTimeAsync(130_000); // one full tick
    expect(mockResolveRepoRef).toHaveBeenCalledTimes(2);

    cleanup();
    vi.useRealTimers();
  });

  it("#2260 — a non-owner project still runs the close read-back from the owner's issue set", async () => {
    resetRepoKeyCache();
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    mockListLabeledIssues.mockResolvedValue([]); // issue 5 is gone from the open+labeled set
    const rows = [
      { id: 1, cwd: "/tmp/a", hostId: "local" },
      { id: 2, cwd: "/tmp/b", hostId: "local" },
    ];
    const app = mockApp(rows, [], [], [], [{ id: 9, issueNumber: 5, status: "reviewing" }]);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    await vi.advanceTimersByTimeAsync(3_000);

    expect(mockListLabeledIssues).toHaveBeenCalledTimes(1); // owner only
    const cwds = mockSyncClosedIssueToLocal.mock.calls.map((c) => c[2].cwd).sort();
    expect(cwds).toEqual(["/tmp/a", "/tmp/b"]);

    cleanup();
    vi.useRealTimers();
  });

  it("#2260 — a non-owner makes no read-back call when the owner's fetch failed this tick", async () => {
    resetRepoKeyCache();
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    mockListLabeledIssues.mockRejectedValue(new Error("boom")); // owner's listLabeledIssues rejects
    const rows = [
      { id: 1, cwd: "/tmp/a", hostId: "local" },
      { id: 2, cwd: "/tmp/b", hostId: "local" },
    ];
    const app = mockApp(rows, [], [], [], [{ id: 9, issueNumber: 5, status: "reviewing" }]);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    await vi.advanceTimersByTimeAsync(3_000);

    expect(mockListLabeledIssues).toHaveBeenCalledTimes(1); // owner only
    expect(mockSyncClosedIssueToLocal).not.toHaveBeenCalled();

    cleanup();
    vi.useRealTimers();
  });

  it("#2233 — an unreachable older project keeps its remembered ownership", async () => {
    resetRepoKeyCache();
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    let reachable = true;
    mockResolveRepoRef.mockImplementation(async (_app: unknown, p: { cwd: string }) =>
      p.cwd === "/tmp/a" && !reachable ? undefined : { owner: "o", repo: "r" },
    );
    mockListLabeledIssues.mockResolvedValue([
      {
        number: 7,
        title: "Shared",
        body: null,
        htmlUrl: "https://x/7",
        authorAssociation: "OWNER",
      },
    ]);
    const rows = [
      { id: 1, cwd: "/tmp/a", hostId: "agent-1" },
      { id: 2, cwd: "/tmp/b", hostId: "local" },
    ];
    const inserted: InsertedTaskRow[] = [];
    const app = mockApp(rows, inserted);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);
    await vi.advanceTimersByTimeAsync(1_000); // startup pass learns project 1 owns o/r
    inserted.length = 0;
    reachable = false;

    await vi.advanceTimersByTimeAsync(130_000); // first full tick
    expect(mockListLabeledIssues).toHaveBeenCalledTimes(1); // startup pass only: project 2 still skipped
    expect(inserted.filter((r) => r.projectId === 2)).toHaveLength(0);

    cleanup();
    vi.useRealTimers();
  });

  it("#484 — a remote-hosted project's unresolvable repo (not a GitHub repo, or its host is unreachable) is skipped with a debug log, never thrown", async () => {
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    mockResolveRepoRef.mockResolvedValue(null);
    const rows = [{ id: 1, cwd: "/tmp/remote", hostId: "agent-1" }];
    const app = mockApp(rows, []);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    await vi.advanceTimersByTimeAsync(1);

    expect(mockListLabeledIssues).not.toHaveBeenCalled();
    expect(app.log.debug).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 1, hostId: "agent-1" }),
      expect.stringContaining("could not resolve a GitHub repo"),
    );

    cleanup();
    vi.useRealTimers();
  });

  it("a local project's unresolvable repo (not a GitHub repo at all) is skipped silently — no debug log, that's the ordinary case", async () => {
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    mockResolveRepoRef.mockResolvedValue(null);
    const rows = [{ id: 1, cwd: "/tmp/one", hostId: "local" }];
    const app = mockApp(rows, []);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    await vi.advanceTimersByTimeAsync(1);

    expect(mockListLabeledIssues).not.toHaveBeenCalled();
    expect(app.log.debug).not.toHaveBeenCalled();

    cleanup();
    vi.useRealTimers();
  });

  it("ignores a labeled issue from an untrusted author (no insert)", async () => {
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    mockListLabeledIssues.mockResolvedValue([
      {
        number: 90,
        title: "Outsider",
        body: "do evil",
        htmlUrl: "https://x/90",
        authorLogin: "rando",
        authorAssociation: "NONE",
      },
      {
        number: 91,
        title: "No association",
        body: null,
        htmlUrl: "https://x/91",
        authorLogin: "rando",
      },
    ]);
    const inserted: InsertedTaskRow[] = [];
    const app = mockApp([{ id: 1, cwd: "/tmp/one", hostId: "local" }], inserted);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);
    await vi.advanceTimersByTimeAsync(1);

    expect(inserted).toEqual([]);
    expect(app.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ issueNumber: 90, author: "rando" }),
      expect.stringContaining("untrusted author"),
    );
    cleanup();
    vi.useRealTimers();
  });

  it("ingests an untrusted-association issue whose author is allowlisted", async () => {
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    mockGetStoredSettings.mockReturnValue({
      taskMaster: { trustedLogins: ["Hermes-Bot"], autoClaimPaused: true, enabled: "on" },
    });
    mockListLabeledIssues.mockResolvedValue([
      {
        number: 92,
        title: "Bot issue",
        body: null,
        htmlUrl: "https://x/92",
        authorLogin: "hermes-bot",
        authorAssociation: "NONE",
      },
    ]);
    const inserted: InsertedTaskRow[] = [];
    const app = mockApp([{ id: 1, cwd: "/tmp/one", hostId: "local" }], inserted);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);
    await vi.advanceTimersByTimeAsync(1);

    expect(inserted.map((r) => r.issueNumber)).toEqual([92]);
    cleanup();
    vi.useRealTimers();
  });

  it("fetches labeled issues for a local project and inserts a ready task row per issue", async () => {
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    mockListLabeledIssues.mockResolvedValue([
      {
        number: 42,
        title: "Fix the thing",
        body: "details",
        htmlUrl: "https://x/42",
        authorAssociation: "OWNER",
      },
    ]);
    const rows = [{ id: 1, cwd: "/tmp/one", hostId: "local" }];
    const inserted: InsertedTaskRow[] = [];
    const app = mockApp(rows, inserted);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    await vi.advanceTimersByTimeAsync(1);

    expect(mockListLabeledIssues).toHaveBeenCalledWith(
      "ghp_token",
      "test-owner",
      "test-repo",
      "mullion-task",
      expect.any(Function),
    );
    expect(inserted).toEqual([
      {
        projectId: 1,
        issueNumber: 42,
        title: "Fix the thing",
        body: "details",
        htmlUrl: "https://x/42",
        status: "ready",
        boardOrder: 0,
        // An ordinary task: only the install's own bot's issues are proposals.
        proposalState: null,
        // #667 — absent from listLabeledIssues' mocked return above, so
        // TaskIssue.dependencyCount is undefined; upsertIssueTask's insert
        // still writes the column explicitly as null (not omitted), see
        // the dedicated test below for the "present" case.
        dependencyCount: null,
        // #701 — same "absent from the mocked TaskIssue, still written
        // explicitly as null" reasoning as dependencyCount above.
        parentIssueNumber: null,
        parentIssueRepo: null,
        subIssueTotal: null,
        subIssueCompleted: null,
      },
    ]);
    cleanup();
    vi.useRealTimers();
  });

  it("#667 — captures dependencyCount on ingest when the issue carries one", async () => {
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    mockListLabeledIssues.mockResolvedValue([
      {
        number: 47,
        title: "Has deps",
        body: null,
        htmlUrl: "https://x/47",
        authorAssociation: "OWNER",
        dependencyCount: 3,
      },
    ]);
    const rows = [{ id: 1, cwd: "/tmp/one", hostId: "local" }];
    const inserted: InsertedTaskRow[] = [];
    const app = mockApp(rows, inserted);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    await vi.advanceTimersByTimeAsync(1);

    expect(inserted).toEqual([expect.objectContaining({ issueNumber: 47, dependencyCount: 3 })]);

    cleanup();
    vi.useRealTimers();
  });

  it("inserts a Manual: true issue as backlog instead of ready", async () => {
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    mockListLabeledIssues.mockResolvedValue([
      {
        number: 43,
        title: "Needs a human first",
        body: "Some spec text.\nManual: true\nMore text.",
        htmlUrl: "https://x/43",
        authorAssociation: "OWNER",
      },
    ]);
    const rows = [{ id: 1, cwd: "/tmp/one", hostId: "local" }];
    const inserted: InsertedTaskRow[] = [];
    const app = mockApp(rows, inserted);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    await vi.advanceTimersByTimeAsync(1);

    expect(inserted).toEqual([expect.objectContaining({ issueNumber: 43, status: "backlog" })]);

    cleanup();
    vi.useRealTimers();
  });

  it("does not treat a body that merely mentions Manual: true in prose as opting out", async () => {
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    mockListLabeledIssues.mockResolvedValue([
      {
        number: 44,
        title: "Discusses the convention",
        body: "Note: this repo uses a Manual: true convention for opt-out, see docs.",
        htmlUrl: "https://x/44",
        authorAssociation: "OWNER",
      },
    ]);
    const rows = [{ id: 1, cwd: "/tmp/one", hostId: "local" }];
    const inserted: InsertedTaskRow[] = [];
    const app = mockApp(rows, inserted);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    await vi.advanceTimersByTimeAsync(1);

    expect(inserted).toEqual([expect.objectContaining({ issueNumber: 44, status: "ready" })]);

    cleanup();
    vi.useRealTimers();
  });

  it("passes a where clause to onConflictDoUpdate so an unchanged issue doesn't churn updatedAt (Hermes review, PR #471)", async () => {
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    mockListLabeledIssues.mockResolvedValue([
      {
        number: 46,
        title: "Fix the thing",
        body: "details",
        htmlUrl: "https://x/46",
        authorAssociation: "OWNER",
      },
    ]);
    const rows = [{ id: 1, cwd: "/tmp/one", hostId: "local" }];
    const inserted: InsertedTaskRow[] = [];
    const conflictConfigs: { set: object; where: unknown }[] = [];
    const app = mockApp(rows, inserted, conflictConfigs);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    await vi.advanceTimersByTimeAsync(1);

    expect(conflictConfigs).toHaveLength(1);
    // The where clause is what makes an unchanged issue a no-op update
    // (verified against real SQLite semantics separately) — this guards
    // against a future refactor silently dropping it and reintroducing
    // the every-poll updatedAt churn.
    expect(conflictConfigs[0].where).toBeDefined();
    expect(conflictConfigs[0].set).not.toHaveProperty("status");
    expect(conflictConfigs[0].set).not.toHaveProperty("boardOrder");

    cleanup();
    vi.useRealTimers();
  });

  it("#667 — a webhook-shaped re-sighting (no dependencyCount) doesn't add it to set/where, so a stored count survives", async () => {
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    // dependencyCount deliberately absent — the shape upsertIssueTask sees
    // from routes/webhooks.ts, which has no issue_dependencies_summary to
    // read.
    mockListLabeledIssues.mockResolvedValue([
      {
        number: 48,
        title: "Fix the thing",
        body: "details",
        htmlUrl: "https://x/48",
        authorAssociation: "OWNER",
      },
    ]);
    const rows = [{ id: 1, cwd: "/tmp/one", hostId: "local" }];
    const inserted: InsertedTaskRow[] = [];
    const conflictConfigs: { set: object; where: unknown }[] = [];
    const app = mockApp(rows, inserted, conflictConfigs);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    await vi.advanceTimersByTimeAsync(1);

    expect(conflictConfigs).toHaveLength(1);
    expect(conflictConfigs[0].set).not.toHaveProperty("dependencyCount");

    cleanup();
    vi.useRealTimers();
  });

  it("skips a project whose repo can't be resolved", async () => {
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    mockResolveRepoRef.mockResolvedValue(null);
    const rows = [{ id: 1, cwd: "/tmp/one", hostId: "local" }];
    const app = mockApp(rows, []);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    await vi.advanceTimersByTimeAsync(1);
    expect(mockListLabeledIssues).not.toHaveBeenCalled();

    cleanup();
    vi.useRealTimers();
  });

  it("isolates a GitHub API error on one project so a sibling still gets polled", async () => {
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    const { GitHubApiError } = await import("../../src/services/github.js");
    mockListLabeledIssues
      .mockRejectedValueOnce(new GitHubApiError("boom", 500))
      .mockResolvedValueOnce([]);
    // Distinct repos: projects sharing a repo only import once (#2233).
    mockResolveRepoRef.mockImplementation(async (_app: unknown, p: { cwd: string }) => ({
      owner: "test-owner",
      repo: p.cwd,
    }));
    const rows = [
      { id: 1, cwd: "/tmp/one", hostId: "local" },
      { id: 2, cwd: "/tmp/two", hostId: "local" },
    ];
    const app = mockApp(rows, []);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    await vi.advanceTimersByTimeAsync(2_001);

    expect(mockListLabeledIssues).toHaveBeenCalledTimes(2);
    expect(app.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 500 }),
      expect.stringContaining("GitHub API error"),
    );

    cleanup();
    vi.useRealTimers();
  });

  describe("unlabel read-back (#490a)", () => {
    const rows = [{ id: 1, cwd: "/tmp/one", hostId: "local" }];

    it("confirms via getIssueState and syncs a ready task that lost its label", async () => {
      mockResolveGitHubToken.mockReturnValue("ghp_token");
      mockListLabeledIssues.mockResolvedValue([]); // issue 100 no longer open+labeled
      mockGetIssueState.mockResolvedValue({ state: "open", labels: [] });
      const app = mockApp(rows, [], [], [], [{ id: 5, issueNumber: 100, status: "ready" }]);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(1);

      expect(mockGetIssueState).toHaveBeenCalledWith("ghp_token", "test-owner", "test-repo", 100);
      expect(mockSyncUnlabeledIssueToLocal).toHaveBeenCalledWith(
        app,
        expect.objectContaining({ id: 5, issueNumber: 100 }),
        { cwd: "/tmp/one", hostId: "local" },
        "GitHub issue lost its tracking label",
      );

      cleanup();
      vi.useRealTimers();
    });

    it("does not act when the confirm check shows the label is still present — sweep's own page cap, not a real removal", async () => {
      mockResolveGitHubToken.mockReturnValue("ghp_token");
      mockListLabeledIssues.mockResolvedValue([]);
      mockGetIssueState.mockResolvedValue({ state: "open", labels: ["mullion-task"] });
      const app = mockApp(rows, [], [], [], [{ id: 6, issueNumber: 101, status: "backlog" }]);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(1);

      expect(mockGetIssueState).toHaveBeenCalled();
      expect(mockSyncUnlabeledIssueToLocal).not.toHaveBeenCalled();

      cleanup();
      vi.useRealTimers();
    });

    // Hermes review, PR #510: without this, a backlog/ready task whose
    // issue is confirmed closed (without ever losing the label) would
    // never leave "ready" at all — disappearedForClose's own
    // canTransition(status,"done") gate never admits backlog/ready, so
    // nothing else in this file would ever settle it. Left alone, it would
    // be re-probed via getIssueState every sweep forever (permanently
    // occupying one of this cap's slots) AND stay eligible for
    // autoClaimReadyTasks() to spawn a real agent on an already-closed
    // issue. syncUnlabeledIssueToLocal's own decision (fail backlog/ready)
    // is exactly right here too, so this case shares that same call.
    it("also syncs a ready task when the confirm check shows the issue is closed (not just genuinely unlabeled), recording the closed-specific reason", async () => {
      mockResolveGitHubToken.mockReturnValue("ghp_token");
      mockListLabeledIssues.mockResolvedValue([]);
      mockGetIssueState.mockResolvedValue({ state: "closed", labels: [] });
      const app = mockApp(rows, [], [], [], [{ id: 7, issueNumber: 102, status: "ready" }]);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(1);

      // Distinct from the genuinely-unlabeled case above — previously both
      // shared one reason string, misreporting a closed issue as a label
      // problem (and making the two indistinguishable to a downstream
      // relabel-resurrection check).
      expect(mockSyncUnlabeledIssueToLocal).toHaveBeenCalledWith(
        app,
        expect.objectContaining({ id: 7, issueNumber: 102 }),
        { cwd: "/tmp/one", hostId: "local" },
        "GitHub issue was closed",
      );

      cleanup();
      vi.useRealTimers();
    });

    it("never checks a claimed/in_progress task for label loss — no GitHub call, no sync", async () => {
      mockResolveGitHubToken.mockReturnValue("ghp_token");
      mockListLabeledIssues.mockResolvedValue([]);
      const app = mockApp(rows, [], [], [], [{ id: 8, issueNumber: 103, status: "claimed" }]);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(1);

      expect(mockGetIssueState).not.toHaveBeenCalled();
      expect(mockSyncUnlabeledIssueToLocal).not.toHaveBeenCalled();

      cleanup();
      vi.useRealTimers();
    });

    it("routes a disappeared reviewing task through close-sync only, not the unlabel path", async () => {
      mockResolveGitHubToken.mockReturnValue("ghp_token");
      mockListLabeledIssues.mockResolvedValue([]);
      const app = mockApp(rows, [], [], [], [{ id: 9, issueNumber: 104, status: "reviewing" }]);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(1);

      expect(mockSyncClosedIssueToLocal).toHaveBeenCalledWith(
        app,
        expect.objectContaining({ id: 9, issueNumber: 104 }),
        { cwd: "/tmp/one", hostId: "local" },
      );
      expect(mockGetIssueState).not.toHaveBeenCalled();
      expect(mockSyncUnlabeledIssueToLocal).not.toHaveBeenCalled();

      cleanup();
      vi.useRealTimers();
    });

    it("each candidate set has its own cap — a backlog/ready flood doesn't starve reviewing's close-sync", async () => {
      mockResolveGitHubToken.mockReturnValue("ghp_token");
      mockListLabeledIssues.mockResolvedValue([]);
      mockGetIssueState.mockResolvedValue({ state: "open", labels: [] });
      const flood = Array.from({ length: 25 }, (_, i) => ({
        id: 100 + i,
        issueNumber: 200 + i,
        status: "ready",
      }));
      const trackedNonTerminal = [...flood, { id: 999, issueNumber: 999, status: "reviewing" }];
      const app = mockApp(rows, [], [], [], trackedNonTerminal);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(1);

      // Capped at MAX_READBACK_CHECKS_PER_SWEEP (20) for the unlabel set,
      // independent of the reviewing task's own close-sync — which still
      // runs, proving the two caps don't share a budget.
      expect(mockGetIssueState).toHaveBeenCalledTimes(20);
      expect(mockSyncClosedIssueToLocal).toHaveBeenCalledWith(
        app,
        expect.objectContaining({ id: 999 }),
        { cwd: "/tmp/one", hostId: "local" },
      );
      expect(app.log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ total: 25, checking: 20 }),
        expect.stringContaining("unlabel-sync"),
      );

      cleanup();
      vi.useRealTimers();
    });
  });

  describe("more than 100 labelled items", () => {
    const rows = [{ id: 1, cwd: "/tmp/one", hostId: "local" }];
    const item = (number: number, extra: object = {}) => ({
      number,
      title: `Issue ${number}`,
      body: `body ${number}`,
      html_url: `https://x/${number}`,
      user: { login: "o" },
      author_association: "OWNER",
      ...extra,
    });

    // The real paged read, over a stubbed fetch.
    async function useRealRead(pages: object[][]) {
      const actual = await vi.importActual<typeof GitHubModule>("../../src/services/github.js");
      mockListLabeledIssues.mockImplementation(actual.listLabeledIssues);
      const fetchMock = vi.fn(async (url: string) => {
        const page = Number(new URL(url).searchParams.get("page"));
        return new Response(JSON.stringify(pages[page - 1] ?? []), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    it("ingests and updates an issue on page 2, and reads none of them back", async () => {
      mockResolveGitHubToken.mockReturnValue("ghp_token");
      // A full first page of pull requests: fullness is measured before they are filtered out.
      const fetchMock = await useRealRead([
        Array.from({ length: 100 }, (_, i) => item(i + 1, { pull_request: {} })),
        [item(101)],
      ]);
      const inserted: InsertedTaskRow[] = [];
      const conflicts: { set: object; where: unknown }[] = [];
      const tracked = [{ id: 5, issueNumber: 101, status: "ready" }];
      const app = mockApp(rows, inserted, conflicts, [], tracked);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(1);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(inserted.map((r) => r.issueNumber)).toEqual([101]);
      expect(conflicts[0].set).toMatchObject({ body: "body 101" });
      expect(mockGetIssueState).not.toHaveBeenCalled();
      cleanup();
    });

    it("logs a read that stops at its page cap and still confirms a missing issue", async () => {
      mockResolveGitHubToken.mockReturnValue("ghp_token");
      const full = Array.from({ length: 100 }, (_, i) => item(i + 1, { pull_request: {} }));
      const fetchMock = await useRealRead(Array.from({ length: 11 }, () => full));
      mockGetIssueState.mockResolvedValue({ state: "open", labels: ["mullion-task"] });
      const app = mockApp(rows, [], [], [], [{ id: 5, issueNumber: 5000, status: "ready" }]);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(1);

      expect(fetchMock).toHaveBeenCalledTimes(10);
      expect(app.log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: 1 }),
        expect.stringContaining("page cap"),
      );
      expect(mockGetIssueState).toHaveBeenCalledTimes(1);
      cleanup();
    });

    it("fails the whole read when a later page fails", async () => {
      mockResolveGitHubToken.mockReturnValue("ghp_token");
      const fetchMock = await useRealRead([]);
      fetchMock.mockImplementation(async (url: string) =>
        url.endsWith("&page=1")
          ? new Response(JSON.stringify(Array.from({ length: 100 }, (_, i) => item(i + 1))))
          : new Response("no", { status: 404 }),
      );
      const inserted: InsertedTaskRow[] = [];
      const app = mockApp(rows, inserted, [], [], [{ id: 5, issueNumber: 101, status: "ready" }]);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(1);

      expect(inserted).toHaveLength(0);
      expect(mockGetIssueState).not.toHaveBeenCalled();
      cleanup();
    });

    it.each(["ready", "reviewing"])(
      "reaches a %s candidate past the read-back cap on the next sweep",
      async (status) => {
        mockResolveGitHubToken.mockReturnValue("ghp_token");
        mockGetIssueState.mockImplementation(async (_t, _o, _r, n: number) => ({
          state: n === 224 ? "closed" : "open",
          labels: ["mullion-task"],
        }));
        const tracked = Array.from({ length: 25 }, (_, i) => ({
          id: 100 + i,
          issueNumber: 200 + i,
          status,
        }));
        const app = mockApp(rows, [], [], [], tracked);
        const settled =
          status === "ready" ? mockSyncUnlabeledIssueToLocal : mockSyncClosedIssueToLocal;
        const reached = () => settled.mock.calls.some((c) => c[1].issueNumber === 224);
        vi.useFakeTimers();
        const cleanup = startTaskWatcher(app);

        await vi.advanceTimersByTimeAsync(1);
        expect(reached()).toBe(false);
        await vi.advanceTimersByTimeAsync(130_000);
        expect(reached()).toBe(true);
        cleanup();
      },
    );
  });

  it("cleanup prevents staggered timers from firing", () => {
    mockResolveGitHubToken.mockReturnValue("ghp_token");
    const rows = [
      { id: 1, cwd: "/tmp/one", hostId: "local" },
      { id: 2, cwd: "/tmp/two", hostId: "local" },
    ];
    const app = mockApp(rows, []);
    vi.useFakeTimers();
    const cleanup = startTaskWatcher(app);

    cleanup();

    vi.advanceTimersByTime(300_000);
    expect(mockListLabeledIssues).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  describe("auto-claim (6.2/#215)", () => {
    it("claims every ready task via task-claim.ts's shared orchestration, auto: true", async () => {
      mockResolveGitHubToken.mockReturnValue(null);
      const readyTasks = [{ id: 10 }, { id: 11 }];
      const app = mockApp([], [], [], readyTasks);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(60_000);

      expect(mockEnqueueTask).toHaveBeenCalledWith(app, 10, {
        auto: true,
        overlapCheckedAt: expect.any(Date),
      });
      expect(mockEnqueueTask).toHaveBeenCalledWith(app, 11, {
        auto: true,
        overlapCheckedAt: expect.any(Date),
      });

      cleanup();
      vi.useRealTimers();
    });

    it("does not auto-claim a task held until a future rate-limit reset (#2940)", async () => {
      mockResolveGitHubToken.mockReturnValue(null);
      vi.useFakeTimers();
      const future = new Date(Date.now() + 60 * 60 * 1000);
      const past = new Date(Date.now() - 60 * 60 * 1000);
      const readyTasks = [
        { id: 70, rateLimitUntil: future },
        { id: 71, rateLimitUntil: null },
        { id: 72, rateLimitUntil: past },
      ];
      const app = mockApp([], [], [], readyTasks);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(60_000);

      expect(mockEnqueueTask).not.toHaveBeenCalledWith(app, 70, {
        auto: true,
        overlapCheckedAt: expect.any(Date),
      });
      expect(mockEnqueueTask).toHaveBeenCalledWith(app, 71, {
        auto: true,
        overlapCheckedAt: expect.any(Date),
      });
      expect(mockEnqueueTask).toHaveBeenCalledWith(app, 72, {
        auto: true,
        overlapCheckedAt: expect.any(Date),
      });

      cleanup();
      vi.useRealTimers();
    });

    it("only selects unarchived ready tasks — an archived one must never be auto-claimed", async () => {
      mockResolveGitHubToken.mockReturnValue(null);
      const app = mockApp([], [], [], [{ id: 12 }]);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(60_000);

      const sqlText = new SQLiteSyncDialect().sqlToQuery(lastReadyTasksWhere as SQL).sql;
      expect(sqlText).toContain('"archived_at" is null');
      expect(sqlText).toContain('"status"');
      expect(mockEnqueueTask).toHaveBeenCalledWith(app, 12, {
        auto: true,
        overlapCheckedAt: expect.any(Date),
      });

      cleanup();
      vi.useRealTimers();
    });

    it("runs even when no GitHub token is configured — a local task needs no GitHub connection", async () => {
      mockResolveGitHubToken.mockReturnValue(null);
      const readyTasks = [{ id: 20 }];
      const app = mockApp([], [], [], readyTasks);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(60_000);

      expect(mockEnqueueTask).toHaveBeenCalledWith(app, 20, {
        auto: true,
        overlapCheckedAt: expect.any(Date),
      });

      cleanup();
      vi.useRealTimers();
    });

    it("skips entirely when settings.taskMaster.autoClaimPaused is true", async () => {
      mockResolveGitHubToken.mockReturnValue(null);
      mockGetStoredSettings.mockReturnValue({
        taskMaster: {
          autoClaimPaused: true,
          enabled: "inherit",
          maxConcurrent: -1,
          budgetMinutes: -1,
          progressCommentMinutes: -1,
        },
      });
      const readyTasks = [{ id: 30 }];
      const app = mockApp([], [], [], readyTasks);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(60_000);

      expect(mockEnqueueTask).not.toHaveBeenCalled();

      cleanup();
      vi.useRealTimers();
    });

    // Task-claim queueing (rate-limit-storm fix) — enqueueTask never
    // returns a "cap" outcome (queueing is unconditional; see
    // task-claim.ts's own doc comment on why manual claim and auto-claim
    // queue in different places). Auto-claim instead paces ITSELF with a
    // local pre-count (`occupied` — both `claimed` and `in_progress`, NOT
    // the same set CONCURRENCY_CAPPED_STATUSES exports now) computed BEFORE
    // trying any candidate, so this replaces the old "cap outcome logs at
    // debug" test with the thing that actually happens at capacity: the
    // sweep skips entirely, without calling enqueueTask even once.
    it("skips the sweep entirely via its own local pre-count once occupied reaches maxConcurrent — no enqueueTask call at all", async () => {
      mockResolveGitHubToken.mockReturnValue(null);
      const readyTasks = [{ id: 40 }];
      // app.config.MULLION_TASK_MAX_CONCURRENT is 2 in this mock app — two
      // already-occupied rows means zero room left.
      const inFlightRows = [{ id: 900 }, { id: 901 }];
      const app = mockApp([], [], [], readyTasks, [], inFlightRows);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(60_000);

      expect(mockEnqueueTask).not.toHaveBeenCalled();
      expect(app.log.debug).toHaveBeenCalledWith(
        expect.objectContaining({ occupied: 2, maxConcurrent: 2 }),
        expect.stringContaining("at capacity"),
      );

      cleanup();
      vi.useRealTimers();
    });

    it("logs an enqueue failure outcome at warn", async () => {
      mockResolveGitHubToken.mockReturnValue(null);
      mockEnqueueTask.mockResolvedValue({ ok: false, reason: "no-seed-channel" });
      const readyTasks = [{ id: 41 }];
      const app = mockApp([], [], [], readyTasks);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(60_000);

      expect(app.log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: 41, reason: "no-seed-channel" }),
        expect.stringContaining("auto-claim"),
      );

      cleanup();
      vi.useRealTimers();
    });

    it("logs an unknown Priority: value at warn", async () => {
      mockResolveGitHubToken.mockReturnValue(null);
      mockEnqueueTask.mockResolvedValue({ ok: true });
      const app = mockApp([], [], [], [{ id: 42, body: "Priority: urgent" }]);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(60_000);

      expect(app.log.warn).toHaveBeenCalledWith(
        { taskId: 42, priority: "urgent" },
        expect.stringContaining("Priority:"),
      );

      cleanup();
      vi.useRealTimers();
    });

    it("isolates an enqueueTask rejection on one task so a sibling still gets attempted", async () => {
      mockResolveGitHubToken.mockReturnValue(null);
      mockEnqueueTask.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce({ ok: true });
      const readyTasks = [{ id: 50 }, { id: 51 }];
      const app = mockApp([], [], [], readyTasks);
      vi.useFakeTimers();
      const cleanup = startTaskWatcher(app);

      await vi.advanceTimersByTimeAsync(60_000);

      expect(mockEnqueueTask).toHaveBeenCalledTimes(2);
      expect(app.log.error).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: 50 }),
        expect.stringContaining("threw unexpectedly"),
      );

      cleanup();
      vi.useRealTimers();
    });
  });
});
