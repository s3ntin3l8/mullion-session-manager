import { describe, it, expect, vi, beforeEach } from "vitest";
import { ciFailureCause, classifyCiFailure } from "../../src/services/ci-failure-classifier.js";

const { mockGetJobLogs } = vi.hoisted(() => ({ mockGetJobLogs: vi.fn() }));
vi.mock("../../src/services/github.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getJobLogs: mockGetJobLogs,
}));
const { diagnoseRedChecks, CI_LOG_TAIL_LINES } =
  await import("../../src/services/ci-failure-diagnosis.js");

const TIMEOUT_LOG = [
  "2026-12-01T10:00:00.1Z === RUN   TestServer",
  "2026-12-01T10:10:00.1Z panic: test timed out after 10m0s",
  "2026-12-01T10:10:00.2Z FAIL\tgithub.com/acme/branchdam/internal/httpapi\t600.012s",
].join("\n");

describe("classifyCiFailure", () => {
  it("reads a Go test timeout (timestamp-prefixed) as a timeout in its package", () => {
    const c = classifyCiFailure("failure", TIMEOUT_LOG, "test");
    expect(c).toEqual({ kind: "timeout", where: "internal/httpapi" });
    expect(ciFailureCause(c)).toBe("CI timed out in internal/httpapi, likely a flake");
  });

  it("reads a cancelled or timed-out conclusion as a timeout without a log", () => {
    expect(classifyCiFailure("cancelled", null, "lint")).toEqual({
      kind: "timeout",
      where: "lint",
    });
    expect(classifyCiFailure("timed_out", null)).toEqual({ kind: "timeout" });
  });

  it("reads a lost runner or network failure as infrastructure", () => {
    const c = classifyCiFailure("failure", "npm ERR! code ECONNRESET\nnpm ERR! network", "build");
    expect(c).toEqual({ kind: "infrastructure", where: "build" });
    expect(ciFailureCause(c)).toBe("CI hit an infrastructure problem in build, likely a flake");
  });

  it("keeps a real assertion failure a failure, even beside a network line", () => {
    const log = "--- FAIL: TestFoo (0.01s)\n    foo_test.go:12: expected 1, got 2\nECONNRESET";
    expect(classifyCiFailure("failure", log, "test")).toEqual({ kind: "failure" });
    expect(classifyCiFailure("failure", "AssertionError: expected 3 to be 4")).toEqual({
      kind: "failure",
    });
    expect(ciFailureCause({ kind: "failure" })).toBeNull();
  });

  it("treats an unreadable or unrecognised log as a failure", () => {
    expect(classifyCiFailure("failure", null)).toEqual({ kind: "failure" });
    expect(classifyCiFailure("failure", "something odd")).toEqual({ kind: "failure" });
  });
});

describe("diagnoseRedChecks", () => {
  const repo = { owner: "o", repo: "r" };
  const check = (name: string, job: number, conclusion = "failure") => ({
    name,
    conclusion,
    url: `https://github.com/o/r/actions/runs/1/job/${job}`,
  });
  beforeEach(() => mockGetJobLogs.mockReset());

  it("reads the failed job's last 200 log lines and names the timeout", async () => {
    mockGetJobLogs.mockResolvedValue(TIMEOUT_LOG);
    expect(await diagnoseRedChecks("tok", repo, [check("test", 7)])).toEqual({
      kind: "timeout",
      cause: "CI timed out in internal/httpapi, likely a flake",
    });
    expect(mockGetJobLogs).toHaveBeenCalledWith("tok", "o", "r", 7, CI_LOG_TAIL_LINES);
  });

  it("claims a flake only when every check is one", async () => {
    mockGetJobLogs.mockResolvedValueOnce(TIMEOUT_LOG).mockResolvedValueOnce("AssertionError: x");
    expect(await diagnoseRedChecks("tok", repo, [check("a", 1), check("b", 2)])).toBeNull();
  });

  it("is null for a check with no job URL, or an unreadable log", async () => {
    expect(
      await diagnoseRedChecks("tok", repo, [{ name: "codecov", conclusion: "failure" }]),
    ).toBeNull();
    mockGetJobLogs.mockResolvedValue(null);
    expect(await diagnoseRedChecks("tok", repo, [check("a", 1)])).toBeNull();
    expect(await diagnoseRedChecks("tok", repo, [])).toBeNull();
  });

  it("needs no log for a cancelled check", async () => {
    expect(await diagnoseRedChecks("tok", repo, [check("a", 1, "cancelled")])).toEqual({
      kind: "timeout",
      cause: "CI timed out in a, likely a flake",
    });
    expect(mockGetJobLogs).not.toHaveBeenCalled();
  });
});
