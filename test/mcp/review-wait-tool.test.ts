import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TOOLS, WAIT_DEFAULT_SECONDS, toolDescription } from "../../src/mcp/tools.mjs";
import {
  REVIEW_WAIT_LONG_DEFAULT_SECONDS,
  REVIEW_WAIT_NEXT_NOTE,
  REVIEW_WAIT_NOTE,
} from "../../src/cli/review-protocol.mjs";

type HostTool = {
  name: string;
  description: string;
  descriptionFor?: (host: string | undefined) => string;
  handler(args: unknown, client: unknown, ctx?: unknown): Promise<string>;
};
const tool = (name: string) => (TOOLS as unknown as HostTool[]).find((t) => t.name === name)!;

// The waits cap a timeout below MCP_TOOL_TIMEOUT when the env carries one;
// blank it so this suite's defaults do not depend on the CLI running it.
beforeEach(() => {
  vi.stubEnv("MCP_TOOL_TIMEOUT", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("wait_for_review / request_review (review relay)", () => {
  it("waits 1500s by default on claude-code and 50s elsewhere, passing the signal", async () => {
    const signal = new AbortController().signal;
    const waitForReview = vi.fn().mockResolvedValue({ state: "landed", verdict: "APPROVED" });
    const out = await tool("wait_for_review").handler(
      { run_id: "run_1" },
      { waitForReview },
      { host: "claude-code", signal },
    );
    expect(JSON.parse(out)).toEqual({ state: "landed", verdict: "APPROVED" });
    expect(waitForReview).toHaveBeenLastCalledWith({
      runId: "run_1",
      prNumber: undefined,
      repo: undefined,
      branch: undefined,
      timeoutMs: REVIEW_WAIT_LONG_DEFAULT_SECONDS * 1000,
      signal,
    });
    await tool("wait_for_review").handler(
      { pr_number: 7, repo: "acme/widgets", branch: "b" },
      { waitForReview },
      { host: "codex" },
    );
    expect(waitForReview).toHaveBeenLastCalledWith(
      expect.objectContaining({
        runId: undefined,
        prNumber: 7,
        repo: "acme/widgets",
        branch: "b",
        timeoutMs: WAIT_DEFAULT_SECONDS * 1000,
      }),
    );
  });

  it("stays under the client's per-call cap, which its description says it may", async () => {
    vi.stubEnv("MCP_TOOL_TIMEOUT", "120000");
    const waitForReview = vi.fn().mockResolvedValue({ state: "pending" });
    await tool("wait_for_review").handler({}, { waitForReview }, { host: "claude-code" });
    expect(waitForReview).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 115_000 }));
    expect(toolDescription(tool("wait_for_review"), "claude-code")).toContain("MCP_TOOL_TIMEOUT");
  });

  it("rejects an empty run_id locally", async () => {
    const waitForReview = vi.fn();
    await expect(
      tool("wait_for_review").handler({ run_id: "" }, { waitForReview }, {}),
    ).rejects.toThrow(/run_id/);
    expect(waitForReview).not.toHaveBeenCalled();
  });

  it("describes its long default on claude-code and the re-call rule elsewhere", () => {
    const t = tool("wait_for_review");
    const long = toolDescription(t, "claude-code");
    expect(long).toContain(`${REVIEW_WAIT_LONG_DEFAULT_SECONDS}s`);
    expect(long).toContain(REVIEW_WAIT_NOTE);
    const short = toolDescription(t, "codex");
    expect(short).toContain(`${WAIT_DEFAULT_SECONDS}s`);
    expect(short).not.toContain("background");
  });

  it("request_review points claude-code at wait_for_review, others at review_status", () => {
    const t = tool("request_review");
    expect(toolDescription(t, "claude-code")).toContain(REVIEW_WAIT_NEXT_NOTE);
    for (const host of ["codex", undefined]) {
      const d = toolDescription(t, host);
      expect(d).not.toContain("wait_for_review");
      expect(d).toContain("check review_status once");
    }
    expect(t.description).toBe(toolDescription(t, undefined));
  });
});
