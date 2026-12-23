import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import "../helpers/no-github-retry-delay.js";
import { PR_REVIEW_DEFAULTS } from "../helpers/pr-review-defaults.js";
import type { FastifyInstance } from "fastify";
import { buildTestApp, buildTeardownApp } from "../helpers/app.js";

// #744 — release-please detection/run/merge routes. Kept in its own file
// (the same split test/routes/projects-docker.test.ts and
// test/routes/projects-dev-server-detect.test.ts already use) rather than
// growing the already-huge projects.test.ts, and because these routes never
// spawn a PTY session — no node-pty/child_process mocking needed at all,
// same posture as test/routes/ws-github.test.ts.
const { closeDb } = await import("../../src/db/client.js");
const {
  setRepoPRsStatus,
  invalidatePRsCache,
  computePRSummary,
  clearReleasePleaseConfigCacheForTests,
} = await import("../../src/services/github.js");
const { clearReleaseWorkflowCacheForTests, clearReleasePrCacheForTests } =
  await import("../../src/services/github-write.js");
const { resetGitHubRateLimitForTests } = await import("../../src/services/github-fetch.js");
const { projects } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const RELEASE_WORKFLOW = {
  id: 2,
  name: "Release Please",
  path: ".github/workflows/release-please.yml",
};
const DISPATCHABLE_BODY = "on:\n  push:\n  workflow_dispatch:\n";
const UNDISPATCHABLE_BODY = "on:\n  push:\n";
const CI_WORKFLOW = { id: 1, name: "CI/CD", path: ".github/workflows/ci-cd.yml" };
const RELEASE_HEAD_REF = "release-please--branches--main--components--widgets";

function releasePr(
  overrides: Partial<{
    number: number;
    mergeable: boolean | null;
    mergeableState: string;
    merged: boolean;
    state: "open" | "closed";
    draft: boolean;
  }> = {},
) {
  return {
    number: overrides.number ?? 12,
    html_url: `https://github.com/acme/widgets/pull/${overrides.number ?? 12}`,
    node_id: "PR_release",
    draft: overrides.draft ?? false,
    head: { sha: "deadbeef", ref: RELEASE_HEAD_REF },
    base: { ref: "main" },
    title: "chore(main): release 0.2.46",
    state: overrides.state ?? "open",
    merged: overrides.merged ?? false,
    mergeable: overrides.mergeable === undefined ? true : overrides.mergeable,
    mergeable_state: overrides.mergeableState ?? "clean",
  };
}

const tmpDb = path.join(os.tmpdir(), `projects-release-test-${process.pid}.db`);

