import { describe, it, expect, vi, beforeAll, beforeEach, onTestFinished } from "vitest";
import type * as HostGit from "../../src/services/host-git.js";
import type * as GithubIntegration from "../../src/services/github-integration.js";
import type * as GithubWrite from "../../src/services/github-write.js";
import type * as GitStatus from "../../src/services/git-status.js";
import type * as GitRefs from "../../src/services/git-refs.js";
import type * as HermesReview from "../../src/services/hermes-review.js";
import type * as RemoteHostClient from "../../src/services/remote-host-client.js";

// Only the network/host edges are mocked; the route's own session -> project
// -> repo -> PR resolution and error mapping run for real.
const mocks = vi.hoisted(() => ({
  resolveRepoRefResult: vi.fn(),
  resolveGitHubToken: vi.fn(),
  resolveMarkerTokens: vi.fn(),
  findPullRequestByHead: vi.fn(),
  getPullRequestByNumber: vi.fn(),
  getGitStatus: vi.fn(),
  resolveRepoRoot: vi.fn(),
  listWorktrees: vi.fn(),
  requestHermesReview: vi.fn(),
  requestRelay: vi.fn(),
  getRelayStatus: vi.fn(),
  getRunForTarget: vi.fn(),
  assertReviewerConfigured: vi.fn(),
  getHermesReviewStatus: vi.fn(),
  getReviewRunForPr: vi.fn(),
  stopHermesReview: vi.fn(),
  listPullRequestReviews: vi.fn(),
  listIssueComments: vi.fn(),
  getIssueState: vi.fn(),
  completeReviewMarkerCheckRun: vi.fn(),
  getCommitInfo: vi.fn(),
  listReviewMarkers: vi.fn(),
  getRemoteHostClient: vi.fn(),
}));

vi.mock("../../src/services/host-git.js", async (orig) => ({
  ...(await orig<typeof HostGit>()),
  resolveRepoRefResult: mocks.resolveRepoRefResult,
}));
vi.mock("../../src/services/github-integration.js", async (orig) => ({
  ...(await orig<typeof GithubIntegration>()),
  resolveGitHubToken: mocks.resolveGitHubToken,
  resolveMarkerTokens: mocks.resolveMarkerTokens,
}));
vi.mock("../../src/services/github-write.js", async (orig) => ({
  ...(await orig<typeof GithubWrite>()),
  closePullRequest: vi.fn().mockResolvedValue(undefined),
  fetchPullRequestReviewThreads: vi.fn().mockResolvedValue({ threads: [], truncated: false }),
  findPullRequestByHead: mocks.findPullRequestByHead,
  getPullRequestByNumber: mocks.getPullRequestByNumber,
  listPullRequestReviews: mocks.listPullRequestReviews,
  listIssueComments: mocks.listIssueComments,
  getIssueState: mocks.getIssueState,
  completeReviewMarkerCheckRun: mocks.completeReviewMarkerCheckRun,
  getCommitInfo: mocks.getCommitInfo,
  listReviewMarkers: mocks.listReviewMarkers,
}));
vi.mock("../../src/services/git-status.js", async (orig) => ({
  ...(await orig<typeof GitStatus>()),
  getGitStatus: mocks.getGitStatus,
}));
vi.mock("../../src/services/git-refs.js", async (orig) => ({
  ...(await orig<typeof GitRefs>()),
  listWorktrees: mocks.listWorktrees,
  resolveRepoRoot: mocks.resolveRepoRoot,
}));
vi.mock("../../src/services/hermes-review.js", async (orig) => ({
  ...(await orig<typeof HermesReview>()),
  requestHermesReview: mocks.requestHermesReview,
  requestRelay: mocks.requestRelay,
  getRelayStatus: mocks.getRelayStatus,
  getRunForTarget: mocks.getRunForTarget,
  assertReviewerConfigured: mocks.assertReviewerConfigured,
  getHermesReviewStatus: mocks.getHermesReviewStatus,
  getReviewRunForPr: mocks.getReviewRunForPr,
  stopHermesReview: mocks.stopHermesReview,
}));
vi.mock("../../src/services/remote-host-client.js", async (orig) => ({
  ...(await orig<typeof RemoteHostClient>()),
  getRemoteHostClient: mocks.getRemoteHostClient,
}));

