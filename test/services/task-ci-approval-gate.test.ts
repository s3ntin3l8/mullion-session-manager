// ciAllowsAutoApproval (task-ci-approval-gate.ts): auto-approve's CI gate.
//
// Three approved, green tasks sat unapproved for hours because the gate read the
// head's WORKFLOW RUNS, and GitHub had lost a CodeQL / dependency-review run (it
// ended `failure` with its jobs never created, and refuses to retry it). No check
// run was red, so the red-CI return correctly did nothing, and the approval
// returned silently. The gate now cross-checks the CHECK RUNS.
//
// The other direction (#3591): the workflow-run aggregate EXCLUDES a cancelled
// run, so a cancelled required check left it reading `success` — and the gate
// approved a head GitHub's merge gate refuses. Both paths read the check runs
// now: the latest run of every check name must satisfy the merge gate.

import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockResolveGitHubToken, mockGetConfiguredAppId, mockFetchCheckRunsForHead } = vi.hoisted(
  () => ({
    mockResolveGitHubToken: vi.fn(),
    mockGetConfiguredAppId: vi.fn(),
    mockFetchCheckRunsForHead: vi.fn(),
  }),
);

vi.mock("../../src/services/github-integration.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveGitHubToken: mockResolveGitHubToken,
  resolveChecksReadToken: async () => null,
  getConfiguredAppId: mockGetConfiguredAppId,
}));
vi.mock("../../src/services/github.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchCheckRunsForHead: mockFetchCheckRunsForHead,
}));

const { GitHubApiError, GitHubRateLimitError } = await import("../../src/services/github-fetch.js");
const { ciAllowsAutoApproval, resetCiApprovalGateLogsForTests } =
  await import("../../src/services/task-ci-approval-gate.js");
const { resetPrCheckRunsWarningsForTests } = await import("../../src/services/pr-check-runs.js");

const task = { id: 7, projectId: 1, prNumber: 9 } as never;
const repoRef = { owner: "o", repo: "r" };

function appWithLog() {
  const log = { info: vi.fn(), warn: vi.fn() };
  return { app: { log } as never, log };
}

function current(
  status: "success" | "failure" | "in_progress" | null,
  runs: { name: string; conclusion: string | null }[] = [],
  checkRuns?: { ok: true; runs: { name: string; conclusion: string | null }[] },
) {
  return { status, headSha: "sha-head", repoRef, runs, ...(checkRuns ? { checkRuns } : {}) };
}

/** Why the gate held, as it logs it. */
function holdReason(log: { info: ReturnType<typeof vi.fn> }) {
  return (log.info.mock.calls[0]?.[0] as { reason?: string } | undefined)?.reason;
}

const deadRun = [{ name: "CodeQL", conclusion: "failure" }];

