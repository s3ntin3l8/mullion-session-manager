/**
 * Shared harness for the review-relay route suites (test/routes/review-relay*.test.ts
 * split from one file in #3703): one app per file over a per-file database,
 * the local and remote sessions every suite drives, and the default answers
 * the mocked network/host edges give before each test.
 *
 * What does NOT live here: the `vi.hoisted` mocks object and the `vi.mock(...)`
 * calls. A `vi.mock` factory is hoisted above every import in its file and can
 * only close over bindings that file owns, so each suite keeps its own and
 * passes the mocks in. The request helpers (`post` and friends) stay in each
 * suite too, because test bodies advance their shared `nextAddr` counter.
 *
 * `app`, `sessionId` and `remoteSessionId` are live ESM bindings, assigned in
 * the harness's beforeAll; a suite that imports them reads the current values.
 */
import { vi, beforeAll, afterAll, beforeEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { projects, sessions } from "../../src/db/schema.js";
import { resetRepoRefMemo } from "../../src/routes/review-relay.js";

type Mock = ReturnType<typeof vi.fn>;

/** The mocked edges the harness gives a default answer for. */
export type ReviewRelayMocks = Record<
  | "resolveRepoRefResult"
  | "resolveGitHubToken"
  | "resolveMarkerTokens"
  | "findPullRequestByHead"
  | "getPullRequestByNumber"
  | "getGitStatus"
  | "resolveRepoRoot"
  | "listWorktrees"
  | "requestHermesReview"
  | "requestRelay"
  | "getRelayStatus"
  | "getRunForTarget"
  | "assertReviewerConfigured"
  | "listPullRequestReviews"
  | "listIssueComments"
  | "getIssueState"
  | "getCommitInfo"
  | "listReviewMarkers",
  Mock
>;

export let app: Awaited<ReturnType<typeof buildApp>>;
export let sessionId: number;
export let remoteSessionId: number;

/**
 * Registers the suite's lifecycle. `slug` names the per-file database. Call
 * first inside the suite's describe, so these hooks run before its own.
 */
export function useReviewRelayApp(slug: string, mocks: ReviewRelayMocks): void {
  const tmpDb = path.join(os.tmpdir(), `${slug}-test-${process.pid}.db`);

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    app = await buildApp();
    const [local] = app.db
      .insert(projects)
      .values({ name: "local", cwd: "/tmp/review-local" })
      .returning()
      .all();
    const [remote] = app.db
      .insert(projects)
      .values({ name: "remote", cwd: "/srv/remote", hostId: "some-agent-host" })
      .returning()
      .all();
    [{ id: sessionId }] = app.db
      .insert(sessions)
      .values({ projectId: local.id, command: "bash" })
      .returning()
      .all();
    [{ id: remoteSessionId }] = app.db
      .insert(sessions)
      .values({ projectId: remote.id, command: "bash" })
      .returning()
      .all();
  });

  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // Each test sets what the projects resolve to; a memoized answer from the
    // previous one would outlive it.
    resetRepoRefMemo(app);
    mocks.resolveRepoRefResult.mockResolvedValue({
      ok: true,
      value: { owner: "acme", repo: "widgets" },
    });
    mocks.resolveGitHubToken.mockResolvedValue("ghs_token");
    mocks.resolveMarkerTokens.mockResolvedValue({
      markerToken: "ghs_checks",
      markerReadToken: "ghs_checks",
    });
    mocks.getGitStatus.mockResolvedValue({ branch: "feat/thing" });
    // A live cwd resolves to itself unless a test says it sits inside a repo.
    mocks.resolveRepoRoot.mockImplementation(async (dir: string) => dir);
    mocks.listWorktrees.mockResolvedValue([
      { path: "/tmp/review-local", branch: "main", isMain: true },
      { path: "/tmp/review-local/.wt/feat-x", branch: "feat/x", isMain: false },
    ]);
    mocks.findPullRequestByHead.mockResolvedValue({ number: 42 });
    mocks.getPullRequestByNumber.mockImplementation(async (_t, _o, _r, number: number) => ({
      number,
      headSha: `sha${number}`,
    }));
    mocks.requestHermesReview.mockResolvedValue({
      runId: "run_1",
      status: "queued",
      replayed: false,
    });
    mocks.requestRelay.mockResolvedValue({
      runId: "run_triage",
      status: "queued",
      replayed: false,
    });
    mocks.getRelayStatus.mockResolvedValue({
      provider: "hermes",
      runId: "run_triage",
      kind: "issue",
      status: "completed",
    });
    mocks.getRunForTarget.mockReturnValue(null);
    mocks.assertReviewerConfigured.mockReturnValue("key");
    // The duplicate-review check (#1705) reads the PR's reviews on every
    // dispatch — an empty list is the common case.
    mocks.listPullRequestReviews.mockResolvedValue([]);
    // The reviewed commit comes from the ledger (s3ntin3l8/.github#129): no
    // markers by default, and every commit is old enough that a review's
    // commit_id is trusted — the cases that matter override both.
    mocks.listReviewMarkers.mockResolvedValue([]);
    mocks.getCommitInfo.mockImplementation(
      async (_t: string, _o: string, _r: string, sha: string) => ({
        treeSha: `tree-${sha}`,
        committedAt: "2000-01-01T00:00:00Z",
      }),
    );
    mocks.listIssueComments.mockResolvedValue([]);
    mocks.getIssueState.mockResolvedValue({ state: "open", labels: [], isPullRequest: false });
  });
}