import { eq } from "drizzle-orm";
import { projects, sessions, tasks } from "../../src/db/schema.js";
import { repoRefMemoSize } from "../../src/routes/review-relay.js";
import * as hermesClient from "../../src/services/hermes-client.js";
import * as hermesTaskReview from "../../src/services/hermes-task-review.js";
import { applySettingsPatch, getStoredSettings } from "../../src/services/settings.js";
import { processHermesRuns } from "../../src/services/task-reconciler-hermes.js";
import * as githubSync from "../../src/services/task-github-sync.js";
import {
  app,
  remoteSessionId,
  sessionId,
  useReviewRelayApp,
} from "../helpers/review-relay-routes.js";

describe("review-request routes", () => {
  useReviewRelayApp("review-relay-other-repo", mocks);

  // The route is rate-limited per client IP (10/min); a distinct address per
  // request keeps this file's request volume from tripping it unrelatedly —
  // the limit itself is exercised in review-relay.test.ts.
  let nextAddr = 1;
  const post = (
    id: number | string,
    payload?: Record<string, unknown>,
    remoteAddress = `10.1.0.${nextAddr++}`,
  ) =>
    app.inject({
      method: "POST",
      url: `/api/sessions/${id}/review-request`,
      payload,
      remoteAddress,
    });

  describe("adopting a relay review for a parked task", () => {
    let prNumber = 400;
    function taskForPr(overrides: Partial<typeof tasks.$inferInsert> = {}, caller = sessionId) {
      const { projectId } = app.db.select().from(sessions).where(eq(sessions.id, caller)).get()!;
      return app.db
        .insert(tasks)
        .values({
          projectId,
          title: "A task with an inconclusive review",
          status: "reviewing",
          prNumber: prNumber++,
          lastReviewVerdict: "inconclusive",
          reviewRunId: "run_old",
          reviewRunIngestedId: "run_old",
          reviewRunHeadSha: "sha-old",
          needsHumanReason: "review-inconclusive",
          autoReturnCapAnnouncedAt: new Date(0),
          inconclusiveReviewRearmCount: 1,
          ...overrides,
        })
        .returning()
        .get();
    }

    const readTask = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).get();

    it("dispatches findings JSON through Hermes and ingests the adopted run", async () => {
      const task = taskForPr();
      const target = { prNumber: task.prNumber };
      const actual = await vi.importActual<typeof HermesReview>(
        "../../src/services/hermes-review.js",
      );
      mocks.requestHermesReview.mockImplementationOnce(actual.requestHermesReview);
      const { reviewRelay } = getStoredSettings(app.db);
      applySettingsPatch(app, {
        reviewRelay: { apiUrl: "http://localhost:8643", ledgerName: "" },
      });
      const config = vi.spyOn(hermesClient, "resolveHermesConfig").mockReturnValue({
        root: "http://localhost:8643",
        key: "test",
      });
      const health = vi.spyOn(hermesClient, "checkHealth").mockResolvedValue();
      const dispatch = vi.spyOn(hermesClient, "postRun").mockResolvedValue({
        runId: "run_adopted",
        status: "queued",
        replayed: false,
      });
      const poll = vi.spyOn(hermesClient, "getRun").mockResolvedValue({
        status: "completed",
        output: JSON.stringify({ verdict: "approved", summary: "Clean.", findings: [] }),
        shuttingDown: false,
      });
      const publish = vi.spyOn(githubSync, "postReviewFindingsComment").mockResolvedValue("posted");
      try {
        const reply = await post(sessionId, target);
        expect(reply.statusCode).toBe(200);
        expect(reply.json()).toMatchObject({ status: "dispatched", runId: "run_adopted" });
        const input = dispatch.mock.calls[0][1].input;
        expect(input).toContain("reply with ONLY the findings JSON");
        expect(input).toContain("post nothing to GitHub");
        expect(dispatch.mock.calls[0][1].idempotencyKey).toMatch(/-task-[0-9a-f]{16}$/);
        expect(readTask(task.id)).toMatchObject({
          reviewRunId: "run_adopted",
          reviewRunDispatchedAt: expect.any(Date),
          reviewRunHeadSha: `sha${task.prNumber}`,
          reviewRunIngestedId: null,
          needsHumanReason: null,
          autoReturnCapAnnouncedAt: null,
          inconclusiveReviewRearmCount: 1,
        });

        await processHermesRuns(app);
        expect(poll.mock.calls.map(([, id]) => id)).toEqual(["run_adopted"]);
        expect(readTask(task.id)).toMatchObject({
          reviewRunIngestedId: "run_adopted",
          lastReviewVerdict: "approved",
          needsHumanReason: null,
        });
        expect(publish).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ id: task.id }),
          expect.anything(),
          expect.objectContaining({ verdict: "approved", commitId: `sha${task.prNumber}` }),
        );
      } finally {
        config.mockRestore();
        health.mockRestore();
        dispatch.mockRestore();
        poll.mockRestore();
        publish.mockRestore();
        applySettingsPatch(app, { reviewRelay });
      }
    });

    it.each([
      { needsHumanReason: null },
      { status: "failed" },
      { reviewRunId: null, reviewRunIngestedId: null },
    ])("leaves an ineligible task unchanged (%j)", async (overrides) => {
      const task = taskForPr(overrides);
      expect((await post(sessionId, { prNumber: task.prNumber })).statusCode).toBe(200);
      expect(readTask(task.id)).toEqual(task);
    });

    it("matches the repo as well as the PR number", async () => {
      mocks.resolveRepoRefResult.mockImplementation(async (_app, project: { cwd: string }) => ({
        ok: true,
        value: { owner: "acme", repo: project.cwd === "/srv/remote" ? "sibling" : "widgets" },
      }));
      const task = taskForPr({}, remoteSessionId);
      expect((await post(sessionId, { prNumber: task.prNumber })).statusCode).toBe(200);
      expect(readTask(task.id)).toEqual(task);
      expect(
        (await post(sessionId, { prNumber: task.prNumber, repo: "ACME/SIBLING" })).statusCode,
      ).toBe(200);
      expect(readTask(task.id)?.reviewRunId).toBe("run_1");
    });

    it.each([
      {
        action: "re-review",
        expected: {
          status: "reviewing",
          reviewRunId: null,
          reviewRunIngestedId: null,
          inconclusiveReviewRearmCount: 2,
        },
      },
      {
        action: "give-up",
        expected: {
          status: "failed",
          reviewRunId: "run_old",
          reviewRunIngestedId: "run_old",
        },
      },
    ])(
      "preserves a concurrent $action, stops the orphaned run and returns it normally",
      async ({ action, expected }) => {
        const stop = vi
          .spyOn(hermesTaskReview, "stopHermesRunQuietly")
          .mockImplementation(() => {});
        onTestFinished(() => void stop.mockRestore());
        const task = taskForPr();
        mocks.requestHermesReview.mockImplementationOnce(async () => {
          const reply = await app.inject({
            method: "POST",
            url: `/api/tasks/${task.id}/${action}`,
            payload: {},
          });
          expect(reply.statusCode).toBe(200);
          return { runId: "run_relay_loser", status: "queued", replayed: false };
        });
        const reply = await post(sessionId, { prNumber: task.prNumber });
        expect(reply.statusCode).toBe(200);
        expect(reply.json()).toMatchObject({ status: "dispatched", runId: "run_relay_loser" });
        expect(readTask(task.id)).toMatchObject(expected);
        expect(stop.mock.calls.map(([, runId]) => runId)).toContain("run_relay_loser");
      },
    );

    it("keeps the first adopted handle when two dispatches succeed", async () => {
      const task = taskForPr();
      const payload = { prNumber: task.prNumber };
      mocks.requestHermesReview.mockImplementationOnce(async () => {
        expect((await post(sessionId, payload)).statusCode).toBe(200);
        return { runId: "run_second", status: "queued", replayed: false };
      });
      const reply = await post(sessionId, payload);
      expect(reply.statusCode).toBe(200);
      expect(reply.json().runId).toBe("run_second");
      expect(readTask(task.id)?.reviewRunId).toBe("run_1");
    });

    it("returns the relay success when storing the adopted run fails", async () => {
      const task = taskForPr();
      const update = vi.spyOn(app.db, "update").mockImplementationOnce(() => {
        throw new Error("task write failed");
      });
      try {
        const reply = await post(sessionId, { prNumber: task.prNumber });
        expect(reply.statusCode).toBe(200);
        expect(reply.json().runId).toBe("run_1");
        expect(readTask(task.id)).toEqual(task);
      } finally {
        update.mockRestore();
      }
    });
  });

  // The triage half of the relay (issue #1629) — its own routes, its own
  // target kind, the same scoping rules.
  const triagePost = (
    id: number | string,
    payload?: Record<string, unknown>,
    remoteAddress = `10.4.0.${nextAddr++}`,
  ) =>
    app.inject({
      method: "POST",
      url: `/api/sessions/${id}/triage-request`,
      payload,
      remoteAddress,
    });
  const triageGet = (id: number | string, query: string, remoteAddress = `10.5.0.${nextAddr++}`) =>
    app.inject({
      method: "GET",
      url: `/api/sessions/${id}/triage-request${query}`,
      remoteAddress,
    });

  // A session in one project that also works in a sibling repo names it with
  // `repo`; the server honours that only for a repo registered as a project.
  describe("a repo other than the session's project's", () => {
    let siblingSessionId: number;
    let taskSessionId: number;

    beforeAll(() => {
      const [sibling] = app.db
        .insert(projects)
        .values({ name: "sibling", cwd: "/tmp/review-sibling" })
        .returning()
        .all();
      void sibling;
      const [taskProj] = app.db
        .insert(projects)
        .values({ name: "tm-foreign", cwd: "/tmp/review-tm-foreign" })
        .returning()
        .all();
      [{ id: taskSessionId }] = app.db
        .insert(sessions)
        .values({ projectId: taskProj.id, command: "bash" })
        .returning()
        .all();
      app.db
        .insert(tasks)
        .values({
          projectId: taskProj.id,
          title: "a task",
          sessionId: taskSessionId,
          status: "in_progress",
          prNumber: 77,
        })
        .run();
      siblingSessionId = sessionId;
    });

    beforeEach(() => {
      mocks.resolveRepoRefResult.mockImplementation(async (_app, project: { cwd: string }) => ({
        ok: true,
        value:
          project.cwd === "/tmp/review-sibling"
            ? { owner: "acme", repo: ".github" }
            : { owner: "acme", repo: "widgets" },
      }));
    });

    const get = (id: number, query: string) =>
      app.inject({
        method: "GET",
        url: `/api/sessions/${id}/review-request${query}`,
        remoteAddress: `10.6.0.${nextAddr++}`,
      });

    it("reviews the named PR in the registered repo, with that repo's token", async () => {
      const res = await post(siblingSessionId, { repo: "acme/.github", prNumber: 7 });
      expect(res.statusCode).toBe(200);
      expect(res.json().repo).toBe("acme/.github");
      expect(mocks.resolveGitHubToken).toHaveBeenCalledWith(
        expect.anything(),
        { owner: "acme", repo: ".github" },
        "read",
      );
      expect(mocks.getPullRequestByNumber).toHaveBeenCalledWith("ghs_token", "acme", ".github", 7);
      expect(mocks.findPullRequestByHead).not.toHaveBeenCalled();
      expect(mocks.requestHermesReview).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ owner: "acme", repo: ".github", prNumber: 7 }),
      );
    });

    it("matches the repo case-insensitively and uses the registered spelling", async () => {
      const res = await post(siblingSessionId, { repo: "ACME/.GitHub", prNumber: 7 });
      expect(res.statusCode).toBe(200);
      expect(res.json().repo).toBe("acme/.github");
    });

    it("finds the PR by the branch the caller names", async () => {
      const res = await post(siblingSessionId, { repo: "acme/.github", branch: "feat/ci" });
      expect(res.statusCode).toBe(200);
      expect(mocks.findPullRequestByHead).toHaveBeenCalledWith(
        "ghs_token",
        "acme",
        ".github",
        "acme:feat/ci",
      );
      // The session's own branch says nothing about another repo.
      expect(mocks.getGitStatus).not.toHaveBeenCalled();
    });

    it("400s when it names neither a PR nor a branch", async () => {
      const res = await post(siblingSessionId, { repo: "acme/.github" });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toContain("pass prNumber or branch");
      expect(mocks.getPullRequestByNumber).not.toHaveBeenCalled();
      expect(mocks.requestHermesReview).not.toHaveBeenCalled();
    });

    it("403s a repo that is not a registered project, before any GitHub call", async () => {
      const res = await post(siblingSessionId, { repo: "evil/other", prNumber: 7 });
      expect(res.statusCode).toBe(403);
      expect(res.json().message).toContain("not a repository registered");
      expect(mocks.resolveGitHubToken).not.toHaveBeenCalled();
      expect(mocks.requestHermesReview).not.toHaveBeenCalled();
    });

    it("503s, not 403s, when a registered project's host is unreachable and nothing matched", async () => {
      // The unreachable project might be the very repo asked for. A 403 would
      // read as "not registered" and make the CLI retry against the session's
      // own project - reviewing the wrong repository's PR.
      mocks.resolveRepoRefResult.mockImplementation(async (_app, project: { cwd: string }) =>
        project.cwd === "/tmp/review-sibling"
          ? { ok: false, reason: "unreachable", detail: "down" }
          : { ok: true, value: { owner: "acme", repo: "widgets" } },
      );
      const res = await post(siblingSessionId, { repo: "acme/.github", prNumber: 7 });
      expect(res.statusCode).toBe(503);
      expect(res.json().message).toContain("unreachable");
      expect(mocks.requestHermesReview).not.toHaveBeenCalled();
    });

    it("still resolves a registered repo when ANOTHER project's host is unreachable", async () => {
      mocks.resolveRepoRefResult.mockImplementation(async (_app, project: { cwd: string }) => {
        if (project.cwd === "/tmp/review-sibling") {
          return { ok: true, value: { owner: "acme", repo: ".github" } };
        }
        if (project.cwd === "/tmp/review-tm-foreign") {
          return { ok: false, reason: "unreachable", detail: "down" };
        }
        return { ok: true, value: { owner: "acme", repo: "widgets" } };
      });
      const res = await post(siblingSessionId, { repo: "acme/.github", prNumber: 7 });
      expect(res.statusCode).toBe(200);
    });

    it("keeps an agent build too old for the repo-ref route as a plain 403", async () => {
      mocks.resolveRepoRefResult.mockImplementation(async (_app, project: { cwd: string }) =>
        project.cwd === "/tmp/review-sibling"
          ? { ok: false, reason: "unsupported" }
          : { ok: true, value: { owner: "acme", repo: "widgets" } },
      );
      const res = await post(siblingSessionId, { repo: "acme/.github", prNumber: 7 });
      expect(res.statusCode).toBe(403);
    });

    describe("the other projects' repo refs are memoized", () => {
      const siblingLookups = () =>
        mocks.resolveRepoRefResult.mock.calls.filter(
          ([, project]) => (project as { cwd: string }).cwd === "/tmp/review-sibling",
        ).length;

      it("looks each other project up once across requests", async () => {
        expect(
          (await post(siblingSessionId, { repo: "acme/.github", prNumber: 7 })).statusCode,
        ).toBe(200);
        expect(siblingLookups()).toBe(1);
        expect(
          (await post(siblingSessionId, { repo: "acme/.github", prNumber: 8 })).statusCode,
        ).toBe(200);
        expect(siblingLookups()).toBe(1);
      });

      it("looks again once the entry is past its TTL", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          await post(siblingSessionId, { repo: "acme/.github", prNumber: 7 });
          vi.setSystemTime(Date.now() + 61_000);
          await post(siblingSessionId, { repo: "acme/.github", prNumber: 8 });
          expect(siblingLookups()).toBe(2);
        } finally {
          vi.useRealTimers();
        }
      });

      it("never keeps an unreachable answer: the next request asks again", async () => {
        let up = false;
        mocks.resolveRepoRefResult.mockImplementation(async (_app, project: { cwd: string }) => {
          if (project.cwd !== "/tmp/review-sibling") {
            return { ok: true, value: { owner: "acme", repo: "widgets" } };
          }
          return up
            ? { ok: true, value: { owner: "acme", repo: ".github" } }
            : { ok: false, reason: "unreachable", detail: "down" };
        });
        expect(
          (await post(siblingSessionId, { repo: "acme/.github", prNumber: 7 })).statusCode,
        ).toBe(503);
        up = true;
        expect(
          (await post(siblingSessionId, { repo: "acme/.github", prNumber: 7 })).statusCode,
        ).toBe(200);
      });

      it("prunes entries past their TTL, including those of projects that no longer exist", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          const [gone] = app.db
            .insert(projects)
            .values({ name: "short-lived", cwd: "/tmp/review-short-lived" })
            .returning()
            .all();
          await post(siblingSessionId, { repo: "acme/.github", prNumber: 7 });
          const withGone = repoRefMemoSize(app);
          app.db.delete(projects).where(eq(projects.id, gone.id)).run();
          vi.setSystemTime(Date.now() + 61_000);
          await post(siblingSessionId, { repo: "acme/.github", prNumber: 8 });
          // The deleted project's entry went; the live ones were re-read.
          expect(repoRefMemoSize(app)).toBe(withGone - 1);
        } finally {
          vi.useRealTimers();
        }
      });

      it("drops the entry when the project's cwd changes", async () => {
        await post(siblingSessionId, { repo: "acme/.github", prNumber: 7 });
        app.db
          .update(projects)
          .set({ cwd: "/tmp/review-sibling-moved" })
          .where(eq(projects.name, "sibling"))
          .run();
        try {
          await post(siblingSessionId, { repo: "acme/.github", prNumber: 8 });
          const movedLookups = mocks.resolveRepoRefResult.mock.calls.filter(
            ([, project]) => (project as { cwd: string }).cwd === "/tmp/review-sibling-moved",
          ).length;
          expect(movedLookups).toBe(1);
        } finally {
          app.db
            .update(projects)
            .set({ cwd: "/tmp/review-sibling" })
            .where(eq(projects.name, "sibling"))
            .run();
        }
      });
    });

    it("treats naming the project's own repo as no override", async () => {
      const res = await post(siblingSessionId, { repo: "acme/widgets" });
      expect(res.statusCode).toBe(200);
      expect(res.json().repo).toBe("acme/widgets");
      // Not foreign, so the session's own branch is still the fallback.
      expect(mocks.getGitStatus).toHaveBeenCalled();
    });

    it("prefers the branch the caller reports over the session's launch branch", async () => {
      const res = await post(siblingSessionId, { branch: "feat/elsewhere" });
      expect(res.statusCode).toBe(200);
      expect(mocks.findPullRequestByHead).toHaveBeenCalledWith(
        "ghs_token",
        "acme",
        "widgets",
        "acme:feat/elsewhere",
      );
      expect(mocks.getGitStatus).not.toHaveBeenCalled();
    });

    it("rejects a malformed repo at the schema", async () => {
      expect((await post(siblingSessionId, { repo: "not a repo" })).statusCode).toBe(400);
      expect((await post(siblingSessionId, { repo: "a/b/c", prNumber: 1 })).statusCode).toBe(400);
    });

    describe("with an active Task Master task", () => {
      it("answers 409 before any GitHub lookup when the repo is the project's own and no PR is named", async () => {
        // The CLI always sends the repo it infers, so this is the common case:
        // the refusal must not wait on (and be replaced by) a failing lookup.
        mocks.findPullRequestByHead.mockResolvedValue(null);
        const res = await post(taskSessionId, { repo: "acme/widgets", branch: "feat/x" });
        expect(res.statusCode).toBe(409);
        expect(res.json().message).toContain("active Task Master task");
        expect(mocks.resolveGitHubToken).not.toHaveBeenCalled();
        expect(mocks.findPullRequestByHead).not.toHaveBeenCalled();
      });

      it("still refuses the task's own PR in the project's own repo", async () => {
        const res = await post(taskSessionId, { repo: "acme/widgets", prNumber: 77 });
        expect(res.statusCode).toBe(409);
        expect(res.json().message).toContain("active Task Master task");
        expect(mocks.requestHermesReview).not.toHaveBeenCalled();
      });

      it("does not mistake the same number in another repo for the task's PR", async () => {
        const res = await post(taskSessionId, { repo: "acme/.github", prNumber: 77 });
        expect(res.statusCode).toBe(200);
        expect(mocks.requestHermesReview).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ repo: ".github", prNumber: 77 }),
        );
      });
    });

    describe("status", () => {
      beforeEach(() => {
        mocks.getHermesReviewStatus.mockResolvedValue({
          provider: "hermes",
          runId: "run_1",
          status: "running",
        });
        mocks.getReviewRunForPr.mockReturnValue(null);
      });

      it("reads the run for the named repo's PR", async () => {
        const res = await get(siblingSessionId, "?repo=acme/.github&prNumber=7");
        expect(res.statusCode).toBe(200);
        expect(mocks.getHermesReviewStatus).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ owner: "acme", repo: ".github", prNumber: 7 }),
        );
      });

      it("403s an unregistered repo", async () => {
        const res = await get(siblingSessionId, "?repo=evil/other&prNumber=7");
        expect(res.statusCode).toBe(403);
        expect(mocks.getHermesReviewStatus).not.toHaveBeenCalled();
      });
    });

    describe("triage", () => {
      it("triages an issue in the registered repo", async () => {
        const res = await triagePost(siblingSessionId, { issueNumber: 5, repo: "acme/.github" });
        expect(res.statusCode).toBe(200);
        expect(res.json().repo).toBe("acme/.github");
        expect(mocks.getIssueState).toHaveBeenCalledWith("ghs_token", "acme", ".github", 5);
        expect(mocks.requestRelay).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ kind: "issue", owner: "acme", repo: ".github", number: 5 }),
        );
      });

      it("403s an unregistered repo", async () => {
        const res = await triagePost(siblingSessionId, { issueNumber: 5, repo: "evil/other" });
        expect(res.statusCode).toBe(403);
        expect(mocks.requestRelay).not.toHaveBeenCalled();
      });

      it("reads the status for the named repo", async () => {
        const res = await triageGet(siblingSessionId, "?issueNumber=5&repo=acme/.github");
        expect(res.statusCode).toBe(200);
        expect(mocks.getRelayStatus).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ kind: "issue", owner: "acme", repo: ".github", number: 5 }),
        );
      });
    });
  });
});