describe("ciAllowsAutoApproval", () => {
  beforeEach(() => {
    mockResolveGitHubToken.mockReset().mockResolvedValue("tok");
    mockFetchCheckRunsForHead.mockReset().mockResolvedValue([]);
    mockGetConfiguredAppId.mockReset().mockReturnValue(null);
    resetCiApprovalGateLogsForTests();
    resetPrCheckRunsWarningsForTests();
  });

  it("allows approval when every workflow run is green AND every latest check passes", async () => {
    const { app } = appWithLog();
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "test-node / lint-and-test", conclusion: "success" },
      { name: "analyze / setup", conclusion: "success" },
    ]);

    await expect(ciAllowsAutoApproval(app, task, current("success"))).resolves.toBe(true);
    // #3591 — the aggregate EXCLUDES a cancelled run, so the success path
    // reads the check runs too: GitHub's merge gate reads those, not the
    // workflow-run aggregate.
    expect(mockFetchCheckRunsForHead).toHaveBeenCalledTimes(1);
  });

  it.each(["success", "skipped", "neutral"])(
    "allows approval on the success path when every latest check is %s",
    async (conclusion) => {
      const { app } = appWithLog();
      mockFetchCheckRunsForHead.mockResolvedValue([{ name: "lint-and-test", conclusion }]);

      await expect(ciAllowsAutoApproval(app, task, current("success"))).resolves.toBe(true);
    },
  );

  it("allows the success path when a newer passing run supersedes a cancelled one of the same name", async () => {
    const { app } = appWithLog();
    // GitHub returns the newest run of a name first.
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "lint-and-test", conclusion: "success" },
      { name: "lint-and-test", conclusion: "cancelled" },
    ]);

    await expect(ciAllowsAutoApproval(app, task, current("success"))).resolves.toBe(true);
  });

  it("holds the success path when the latest check run was cancelled", async () => {
    const { app, log } = appWithLog();
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "lint-and-test", conclusion: "cancelled" },
    ]);

    await expect(ciAllowsAutoApproval(app, task, current("success"))).resolves.toBe(false);
    // A cancelled required check needs a CI/CD re-run, not a fix — it gets its
    // own reason so an operator reading the log can tell it from a red check.
    expect(holdReason(log)).toBe("check-run-cancelled");
  });

  it("holds the success path when a latest check run is red", async () => {
    const { app, log } = appWithLog();
    mockFetchCheckRunsForHead.mockResolvedValue([{ name: "lint-and-test", conclusion: "failure" }]);

    await expect(ciAllowsAutoApproval(app, task, current("success"))).resolves.toBe(false);
    expect(holdReason(log)).toBe("check-run-red");
  });

  it("holds the success path while a check run is still running", async () => {
    const { app, log } = appWithLog();
    mockFetchCheckRunsForHead.mockResolvedValue([{ name: "lint-and-test", conclusion: null }]);

    await expect(ciAllowsAutoApproval(app, task, current("success"))).resolves.toBe(false);
    expect(holdReason(log)).toBe("check-run-still-running");
  });

  it("holds the success path when the head has no check runs at all", async () => {
    const { app, log } = appWithLog();

    await expect(ciAllowsAutoApproval(app, task, current("success"))).resolves.toBe(false);
    expect(holdReason(log)).toBe("no-check-runs");
  });

  it("holds the success path when the check-run lookup cannot be answered", async () => {
    const { app, log } = appWithLog();
    mockFetchCheckRunsForHead.mockRejectedValue(new Error("HTTP 502"));

    await expect(ciAllowsAutoApproval(app, task, current("success"))).resolves.toBe(false);
    expect(holdReason(log)).toBe("check-runs-unreadable");
  });

  it("holds the success path when there is no token to read check runs with", async () => {
    const { app, log } = appWithLog();
    mockResolveGitHubToken.mockResolvedValue(null);

    await expect(ciAllowsAutoApproval(app, task, current("success"))).resolves.toBe(false);
    expect(holdReason(log)).toBe("no-token-to-read-check-runs");
    expect(mockFetchCheckRunsForHead).not.toHaveBeenCalled();
  });

  it("reuses the check runs the red-CI return already read, on the success path too", async () => {
    const { app } = appWithLog();
    await expect(
      ciAllowsAutoApproval(
        app,
        task,
        current("success", [], { ok: true, runs: [{ name: "a", conclusion: "success" }] }),
      ),
    ).resolves.toBe(true);
    expect(mockFetchCheckRunsForHead).not.toHaveBeenCalled();
    expect(mockResolveGitHubToken).not.toHaveBeenCalled();
  });

  it("ignores a failed workflow run that no check run reflects (a run GitHub lost), and says so", async () => {
    const { app, log } = appWithLog();
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "test-node / lint-and-test", conclusion: "success" },
      { name: "analyze / setup", conclusion: "success" },
    ]);

    await expect(ciAllowsAutoApproval(app, task, current("failure", deadRun))).resolves.toBe(true);

    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 7, failedRuns: ["CodeQL"] }),
      expect.stringContaining("failed without any failing check run"),
    );
  });

  it.each(["success", "skipped", "neutral", "cancelled"])(
    "requires a passing latest check conclusion (%s) before ignoring a lost workflow run",
    async (conclusion) => {
      const { app, log } = appWithLog();
      mockFetchCheckRunsForHead.mockResolvedValue([{ name: "lint-and-test", conclusion }]);

      await expect(ciAllowsAutoApproval(app, task, current("failure", deadRun))).resolves.toBe(
        conclusion !== "cancelled",
      );
      if (conclusion === "cancelled") {
        expect(holdReason(log)).toBe("check-run-cancelled");
        expect(log.warn).not.toHaveBeenCalled();
      }
    },
  );

  it("holds when a check run is actually red", async () => {
    const { app, log } = appWithLog();
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "test-node / lint-and-test", conclusion: "failure" },
    ]);
    await expect(ciAllowsAutoApproval(app, task, current("failure", deadRun))).resolves.toBe(false);
    expect(holdReason(log)).toBe("check-run-red");
  });

  it("also ignores a lost Dependency Review run, but only the known lost-run workflows", async () => {
    const { app } = appWithLog();
    mockFetchCheckRunsForHead.mockResolvedValue([{ name: "a", conclusion: "success" }]);
    await expect(
      ciAllowsAutoApproval(
        app,
        task,
        current("failure", [
          { name: "CodeQL", conclusion: "failure" },
          { name: "Dependency Review", conclusion: "failure" },
          { name: "CI/CD", conclusion: "success" },
        ]),
      ),
    ).resolves.toBe(true);
  });

  it("holds when any OTHER workflow failed, even with green check runs (a workflow that fails validation creates no check run either)", async () => {
    const { app, log } = appWithLog();
    mockFetchCheckRunsForHead.mockResolvedValue([{ name: "a", conclusion: "success" }]);
    await expect(
      ciAllowsAutoApproval(
        app,
        task,
        current("failure", [
          { name: "CodeQL", conclusion: "failure" },
          { name: "CI/CD", conclusion: "failure" },
        ]),
      ),
    ).resolves.toBe(false);
    expect(holdReason(log)).toBe("failed-workflow-not-known-lost");
    expect(mockFetchCheckRunsForHead).not.toHaveBeenCalled();
  });

  it("uses the check runs the red-CI return already read, without a second lookup", async () => {
    const { app } = appWithLog();
    await expect(
      ciAllowsAutoApproval(
        app,
        task,
        current("failure", deadRun, { ok: true, runs: [{ name: "a", conclusion: "success" }] }),
      ),
    ).resolves.toBe(true);
    expect(mockFetchCheckRunsForHead).not.toHaveBeenCalled();
    expect(mockResolveGitHubToken).not.toHaveBeenCalled();
  });

  it("holds while a check run is still running", async () => {
    const { app, log } = appWithLog();
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "a", conclusion: "success" },
      { name: "b", conclusion: null },
    ]);
    await expect(ciAllowsAutoApproval(app, task, current("failure", deadRun))).resolves.toBe(false);
    expect(holdReason(log)).toBe("check-run-still-running");
  });

  it("holds when the head has no check runs at all (nothing contradicts the failure)", async () => {
    const { app, log } = appWithLog();
    await expect(ciAllowsAutoApproval(app, task, current("failure", deadRun))).resolves.toBe(false);
    expect(holdReason(log)).toBe("no-check-runs");
  });

  it("holds when the status is a failure but no workflow run is red (a neutral run), instead of overriding", async () => {
    const { app, log } = appWithLog();
    mockFetchCheckRunsForHead.mockResolvedValue([{ name: "a", conclusion: "success" }]);
    await expect(
      ciAllowsAutoApproval(app, task, current("failure", [{ name: "x", conclusion: "neutral" }])),
    ).resolves.toBe(false);
    expect(holdReason(log)).toBe("failure-without-a-red-workflow-run");
  });

  it("says the Actions lookup failed, not that there are no workflow runs", async () => {
    const { app, log } = appWithLog();
    await expect(
      ciAllowsAutoApproval(app, task, { ...current(null), runsAnswered: false }),
    ).resolves.toBe(false);
    expect(holdReason(log)).toBe("workflow-runs-lookup-failed");
  });

  it("holds when the check-run lookup cannot be answered, and says that rather than 'not all green'", async () => {
    const { app, log } = appWithLog();
    mockFetchCheckRunsForHead.mockRejectedValue(new Error("HTTP 502"));
    await expect(ciAllowsAutoApproval(app, task, current("failure", deadRun))).resolves.toBe(false);
    expect(holdReason(log)).toBe("check-runs-unreadable");
  });

  it.each([
    ["names the missing grant on a 403 with an App", "1", new GitHubApiError("x", 403), true],
    ["says nothing about a grant without an App", null, new GitHubApiError("x", 403), false],
    ["says nothing about a grant on another error", "1", new GitHubApiError("x", 502), false],
    [
      "says nothing about a grant on a rate limit",
      "1",
      new GitHubRateLimitError("x", 403, 0),
      false,
    ],
  ])("%s", async (_title, appId, err, hinted) => {
    const { app, log } = appWithLog();
    mockGetConfiguredAppId.mockReturnValue(appId);
    mockFetchCheckRunsForHead.mockRejectedValue(err);

    await ciAllowsAutoApproval(app, task, current("success"));

    const message = String(log.warn.mock.calls[0]?.[1]);
    // No mint has failed here, so the missing permission is unknown and all are named.
    expect(message.includes("all of `checks: read`, `statuses: read` and `contents: read`")).toBe(
      hinted,
    );
    expect(message.includes("granted and approved")).toBe(hinted);
  });

  it("holds when there is no token to read check runs with", async () => {
    const { app, log } = appWithLog();
    mockResolveGitHubToken.mockResolvedValue(null);
    await expect(ciAllowsAutoApproval(app, task, current("failure", deadRun))).resolves.toBe(false);
    expect(holdReason(log)).toBe("no-token-to-read-check-runs");
    expect(mockFetchCheckRunsForHead).not.toHaveBeenCalled();
  });

  it("holds without consulting check runs while the workflow runs are still going", async () => {
    const { app } = appWithLog();
    await expect(ciAllowsAutoApproval(app, task, current("in_progress"))).resolves.toBe(false);
    expect(mockFetchCheckRunsForHead).not.toHaveBeenCalled();
  });

  it("reads check runs on a null aggregate, and stays no-workflow-runs when none is cancelled", async () => {
    const { app, log } = appWithLog();
    mockFetchCheckRunsForHead.mockResolvedValue([{ name: "lint-and-test", conclusion: "success" }]);

    // #3609 — a null aggregate is "no signal", not green. Green checks do not
    // approve it, and a red list is not promoted to check-run-red either.
    await expect(ciAllowsAutoApproval(app, task, current(null))).resolves.toBe(false);
    expect(holdReason(log)).toBe("no-workflow-runs");
    expect(mockFetchCheckRunsForHead).toHaveBeenCalledTimes(1);
  });

  it("returns check-run-cancelled on a null aggregate when a latest check was cancelled", async () => {
    const { app, log } = appWithLog();
    mockFetchCheckRunsForHead.mockResolvedValue([
      { name: "CI/CD / test", conclusion: "cancelled" },
    ]);

    await expect(ciAllowsAutoApproval(app, task, current(null))).resolves.toBe(false);
    expect(holdReason(log)).toBe("check-run-cancelled");
  });

  it("stays no-workflow-runs when the null aggregate's check runs cannot be read", async () => {
    const { app, log } = appWithLog();
    mockFetchCheckRunsForHead.mockRejectedValue(new Error("HTTP 502"));

    await expect(ciAllowsAutoApproval(app, task, current(null))).resolves.toBe(false);
    expect(holdReason(log)).toBe("no-workflow-runs");
  });

  it("logs why it is waiting, at most once per task per hour", async () => {
    const { app, log } = appWithLog();

    await ciAllowsAutoApproval(app, task, current("in_progress"));
    await ciAllowsAutoApproval(app, task, current("in_progress"));

    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 7,
        ciStatus: "in_progress",
        reason: "workflow-runs-in-progress",
      }),
      expect.stringContaining("waiting on CI (workflow-runs-in-progress)"),
    );
  });
});
