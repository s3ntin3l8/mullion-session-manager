import { describe, it, expect } from "vitest";
import {
  buildReviewPrompt,
  parseReviewFindings,
  renderReviewFindingsMarkdown,
} from "../../src/services/task-prompt.js";
import { severityPrefix } from "../../src/services/task-review-kind.js";

const review = (...findings: Record<string, unknown>[]) =>
  parseReviewFindings(
    JSON.stringify({
      verdict: "approved",
      summary: "s",
      findings: findings.map((f) => ({ path: "a.ts", line: 1, body: "b", ...f })),
    }),
  );

describe("finding kind", () => {
  it.each(["defect", "test", "docs", "nit"])("parses %s", (kind) => {
    expect(review({ severity: "warning", kind }).findings[0]!.kind).toBe(kind);
  });

  it.each([undefined, "Defect", "bug", 3])("reads %j as null, which changes nothing", (kind) => {
    const parsed = review({ severity: "suggestion", kind });
    expect(parsed.findings[0]!.kind).toBeNull();
    expect(parsed.verdict).toBe("approved-with-suggestions");
    expect(renderReviewFindingsMarkdown(parsed)).toContain("- [suggestion] **a.ts:1**");
  });

  it("counts a suggestion tagged defect as a warning, keeping the reviewer's severity", () => {
    const parsed = review({ severity: "suggestion", kind: "defect" });
    expect(parsed.verdict).toBe("changes-requested");
    expect(parsed.findings[0]!.severity).toBe("suggestion");
    const comment = renderReviewFindingsMarkdown(parsed);
    expect(comment).toContain("### Warnings\n- [suggestion → warning · defect] **a.ts:1**");
    expect(comment).toContain("### Suggestions\n- None");
    expect(renderReviewFindingsMarkdown(parsed, "review-body")).toContain(
      "### Warnings\n- 1 finding(s) anchored inline below",
    );
    expect(renderReviewFindingsMarkdown(parsed, "worker-prompt")).toContain(
      "[suggestion → warning · defect]",
    );
  });

  it.each(["test", "docs", "nit"])("leaves a %s suggestion a suggestion", (kind) => {
    expect(review({ severity: "suggestion", kind }).verdict).toBe("approved-with-suggestions");
  });

  it("prefixes severity and kind, either of which may be missing", () => {
    expect(severityPrefix({ severity: "critical", kind: "defect" })).toBe("[critical · defect] ");
    expect(severityPrefix({ severity: "critical", kind: null })).toBe("[critical] ");
    expect(severityPrefix({ severity: null, kind: "docs" })).toBe("[docs] ");
    expect(severityPrefix({ severity: null, kind: null })).toBe("");
  });

  it.each(["file", "reply"] as const)("is asked for in a %s review's prompt", (output) => {
    const prompt = buildReviewPrompt({
      task: { id: 1, title: "t", body: null, issueNumber: null },
      worktreePath: "/w",
      findingsPath: "/f.json",
      output,
    });
    expect(prompt).toContain('"kind": "defect" | "test" | "docs" | "nit",');
    expect(prompt).toContain('A "suggestion" with kind "defect" counts as a warning');
    expect(prompt).not.toContain("Leave `kind` off");
  });

  it("tells a follow-up review to leave it off a suggestion that must not block", () => {
    const prompt = buildReviewPrompt({
      task: { id: 1, title: "t", body: null, issueNumber: null },
      worktreePath: "/w",
      findingsPath: "/f.json",
      priorRound: { reviewedSha: "abc", findings: "- x" },
    });
    expect(prompt).toContain("Leave `kind` off");
  });
});
