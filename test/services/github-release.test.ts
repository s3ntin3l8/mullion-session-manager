import { describe, it, expect, vi } from "vitest";
import { GitHubWriteScopeError } from "../../src/services/github-write.js";
import {
  listWorkflows,
  findReleasePleaseWorkflow,
  dispatchWorkflow,
  findReleasePullRequest,
  detectReleaseWorkflow,
  invalidateReleaseWorkflowCache,
} from "../../src/services/github-release.js";
import { GitHubRateLimitError } from "../../src/services/github-fetch.js";
import {
  fetchMock,
  jsonResponse,
  textResponse,
  useGithubWriteFetch,
} from "../helpers/github-write-fetch.js";

describe("github-write service", () => {
  useGithubWriteFetch();

  it("listWorkflows GETs /actions/workflows and maps snake_case fields", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        total_count: 2,
        workflows: [
          { id: 1, name: "CI/CD", path: ".github/workflows/ci-cd.yml" },
          { id: 2, name: "Release Please", path: ".github/workflows/release-please.yml" },
        ],
      }),
    );
    const result = await listWorkflows("tok", "owner", "repo");
    expect(result).toEqual([
      { id: 1, name: "CI/CD", path: ".github/workflows/ci-cd.yml" },
      { id: 2, name: "Release Please", path: ".github/workflows/release-please.yml" },
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/repos/owner/repo/actions/workflows?per_page=100",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("findReleasePleaseWorkflow matches by path basename against known release-please filenames", () => {
    const workflows = [
      { id: 1, name: "CI/CD", path: ".github/workflows/ci-cd.yml" },
      { id: 2, name: "Release Please", path: ".github/workflows/release-please.yml" },
    ];
    expect(findReleasePleaseWorkflow(workflows)).toEqual({
      id: 2,
      name: "Release Please",
      path: ".github/workflows/release-please.yml",
    });
  });

  it("findReleasePleaseWorkflow returns null when no workflow matches a known filename", () => {
    const workflows = [{ id: 1, name: "CI/CD", path: ".github/workflows/ci-cd.yml" }];
    expect(findReleasePleaseWorkflow(workflows)).toBeNull();
  });

  it("findReleasePleaseWorkflow does NOT match the generic release.yml/.yaml filenames", () => {
    // Regression test for the deliberate narrowing documented on
    // RELEASE_WORKFLOW_FILENAMES: release.yml/.yaml are common names for
    // workflows unrelated to release-please (goreleaser, npm publish,
    // semantic-release). Matching them would let the Run button dispatch
    // an arbitrary outward-facing workflow under a "release-please" label.
    const workflows = [
      { id: 1, name: "Release", path: ".github/workflows/release.yml" },
      { id: 2, name: "Release", path: ".github/workflows/release.yaml" },
    ];
    expect(findReleasePleaseWorkflow(workflows)).toBeNull();
  });

  it("dispatchWorkflow POSTs ref to the workflow's dispatches endpoint", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await dispatchWorkflow("tok", "owner", "repo", 2, "main");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/repos/owner/repo/actions/workflows/2/dispatches",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ ref: "main" }),
      }),
    );
  });

  it("dispatchWorkflow maps a 422 (no workflow_dispatch trigger) to a plain GitHubApiError, not a scope error", async () => {
    fetchMock.mockResolvedValue(
      textResponse(422, "Workflow does not have 'workflow_dispatch' trigger"),
    );
    await expect(dispatchWorkflow("tok", "owner", "repo", 2, "main")).rejects.toMatchObject({
      name: "GitHubApiError",
      statusCode: 422,
    });
  });

  it("dispatchWorkflow maps a 403 to GitHubWriteScopeError, same as every REST write", async () => {
    fetchMock.mockResolvedValue(textResponse(403, "Resource not accessible by integration"));
    await expect(dispatchWorkflow("tok", "owner", "repo", 2, "main")).rejects.toBeInstanceOf(
      GitHubWriteScopeError,
    );
  });

  it("findReleasePullRequest GETs open PRs against base and filters to the release-please branch prefix", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, [
        {
          number: 11,
          html_url: "https://github.com/owner/repo/pull/11",
          head: { ref: "some-human-branch" },
          title: "unrelated PR",
        },
        {
          number: 12,
          html_url: "https://github.com/owner/repo/pull/12",
          head: { ref: "release-please--branches--main--components--repo" },
          title: "chore(main): release 0.2.45",
        },
      ]),
    );
    const result = await findReleasePullRequest("tok", "owner", "repo", "main");
    expect(result).toEqual({
      number: 12,
      htmlUrl: "https://github.com/owner/repo/pull/12",
      headRef: "release-please--branches--main--components--repo",
      title: "chore(main): release 0.2.45",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/repos/owner/repo/pulls?state=open&base=main&sort=created&direction=desc",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("findReleasePullRequest returns null when no open PR has a release-please head branch", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, [
        {
          number: 11,
          html_url: "https://github.com/owner/repo/pull/11",
          head: { ref: "some-human-branch" },
          title: "unrelated PR",
        },
      ]),
    );
    expect(await findReleasePullRequest("tok", "owner", "repo", "main")).toBeNull();
  });

  describe("detectReleaseWorkflow", () => {
    it("returns 'found' with the matching workflow", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          workflows: [
            { id: 2, name: "Release Please", path: ".github/workflows/release-please.yml" },
          ],
        }),
      );
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          content: Buffer.from("on:\n  push:\n  workflow_dispatch:\n").toString("base64"),
          encoding: "base64",
        }),
      );
      expect(await detectReleaseWorkflow("tok", "owner", "repo")).toEqual({
        kind: "found",
        workflow: {
          id: 2,
          name: "Release Please",
          path: ".github/workflows/release-please.yml",
          dispatchable: true,
        },
      });
    });

    it("reports dispatchable: false when the workflow has no workflow_dispatch trigger", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          workflows: [
            { id: 2, name: "Release Please", path: ".github/workflows/release-please.yml" },
          ],
        }),
      );
      // A commented-out mention must not count.
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          content: Buffer.from("on:\n  push:\n  # workflow_dispatch:\n").toString("base64"),
          encoding: "base64",
        }),
      );
      expect(await detectReleaseWorkflow("tok", "owner", "repo")).toMatchObject({
        kind: "found",
        workflow: { dispatchable: false },
      });
    });

    it("reports dispatchable: null when the workflow file can't be read", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          workflows: [
            { id: 2, name: "Release Please", path: ".github/workflows/release-please.yml" },
          ],
        }),
      );
      fetchMock.mockResolvedValueOnce(textResponse(404, "Not Found"));
      expect(await detectReleaseWorkflow("tok", "owner", "repo")).toMatchObject({
        kind: "found",
        workflow: { dispatchable: null },
      });
    });

    it("re-reads a non-dispatchable workflow after 5 minutes, not an hour", async () => {
      vi.useFakeTimers();
      try {
        const listing = jsonResponse(200, {
          workflows: [
            { id: 2, name: "Release Please", path: ".github/workflows/release-please.yml" },
          ],
        });
        fetchMock.mockResolvedValueOnce(listing);
        fetchMock.mockResolvedValueOnce(
          jsonResponse(200, {
            content: Buffer.from("on:\n  push:\n").toString("base64"),
            encoding: "base64",
          }),
        );
        await detectReleaseWorkflow("tok", "owner", "repo");
        const calls = fetchMock.mock.calls.length;
        await detectReleaseWorkflow("tok", "owner", "repo");
        expect(fetchMock.mock.calls.length).toBe(calls);

        vi.advanceTimersByTime(6 * 60_000);
        fetchMock.mockResolvedValueOnce(
          jsonResponse(200, {
            workflows: [
              { id: 2, name: "Release Please", path: ".github/workflows/release-please.yml" },
            ],
          }),
        );
        fetchMock.mockResolvedValueOnce(
          jsonResponse(200, {
            content: Buffer.from("on:\n  workflow_dispatch:\n").toString("base64"),
            encoding: "base64",
          }),
        );
        expect(await detectReleaseWorkflow("tok", "owner", "repo")).toMatchObject({
          workflow: { dispatchable: true },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("invalidateReleaseWorkflowCache forces the next detection to re-fetch", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, { workflows: [{ id: 1, name: "CI", path: ".github/workflows/ci.yml" }] }),
      );
      await detectReleaseWorkflow("tok", "owner", "repo");
      const calls = fetchMock.mock.calls.length;
      invalidateReleaseWorkflowCache("owner", "repo");
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, { workflows: [{ id: 1, name: "CI", path: ".github/workflows/ci.yml" }] }),
      );
      await detectReleaseWorkflow("tok", "owner", "repo");
      expect(fetchMock.mock.calls.length).toBeGreaterThan(calls);
    });

    it("returns 'not-configured' when the list succeeds but nothing matches", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          workflows: [{ id: 1, name: "CI/CD", path: ".github/workflows/ci-cd.yml" }],
        }),
      );
      expect(await detectReleaseWorkflow("tok", "owner", "repo")).toEqual({
        kind: "not-configured",
      });
    });

    it("returns 'no-actions-scope' — not a thrown error — when the token can't list workflows", async () => {
      fetchMock.mockResolvedValue(textResponse(403, "Resource not accessible by integration"));
      expect(await detectReleaseWorkflow("tok", "owner", "repo")).toEqual({
        kind: "no-actions-scope",
      });
    });

    // Regression: a rate-limited 429 (or a 403 that's actually a rate limit,
    // classified before the write-scope branch — see githubRequest's own
    // doc comment) must NOT collapse to "no-actions-scope". Doing so is
    // exactly the misdiagnosis #759 exists to prevent, one layer up — a
    // process-wide rate limit the PR poller opened would otherwise make the
    // Release section silently vanish for every project, for a token that
    // actually has every scope it needs.
    it("rethrows a rate limit rather than reporting it as no-actions-scope", async () => {
      fetchMock.mockResolvedValue(textResponse(429, "rate limited", { "retry-after": "30" }));
      await expect(detectReleaseWorkflow("tok", "owner", "repo")).rejects.toBeInstanceOf(
        GitHubRateLimitError,
      );
    });

    it("rethrows a plain 5xx rather than reporting it as no-actions-scope", async () => {
      fetchMock.mockResolvedValue(textResponse(500, "server error"));
      await expect(detectReleaseWorkflow("tok", "owner", "repo")).rejects.toMatchObject({
        name: "GitHubApiError",
        statusCode: 500,
      });
    });

    it("caches a 'found' result — a second call within the TTL makes no new request", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          workflows: [
            { id: 2, name: "Release Please", path: ".github/workflows/release-please.yml" },
          ],
        }),
      );
      await detectReleaseWorkflow("tok", "owner", "repo");
      const callsAfterFirst = fetchMock.mock.calls.length;
      await detectReleaseWorkflow("tok", "owner", "repo");
      expect(fetchMock.mock.calls.length).toBe(callsAfterFirst);
    });

    it("does NOT cache a 'no-actions-scope' result — the very next call retries", async () => {
      fetchMock.mockResolvedValue(textResponse(403, "Resource not accessible by integration"));
      await detectReleaseWorkflow("tok", "owner", "repo");
      const callsAfterFirst = fetchMock.mock.calls.length;
      await detectReleaseWorkflow("tok", "owner", "repo");
      expect(fetchMock.mock.calls.length).toBeGreaterThan(callsAfterFirst);
    });

    // #1033 — release.yml that references googleapis/release-please-action
    // (the actual npm action the github-with-pr workflow runs) must be
    // detected even though its filename isn't in RELEASE_WORKFLOW_FILENAMES.
    // Many real release-please repos name their workflow release.yml rather
    // than release-please.yml, so excluding the content match would hide the
    // Run button for them.
    it("detects a workflow named release.yml whose body uses googleapis/release-please-action (#1033)", async () => {
      const body =
        "name: Release\non:\n  push:\n    branches: [main]\njobs:\n  release:\n    uses: googleapis/release-please-action@v4\n";
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          workflows: [{ id: 7, name: "Release", path: ".github/workflows/release.yml" }],
        }),
      );
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, { content: Buffer.from(body).toString("base64"), encoding: "base64" }),
      );
      expect(await detectReleaseWorkflow("tok", "owner", "repo")).toEqual({
        kind: "found",
        workflow: {
          id: 7,
          name: "Release",
          path: ".github/workflows/release.yml",
          dispatchable: false,
        },
      });
    });

    // #1033 — the org-level reusable-workflow pattern. Any
    // .github/workflows/*.yml whose body references
    // s3ntin3l8/.github/.github/workflows/release-please is a release-please
    // repo, regardless of what the calling file is named (it's commonly
    // ci.yml or build.yml when the org ships one reusable workflow and
    // everyone just calls it).
    it("detects an org-level reusable-workflow call from any workflow filename (#1033)", async () => {
      const body =
        "name: CI\njobs:\n  release:\n    uses: s3ntin3l8/.github/.github/workflows/release-please.yml@main\n";
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          workflows: [{ id: 8, name: "CI", path: ".github/workflows/ci.yml" }],
        }),
      );
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, { content: Buffer.from(body).toString("base64"), encoding: "base64" }),
      );
      expect(await detectReleaseWorkflow("tok", "owner", "repo")).toEqual({
        kind: "found",
        workflow: { id: 8, name: "CI", path: ".github/workflows/ci.yml", dispatchable: false },
      });
    });

    // #1033 — the false-positive-avoidance invariant that justified keeping
    // the filename list narrow in the first place (see RELEASE_WORKFLOW_FILENAMES's
    // own doc comment): a release.yml that doesn't reference release-please
    // (goreleaser, semantic-release, npm publish, …) must still resolve to
    // not-configured, so the Run button never dispatches an arbitrary
    // outward-facing workflow under a label that says "release-please."
    it("still rejects a release.yml that does not reference release-please (#1033)", async () => {
      const body = "name: Release\njobs:\n  ship:\n    runs-on: ubuntu-latest\n";
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          workflows: [{ id: 9, name: "Release", path: ".github/workflows/release.yml" }],
        }),
      );
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, { content: Buffer.from(body).toString("base64"), encoding: "base64" }),
      );
      expect(await detectReleaseWorkflow("tok", "owner", "repo")).toEqual({
        kind: "not-configured",
      });
    });

    it("falls through to 'not-configured' when the contents endpoint 404s on the only workflow (#1033)", async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, {
          workflows: [{ id: 10, name: "Release", path: ".github/workflows/release.yml" }],
        }),
      );
      fetchMock.mockResolvedValueOnce(textResponse(404, "Not Found"));
      expect(await detectReleaseWorkflow("tok", "owner", "repo")).toEqual({
        kind: "not-configured",
      });
    });
  });
});