describe("release-please routes (#744)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    // detectReleaseWorkflow's own 1h cache and getCachedReleasePullRequestStatus's
    // own 60s cache are both process-wide module state — every test in this
    // file reuses "acme/widgets", so a result cached by one test would
    // otherwise silently answer a later, differently-mocked test too.
    clearReleaseWorkflowCacheForTests();
    clearReleasePrCacheForTests();
    // Same reasoning for detectReleasePleaseConfig's own 1h cache
    // (conventionalTitlesWarning) — same "acme/widgets" key reused file-wide.
    clearReleasePleaseConfigCacheForTests();
    // Same reasoning for #759's own rate-limit budget — also process-wide
    // module state, and a test in this file deliberately trips it.
    resetGitHubRateLimitForTests();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();

    // The `integrations` row is a singleton across this file's whole DB —
    // reset it after every test so a connected token doesn't leak into an
    // unrelated "no token" case (same reasoning as
    // test/routes/projects.test.ts's "github" describe block).
    const teardownApp = await buildTeardownApp("projects-release-teardown");
    const { disconnect } = await import("../../src/services/github-integration.js");
    disconnect(teardownApp);
    await teardownApp.close();

    invalidatePRsCache("acme", "widgets");
    clearReleaseWorkflowCacheForTests();
    clearReleasePrCacheForTests();
    clearReleasePleaseConfigCacheForTests();
    resetGitHubRateLimitForTests();
  });

  async function createConnectedProject(
    app: FastifyInstance,
  ): Promise<{ projectId: number; projectCwd: string }> {
    const projectCwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-release-"));
    fs.mkdirSync(path.join(projectCwd, ".git"));
    fs.writeFileSync(
      path.join(projectCwd, ".git", "config"),
      '[remote "origin"]\n\turl = git@github.com:acme/widgets.git\n',
    );
    await app.inject({
      method: "PUT",
      url: "/api/integrations/github/token",
      payload: { token: "ghp_connected" },
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "release-widgets", cwd: projectCwd },
    });
    return { projectId: created.json().id as number, projectCwd };
  }

  // Routes every api.github.com call this describe block's routes can make.
  // `overrides` lets a test replace/add specific endpoints; anything not
  // covered rejects loudly rather than hanging, same convention
  // test/routes/projects.test.ts's own github describe block uses.
  function githubApiRouter(overrides: {
    defaultBranch?: () => Response;
    workflows?: () => Response;
    releasePrs?: () => Response;
    releasePrsAll?: () => Response;
    prDetail?: (number: number) => Response;
    dispatch?: () => Response;
    merge?: () => Response;
    // GET /actions/runs?head_sha= — the release PR head's runs. Defaults to
    // one finished run, so nothing is held and CI has started.
    actionsRuns?: () => Response;
    // POST /actions/runs/:id/approve.
    approve?: (runId: number) => Response;
    // conventionalTitlesWarning's own detectReleasePleaseConfig probe — a
    // repo-root contents listing. Defaults to "no release-please config
    // files present" (a 404), same "nothing there unless overridden"
    // posture as releasePrsAll above, so every existing test in this file
    // that doesn't care about the warning gets a stable false.
    contents?: () => Response;
    // The release workflow file's own body (detectReleaseWorkflow reads it to
    // tell whether `workflow_dispatch:` is declared). Defaults to one that is.
    workflowBody?: () => string;
  }) {
    return vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "https://api.github.com/user") {
        return Promise.resolve(jsonResponse(200, { login: "octocat" }));
      }
      if (url === "https://api.github.com/repos/acme/widgets" && method === "GET") {
        return Promise.resolve(
          (overrides.defaultBranch ?? (() => jsonResponse(200, { default_branch: "main" })))(),
        );
      }
      if (url === "https://api.github.com/repos/acme/widgets/actions/workflows?per_page=100") {
        return Promise.resolve(
          (overrides.workflows ?? (() => jsonResponse(200, { workflows: [RELEASE_WORKFLOW] })))(),
        );
      }
      if (
        url ===
        "https://api.github.com/repos/acme/widgets/pulls?state=open&base=main&sort=created&direction=desc"
      ) {
        return Promise.resolve(
          (overrides.releasePrs ?? (() => jsonResponse(200, [releasePr()])))(),
        );
      }
      // #818 — resolveReleaseMerge's own out-of-band-merge fallback, only
      // ever reached when the state=open lookup above found nothing.
      // Defaults to "nothing there either," matching the pre-#818 behavior
      // of every existing test in this file that doesn't override it.
      if (
        url ===
        "https://api.github.com/repos/acme/widgets/pulls?state=all&base=main&sort=created&direction=desc"
      ) {
        return Promise.resolve((overrides.releasePrsAll ?? (() => jsonResponse(200, [])))());
      }
      const prDetailMatch = url.match(/\/repos\/acme\/widgets\/pulls\/(\d+)$/);
      if (prDetailMatch && method === "GET") {
        const number = Number(prDetailMatch[1]);
        return Promise.resolve(
          (overrides.prDetail ?? ((n: number) => jsonResponse(200, releasePr({ number: n }))))(
            number,
          ),
        );
      }
      if (url === "https://api.github.com/repos/acme/widgets/actions/workflows/2/dispatches") {
        return Promise.resolve(
          (overrides.dispatch ?? (() => new Response(null, { status: 204 })))(),
        );
      }
      if (
        url ===
        "https://api.github.com/repos/acme/widgets/contents/.github/workflows/release-please.yml"
      ) {
        const body = (overrides.workflowBody ?? (() => DISPATCHABLE_BODY))();
        return Promise.resolve(
          jsonResponse(200, { content: Buffer.from(body).toString("base64"), encoding: "base64" }),
        );
      }
      if (url === "https://api.github.com/repos/acme/widgets/contents") {
        return Promise.resolve(
          (overrides.contents ?? (() => new Response("nope", { status: 404 })))(),
        );
      }
      if (
        url ===
        "https://api.github.com/repos/acme/widgets/actions/runs?head_sha=deadbeef&per_page=100"
      ) {
        return Promise.resolve(
          (
            overrides.actionsRuns ??
            (() =>
              jsonResponse(200, {
                total_count: 1,
                workflow_runs: [{ id: 5, status: "completed", conclusion: "success" }],
              }))
          )(),
        );
      }
      const approveMatch = url.match(/\/repos\/acme\/widgets\/actions\/runs\/(\d+)\/approve$/);
      if (approveMatch && method === "POST") {
        return Promise.resolve(
          (overrides.approve ?? (() => jsonResponse(200, {})))(Number(approveMatch[1])),
        );
      }
      if (url === "https://api.github.com/repos/acme/widgets/pulls/12/merge") {
        return Promise.resolve(
          (overrides.merge ?? (() => jsonResponse(200, { merged: true, sha: "merged-sha" })))(),
        );
      }
      return Promise.reject(new Error(`unexpected fetch in test: ${method} ${url}`));
    });
  }

  describe("GET /api/projects/:id/release", () => {
    it("400s for a non-integer project id", async () => {
      const app = await buildTestApp();
      const res = await app.inject({ method: "GET", url: "/api/projects/not-a-number/release" });
      expect(res.statusCode).toBe(400);
    });

    it("404s for an unknown project", async () => {
      const app = await buildTestApp();
      const res = await app.inject({ method: "GET", url: "/api/projects/999999/release" });
      expect(res.statusCode).toBe(404);
    });

    it("204s for a project with no GitHub account connected", async () => {
      const projectCwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-release-no-token-"));
      fs.mkdirSync(path.join(projectCwd, ".git"));
      fs.writeFileSync(
        path.join(projectCwd, ".git", "config"),
        '[remote "origin"]\n\turl = git@github.com:acme/widgets.git\n',
      );
      const app = await buildTestApp();
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, createDir: true, name: "no-token", cwd: projectCwd },
      });
      const res = await app.inject({
        method: "GET",
        url: `/api/projects/${created.json().id}/release`,
      });
      expect(res.statusCode).toBe(204);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns detection: found and the full PR status, including cached ciStatus", async () => {
      fetchMock.mockImplementation(githubApiRouter({}));
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      setRepoPRsStatus("acme", "widgets", {
        prs: [
          {
            number: 12,
            title: "chore(main): release 0.2.46",
            htmlUrl: "https://github.com/acme/widgets/pull/12",
            author: null,
            ...PR_REVIEW_DEFAULTS,
            headSha: "deadbeef",
            headBranch: RELEASE_HEAD_REF,
            baseBranch: "main",
            ciStatus: "success",
            actionsRuns: [],
          },
        ],
        prSummary: computePRSummary([
          {
            number: 12,
            title: "chore(main): release 0.2.46",
            htmlUrl: "https://github.com/acme/widgets/pull/12",
            author: null,
            ...PR_REVIEW_DEFAULTS,
            headSha: "deadbeef",
            headBranch: RELEASE_HEAD_REF,
            baseBranch: "main",
            ciStatus: "success",
            actionsRuns: [],
          },
        ]),
      });

      const res = await app.inject({ method: "GET", url: `/api/projects/${projectId}/release` });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        detection: { kind: "found", workflow: { ...RELEASE_WORKFLOW, dispatchable: true } },
        pr: {
          number: 12,
          htmlUrl: "https://github.com/acme/widgets/pull/12",
          title: "chore(main): release 0.2.46",
          headRef: RELEASE_HEAD_REF,
          headSha: "deadbeef",
          draft: false,
          mergeable: true,
          mergeableState: "clean",
          ciStatus: "success",
          heldRuns: 0,
          noRuns: false,
        },
        // githubApiRouter's own /contents route defaults to a 404 (no
        // release-please config files), so both this test's own probe and
        // the create-time auto-enable sweep's probe see a real negative —
        // `conventionalCommitTitles` never gets turned on and no warning
        // fires. See the dedicated "conventionalTitlesWarning" describe
        // block below for the incident-shaped positive case.
        conventionalTitlesWarning: false,
      });
    });

    it("returns detection: found and pr: null when no release PR is open", async () => {
      fetchMock.mockImplementation(githubApiRouter({ releasePrs: () => jsonResponse(200, []) }));
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({ method: "GET", url: `/api/projects/${projectId}/release` });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        detection: { kind: "found", workflow: { ...RELEASE_WORKFLOW, dispatchable: true } },
        pr: null,
        conventionalTitlesWarning: false,
      });
    });

    it("reports dispatchable: false when the workflow has no workflow_dispatch trigger", async () => {
      fetchMock.mockImplementation(githubApiRouter({ workflowBody: () => UNDISPATCHABLE_BODY }));
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({ method: "GET", url: `/api/projects/${projectId}/release` });
      expect(res.statusCode).toBe(200);
      expect(res.json().detection).toEqual({
        kind: "found",
        workflow: { ...RELEASE_WORKFLOW, dispatchable: false },
      });
    });

    it("returns detection: not-configured when the repo has no release-please workflow", async () => {
      fetchMock.mockImplementation(
        githubApiRouter({ workflows: () => jsonResponse(200, { workflows: [CI_WORKFLOW] }) }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({ method: "GET", url: `/api/projects/${projectId}/release` });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        detection: { kind: "not-configured" },
        pr: null,
        conventionalTitlesWarning: false,
      });
    });

    it("returns detection: no-actions-scope, distinct from not-configured, when the token can't list workflows", async () => {
      fetchMock.mockImplementation(
        githubApiRouter({
          workflows: () => new Response("nope", { status: 403 }),
        }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({ method: "GET", url: `/api/projects/${projectId}/release` });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        detection: { kind: "no-actions-scope" },
        pr: null,
        conventionalTitlesWarning: false,
      });
    });

    // Regression: detectReleaseWorkflow now rethrows a rate limit instead of
    // collapsing it into "no-actions-scope" — this route must in turn
    // degrade to 204 (same posture as GET .../github), not a 500.
    it("204s, does not 500, when workflow detection hits a rate limit", async () => {
      fetchMock.mockImplementation(
        githubApiRouter({
          workflows: () =>
            new Response("rate limited", { status: 429, headers: { "retry-after": "30" } }),
        }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({ method: "GET", url: `/api/projects/${projectId}/release` });
      expect(res.statusCode).toBe(204);
    });

    // The branchdam-mobile incident's own shape: `detection` is
    // "not-configured" (this repo's real workflow file, or an org-level
    // reusable workflow, never matches RELEASE_WORKFLOW_FILENAMES — see that
    // const's own doc comment) AND the repo genuinely has release-please
    // config committed AND `conventionalCommitTitles` is off. The warning
    // must fire regardless of `detection`'s own kind — it's a deliberately
    // independent signal, not a variant of it (ReleaseDetectionResult stays
    // unwidened so the Run button never appears with no real workflow id).
    describe("conventionalTitlesWarning", () => {
      it("is true for the incident shape: not-configured detection, release-please config present, flag off", async () => {
        fetchMock.mockImplementation(
          githubApiRouter({ workflows: () => jsonResponse(200, { workflows: [CI_WORKFLOW] }) }),
        );
        const app = await buildTestApp();
        const { projectId } = await createConnectedProject(app);
        // Explicit human choice, same as an existing project a human already
        // configured before this feature shipped — permanent per
        // conventionalCommitTitlesResolvedAt's own contract.
        await app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}`,
          payload: { conventionalCommitTitles: false },
        });

        // The repo has since adopted release-please — createConnectedProject's
        // own creation call cached "acme/widgets" as a negative under the
        // default 404 contents route above; clear it so this probe reflects
        // the NEW mock, not the stale cached result (same reasoning
        // clearReleaseWorkflowCacheForTests exists for detectReleaseWorkflow).
        clearReleasePleaseConfigCacheForTests();
        fetchMock.mockImplementation(
          githubApiRouter({
            workflows: () => jsonResponse(200, { workflows: [CI_WORKFLOW] }),
            contents: () =>
              jsonResponse(200, [{ name: "release-please-config.json", type: "file" }]),
          }),
        );

        const res = await app.inject({ method: "GET", url: `/api/projects/${projectId}/release` });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({
          detection: { kind: "not-configured" },
          conventionalTitlesWarning: true,
        });
      });

      it("is false, and skips the probe entirely, once the flag is on", async () => {
        fetchMock.mockImplementation(githubApiRouter({}));
        const app = await buildTestApp();
        const { projectId } = await createConnectedProject(app);
        await app.inject({
          method: "PATCH",
          url: `/api/projects/${projectId}`,
          payload: { conventionalCommitTitles: true },
        });

        const contentsSpy = vi.fn(() =>
          jsonResponse(200, [{ name: "release-please-config.json", type: "file" }]),
        );
        clearReleasePleaseConfigCacheForTests();
        fetchMock.mockImplementation(githubApiRouter({ contents: contentsSpy }));

        const res = await app.inject({ method: "GET", url: `/api/projects/${projectId}/release` });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ conventionalTitlesWarning: false });
        expect(contentsSpy).not.toHaveBeenCalled();
      });
    });
  });

  describe("held runs on the release PR", () => {
    const held = {
      total_count: 4,
      workflow_runs: [
        { id: 11, status: "completed", conclusion: "action_required" },
        { id: 12, status: "action_required", conclusion: null },
        { id: 13, status: "completed", conclusion: "success" },
        // A concurrency/environment gate: /approve refuses it, so it is not held.
        { id: 14, status: "waiting", conclusion: null },
      ],
    };

    it("GET reports how many runs are held for approval", async () => {
      fetchMock.mockImplementation(githubApiRouter({ actionsRuns: () => jsonResponse(200, held) }));
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);
      const res = await app.inject({ method: "GET", url: `/api/projects/${projectId}/release` });
      expect(res.json().pr).toMatchObject({ heldRuns: 2, noRuns: false });
    });

    it("GET reports noRuns when GitHub has no run at all for the head", async () => {
      fetchMock.mockImplementation(
        githubApiRouter({
          actionsRuns: () => jsonResponse(200, { total_count: 0, workflow_runs: [] }),
        }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);
      const res = await app.inject({ method: "GET", url: `/api/projects/${projectId}/release` });
      expect(res.json().pr).toMatchObject({ heldRuns: 0, noRuns: true });
    });

    it("GET still returns the PR when the runs read fails", async () => {
      fetchMock.mockImplementation(
        githubApiRouter({ actionsRuns: () => new Response("nope", { status: 403 }) }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);
      const res = await app.inject({ method: "GET", url: `/api/projects/${projectId}/release` });
      expect(res.json().pr).toMatchObject({ number: 12, heldRuns: 0, noRuns: false });
    });

    it("POST approve-runs approves every held run and drops the cached status", async () => {
      const approveSpy = vi.fn(() => jsonResponse(200, {}));
      fetchMock.mockImplementation(
        githubApiRouter({ actionsRuns: () => jsonResponse(200, held), approve: approveSpy }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);
      await app.inject({ method: "GET", url: `/api/projects/${projectId}/release` });

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/approve-runs`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ approved: 2 });
      expect(approveSpy.mock.calls.map((c) => (c as unknown[])[0])).toEqual([11, 12]);

      // The cache was invalidated, so the next read refetches (not a stale count).
      fetchMock.mockImplementation(githubApiRouter({}));
      const after = await app.inject({ method: "GET", url: `/api/projects/${projectId}/release` });
      expect(after.json().pr.heldRuns).toBe(0);
    });

    it("POST approve-runs refuses with no-held-runs when nothing is waiting", async () => {
      fetchMock.mockImplementation(githubApiRouter({}));
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/approve-runs`,
      });
      expect(res.json()).toEqual({ approved: 0, reason: "no-held-runs" });
    });

    it("POST approve-runs refuses with no-release-pr when no release PR is open", async () => {
      fetchMock.mockImplementation(githubApiRouter({ releasePrs: () => jsonResponse(200, []) }));
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/approve-runs`,
      });
      expect(res.json()).toEqual({ approved: 0, reason: "no-release-pr" });
    });

    it("POST approve-runs maps a 403 to reason: forbidden", async () => {
      fetchMock.mockImplementation(
        githubApiRouter({
          actionsRuns: () => jsonResponse(200, held),
          approve: () => new Response("Resource not accessible", { status: 403 }),
        }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/approve-runs`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ approved: 0, reason: "forbidden" });
    });

    it("POST approve-runs reports the partial count when a later run still fails to approve", async () => {
      let calls = 0;
      fetchMock.mockImplementation(
        githubApiRouter({
          actionsRuns: () => jsonResponse(200, held),
          approve: () =>
            ++calls === 1 ? jsonResponse(200, {}) : new Response("boom", { status: 500 }),
        }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/approve-runs`,
      });
      expect(res.json()).toMatchObject({ approved: 1, reason: "approve-failed" });
    });

    it("POST approve-runs says no-held-runs when every run lost the race, and blames a run still held", async () => {
      // All lost: nothing held on the re-read -> not an approval.
      let reads = 0;
      fetchMock.mockImplementation(
        githubApiRouter({
          actionsRuns: () =>
            ++reads === 1
              ? jsonResponse(200, held)
              : jsonResponse(200, { total_count: 1, workflow_runs: [] }),
          approve: () => new Response("not waiting", { status: 403 }),
        }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);
      const url = `/api/projects/${projectId}/release/approve-runs`;
      expect((await app.inject({ method: "POST", url })).json()).toEqual({
        approved: 0,
        reason: "no-held-runs",
      });

      // Run 11 raced (403) but run 12 is still held and fails for real (500):
      // blame the 500, not the token scope.
      clearReleasePrCacheForTests();
      let reads2 = 0;
      fetchMock.mockImplementation(
        githubApiRouter({
          actionsRuns: () =>
            ++reads2 === 1
              ? jsonResponse(200, held)
              : jsonResponse(200, {
                  total_count: 1,
                  workflow_runs: [{ id: 12, status: "action_required", conclusion: null }],
                }),
          approve: (id) =>
            id === 11
              ? new Response("raced", { status: 403 })
              : new Response("boom", { status: 500 }),
        }),
      );
      expect((await app.inject({ method: "POST", url })).json()).toMatchObject({
        approved: 0,
        reason: "approve-failed",
      });
    });

    it("POST approve-runs keeps going past a stale run, and a raced approval is not an error", async () => {
      const approveSpy = vi.fn((runId: number) =>
        runId === 11
          ? new Response("This run is not waiting for approval", { status: 403 })
          : jsonResponse(200, {}),
      );
      let reads = 0;
      fetchMock.mockImplementation(
        githubApiRouter({
          // Held on the first two reads (route + approve loop's source), then
          // nothing is held once the stale run turns out to be approved.
          actionsRuns: () =>
            ++reads === 1
              ? jsonResponse(200, held)
              : jsonResponse(200, { total_count: 1, workflow_runs: [] }),
          approve: approveSpy,
        }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/approve-runs`,
      });
      expect(res.json()).toEqual({ approved: 1 });
      expect(approveSpy.mock.calls.map((c) => (c as unknown[])[0])).toEqual([11, 12]);
    });
  });

  describe("POST /api/projects/:id/release/run", () => {
    it("dispatches the detected workflow against the default branch", async () => {
      const dispatchSpy = vi.fn(() => new Response(null, { status: 204 }));
      fetchMock.mockImplementation(githubApiRouter({ dispatch: dispatchSpy }));
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/run`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ dispatched: true });
      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.github.com/repos/acme/widgets/actions/workflows/2/dispatches",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ ref: "main" }) }),
      );
    });

    it("refuses with reason: no-workflow when the repo isn't a release-please repo", async () => {
      fetchMock.mockImplementation(
        githubApiRouter({ workflows: () => jsonResponse(200, { workflows: [CI_WORKFLOW] }) }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/run`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ dispatched: false, reason: "no-workflow" });
    });

    it("refuses with reason: no-dispatch-trigger on a 422 (workflow has no workflow_dispatch trigger)", async () => {
      fetchMock.mockImplementation(
        githubApiRouter({
          dispatch: () =>
            new Response("Workflow does not have 'workflow_dispatch' trigger", { status: 422 }),
        }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/run`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ dispatched: false, reason: "no-dispatch-trigger" });
    });

    it("drops the cached detection on a 422, so the next read re-checks the workflow file", async () => {
      let body = DISPATCHABLE_BODY;
      fetchMock.mockImplementation(
        githubApiRouter({
          workflowBody: () => body,
          dispatch: () =>
            new Response("Workflow does not have 'workflow_dispatch' trigger", { status: 422 }),
        }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);
      const read = async () =>
        (await app.inject({ method: "GET", url: `/api/projects/${projectId}/release` })).json()
          .detection.workflow.dispatchable;

      expect(await read()).toBe(true);
      body = UNDISPATCHABLE_BODY;
      expect(await read()).toBe(true); // still cached
      await app.inject({ method: "POST", url: `/api/projects/${projectId}/release/run` });
      expect(await read()).toBe(false);
    });

    it("refuses with reason: dispatch-failed on any other dispatch error", async () => {
      fetchMock.mockImplementation(
        githubApiRouter({ dispatch: () => new Response("server error", { status: 500 }) }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/run`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ dispatched: false, reason: "dispatch-failed" });
    });
  });

  describe("POST /api/projects/:id/release/merge", () => {
    it("merges a clean release PR", async () => {
      const mergeSpy = vi.fn(() => jsonResponse(200, { merged: true, sha: "merged-sha" }));
      fetchMock.mockImplementation(githubApiRouter({ merge: mergeSpy }));
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/merge`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ merged: true });
      expect(mergeSpy).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.github.com/repos/acme/widgets/pulls/12/merge",
        expect.objectContaining({
          method: "PUT",
          body: JSON.stringify({
            merge_method: "squash",
            sha: "deadbeef",
            commit_title: "chore(main): release 0.2.46",
          }),
        }),
      );
    });

    // GitHub can report mergeableState: "clean" on a draft PR — it only
    // refuses the merge call itself. Assert the route catches this before
    // ever attempting the merge, rather than surfacing GitHub's 405 as an
    // opaque merge-failed.
    it("refuses with reason: draft and does NOT attempt the merge", async () => {
      const mergeSpy = vi.fn(() => jsonResponse(200, { merged: true, sha: "merged-sha" }));
      fetchMock.mockImplementation(
        githubApiRouter({
          prDetail: (n) => jsonResponse(200, releasePr({ number: n, draft: true })),
          merge: mergeSpy,
        }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/merge`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ merged: false, reason: "draft" });
      expect(mergeSpy).not.toHaveBeenCalled();
    });

    it("refuses with reason: no-release-pr when nothing is open", async () => {
      fetchMock.mockImplementation(githubApiRouter({ releasePrs: () => jsonResponse(200, []) }));
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/merge`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ merged: false, reason: "no-release-pr" });
    });

    // Regression: getDefaultBranch/findReleasePullRequest used to sit
    // OUTSIDE this route's try/catch — a failure there (e.g. a token
    // missing the `metadata` scope GET /repos/{o}/{r} needs) escaped as an
    // uncaught 500 instead of the route's own `{merged:false, reason}`
    // refusal contract every other failure here follows.
    it("returns a merge-failed refusal, not a 500, when resolving the default branch fails", async () => {
      fetchMock.mockImplementation(
        githubApiRouter({ defaultBranch: () => new Response("nope", { status: 403 }) }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/merge`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ merged: false, reason: "merge-failed" });
    });

    // The regression this test guards against: unlike the task-PR
    // merge-on-approve sweep, "behind" here must NOT call
    // updatePullRequestBranch (see the route's own doc comment for why —
    // release-please owns and force-pushes this branch, and updating it
    // would tag a release with a stale CHANGELOG). Asserted as a negative
    // — no PUT .../update-branch call — not just a response-shape check.
    it("refuses with reason: behind and does NOT call update-branch", async () => {
      fetchMock.mockImplementation(
        githubApiRouter({
          prDetail: (n) => jsonResponse(200, releasePr({ number: n, mergeableState: "behind" })),
        }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/merge`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ merged: false, reason: "behind" });
      expect(fetchMock).not.toHaveBeenCalledWith(
        expect.stringContaining("update-branch"),
        expect.anything(),
      );
    });

    it("refuses with reason: unstable and does not merge", async () => {
      fetchMock.mockImplementation(
        githubApiRouter({
          prDetail: (n) => jsonResponse(200, releasePr({ number: n, mergeableState: "unstable" })),
        }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/merge`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ merged: false, reason: "unstable" });
      expect(fetchMock).not.toHaveBeenCalledWith(
        expect.stringContaining("/merge"),
        expect.objectContaining({ method: "PUT" }),
      );
    });

    it("treats an already-merged PR as merged: true, idempotently", async () => {
      fetchMock.mockImplementation(
        githubApiRouter({
          prDetail: (n) =>
            jsonResponse(200, releasePr({ number: n, merged: true, state: "closed" })),
        }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/merge`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ merged: true });
      expect(fetchMock).not.toHaveBeenCalledWith(
        expect.stringContaining("/merge"),
        expect.objectContaining({ method: "PUT" }),
      );
    });

    // #818 Hermes review — a human merging the release PR directly on
    // GitHub, bypassing this route/the autorelease sweep entirely, used to
    // report merged: false, reason: "no-release-pr" forever (the state=open
    // lookup finds nothing once the PR is closed). The fallback lookup
    // below distinguishes this from the ordinary "not generated yet" case.
    it("treats a release PR merged out-of-band (no longer open) as merged: true", async () => {
      fetchMock.mockImplementation(
        githubApiRouter({
          releasePrs: () => jsonResponse(200, []),
          releasePrsAll: () => jsonResponse(200, [releasePr({ number: 12 })]),
          prDetail: (n) =>
            jsonResponse(200, releasePr({ number: n, merged: true, state: "closed" })),
        }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/merge`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ merged: true });
      expect(fetchMock).not.toHaveBeenCalledWith(
        expect.stringContaining("/merge"),
        expect.objectContaining({ method: "PUT" }),
      );
    });

    // Same fallback lookup, but the most recent PR was closed WITHOUT
    // merging (a deliberate "skip this cycle," not a shipped release) — must
    // NOT be treated as merged: true, unlike the out-of-band-merge case
    // above. The underlying commits are still unreleased.
    it("does not treat a release PR closed without merging as merged: true", async () => {
      fetchMock.mockImplementation(
        githubApiRouter({
          releasePrs: () => jsonResponse(200, []),
          releasePrsAll: () => jsonResponse(200, [releasePr({ number: 12 })]),
          prDetail: (n) =>
            jsonResponse(200, releasePr({ number: n, merged: false, state: "closed" })),
        }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release/merge`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ merged: false, reason: "no-release-pr" });
    });
  });

  // Issue #1034 — the release-please auto-enable sweep (maybeAutoEnableConventionalTitles)
  // is one-shot, gated by `conventionalCommitTitlesResolvedAt`. A repo that adopts
  // release-please AFTER first detection never gets re-probed by the sweep; this
  // endpoint forces a fresh probe by passing `ignoreStamp: true`, and returns the
  // new stamp so the client can refetch the project row.
  describe("POST /api/projects/:id/release-please/recheck (issue #1034)", () => {
    it("re-runs detection on a stamped project and updates the timestamp", async () => {
      // The repo has release-please-config.json committed — without this
      // override the default contents route is a 404 (no release-please
      // files), so the re-check would land in detectReleasePleaseConfig's
      // own `null` branch (couldn't tell) and leave the stamp alone. We
      // want to assert the stamp moves forward when detection reaches a
      // definite conclusion.
      fetchMock.mockImplementation(
        githubApiRouter({
          contents: () => jsonResponse(200, [{ name: "release-please-config.json", type: "file" }]),
        }),
      );
      const app = await buildTestApp();
      const { projectId } = await createConnectedProject(app);
      // Plant an EXPLICIT human choice (issue #1034's motivating case): the
      // sweep ran before release-please was adopted and stamped a `false`,
      // and a human also previously PATCHed this. The re-check is what
      // picks up the new repo state.
      const before = new Date("2025-01-01T00:00:00Z");
      app.db
        .update(projects)
        .set({ conventionalCommitTitles: false, conventionalCommitTitlesResolvedAt: before })
        .where(eq(projects.id, projectId))
        .run();

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/release-please/recheck`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.ok).toBe(true);
      expect(typeof body.conventionalCommitTitlesResolvedAt).toBe("string");
      expect(new Date(body.conventionalCommitTitlesResolvedAt).getTime()).toBeGreaterThan(
        before.getTime(),
      );

      const [after] = app.db.select().from(projects).where(eq(projects.id, projectId)).all();
      // Re-check must overwrite the planted false with the positive
      // detection — that's the entire point of the affordance.
      expect(after.conventionalCommitTitles).toBe(true);
    });

    it("404s for an unknown project", async () => {
      const app = await buildTestApp();
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/999999/release-please/recheck`,
      });
      expect(res.statusCode).toBe(404);
    });

    it("400s for a non-integer project id", async () => {
      const app = await buildTestApp();
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/not-a-number/release-please/recheck`,
      });
      expect(res.statusCode).toBe(400);
    });
  });
});
