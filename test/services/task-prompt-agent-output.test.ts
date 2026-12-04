import { describe, it, expect } from "vitest";
import {
  deriveVerdict,
  isApprovingVerdict,
  taskReviewFindingsPath,
  taskCommitTitlePath,
  parseReviewFindings,
  parseCommitTitle,
  resolvePrTitle,
  renderReviewFindingsMarkdown,
  severityPrefix,
} from "../../src/services/task-prompt.js";

// What an agent writes back: the review-findings and commit-title file paths,
// their parsers and renderers, and the verdict derived from the findings.
// The prompt builders are in task-prompt.test.ts (split in #3702).

const CLEAN_JSON = JSON.stringify({
  verdict: "clean",
  summary: "Reviewed the diff and ran `go test ./...`; no issues found.",
});

const CHANGES_REQUESTED_JSON = JSON.stringify({
  verdict: "changes-requested",
  summary: "One errcheck failure golangci-lint would catch.",
  findings: [
    {
      path: "cmd/branchdam/main_test.go",
      line: 669,
      side: "RIGHT",
      severity: "major",
      body: "`defer occupied.Close()` ignores its error return — wrap it or assign to `_` explicitly.",
    },
  ],
});

describe("parseReviewFindings", () => {
  it("parses a well-formed clean verdict with no findings array", () => {
    const parsed = parseReviewFindings(CLEAN_JSON);
    expect(parsed.verdict).toBe("approved");
    expect(parsed.summary).toContain("go test");
    expect(parsed.findings).toEqual([]);
  });

  it("parses a well-formed changes-requested verdict with anchored findings", () => {
    const parsed = parseReviewFindings(CHANGES_REQUESTED_JSON);
    expect(parsed.verdict).toBe("changes-requested");
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]).toMatchObject({
      path: "cmd/branchdam/main_test.go",
      line: 669,
      side: "RIGHT",
      severity: "critical",
    });
  });

  it("defaults an omitted side to RIGHT and an unrecognized severity to null", () => {
    const parsed = parseReviewFindings(
      JSON.stringify({
        verdict: "changes-requested",
        summary: "s",
        findings: [{ path: "a.go", line: 1, body: "b", severity: "catastrophic" }],
      }),
    );
    expect(parsed.findings[0].side).toBe("RIGHT");
    expect(parsed.findings[0].severity).toBeNull();
  });

  it("drops a findings-array entry missing a required field rather than throwing", () => {
    const parsed = parseReviewFindings(
      JSON.stringify({
        verdict: "changes-requested",
        summary: "s",
        findings: [{ path: "a.go", body: "no line number" }],
      }),
    );
    expect(parsed.findings).toEqual([]);
  });

  // Hermes review, PR #733 — an LLM routinely emits a numeric string
  // ("line": "42") rather than a bare number; coercing it is what keeps a
  // real finding from silently vanishing.
  it("coerces a numeric-string line to a number rather than dropping the finding", () => {
    const parsed = parseReviewFindings(
      JSON.stringify({
        verdict: "changes-requested",
        summary: "s",
        findings: [{ path: "a.go", line: "42", body: "b" }],
      }),
    );
    expect(parsed.findings).toEqual([
      { path: "a.go", line: 42, side: "RIGHT", severity: null, body: "b" },
    ]);
  });

  // Hermes review, PR #733 — a 0/negative/fractional line would later fail
  // as a GitHub inline-comment anchor (createPullRequestReview); dropping it
  // here is better than surfacing a 422 downstream.
  it("drops a finding whose line is zero, negative, fractional, or non-numeric text", () => {
    for (const line of [0, -1, 3.5, "not-a-number"]) {
      const parsed = parseReviewFindings(
        JSON.stringify({
          verdict: "changes-requested",
          summary: "s",
          findings: [{ path: "a.go", line, body: "b" }],
        }),
      );
      expect(parsed.findings).toEqual([]);
    }
  });

  // The safety property Change 1 exists for: an agent that ignores the JSON
  // contract must never silently read as "clean" — it must default to the
  // verdict that keeps a human in the loop.
  it("treats freeform/legacy text as changes-requested with the raw text as the summary", () => {
    const parsed = parseReviewFindings("Fix the null check on line 42.");
    expect(parsed.verdict).toBe("changes-requested");
    expect(parsed.summary).toBe("Fix the null check on line 42.");
    expect(parsed.findings).toEqual([]);
  });

  it("treats malformed JSON the same as freeform text, not as a crash", () => {
    const parsed = parseReviewFindings('{"verdict": "clean", "summary": ');
    expect(parsed.verdict).toBe("changes-requested");
    expect(parsed.findings).toEqual([]);
  });

  it("treats valid JSON with an unrecognized verdict value as freeform text", () => {
    const parsed = parseReviewFindings(JSON.stringify({ verdict: "looks fine", summary: "s" }));
    expect(parsed.verdict).toBe("changes-requested");
  });

  it("marks a well-formed JSON review as structured, and freeform text as not", () => {
    expect(parseReviewFindings(CLEAN_JSON).structured).toBe(true);
    expect(parseReviewFindings("Fix the null check on line 42.").structured).toBe(false);
    expect(parseReviewFindings('{"verdict": "clean", "summary": ').structured).toBe(false);
  });

  it("defaults verified/notes/looksGood to empty arrays when omitted", () => {
    const parsed = parseReviewFindings(CLEAN_JSON);
    expect(parsed.verified).toEqual([]);
    expect(parsed.notes).toEqual([]);
    expect(parsed.looksGood).toEqual([]);
  });

  it("parses verified/notes/looksGood, dropping non-string entries rather than throwing", () => {
    const parsed = parseReviewFindings(
      JSON.stringify({
        verdict: "clean",
        summary: "s",
        verified: ["make lint && make typecheck", "", 42, "vitest run test/x.test.ts"],
        notes: ["worth a follow-up issue"],
        looksGood: ["clean removal of the deprecated option"],
      }),
    );
    expect(parsed.verified).toEqual(["make lint && make typecheck", "vitest run test/x.test.ts"]);
    expect(parsed.notes).toEqual(["worth a follow-up issue"]);
    expect(parsed.looksGood).toEqual(["clean removal of the deprecated option"]);
  });

  it("defaults verified/notes/looksGood to [] when present but not an array", () => {
    const parsed = parseReviewFindings(
      JSON.stringify({ verdict: "clean", summary: "s", verified: "make lint" }),
    );
    expect(parsed.verified).toEqual([]);
  });
});

// Hermes review, PR #736 — shared between this file's own bullet renderer
// and task-github-sync.ts's inline-anchor comment body, so the two can't
// silently drift into different severity styling.
describe("severityPrefix", () => {
  it("renders a bracketed prefix with a trailing space for a recognized severity", () => {
    expect(severityPrefix("critical")).toBe("[critical] ");
  });

  it("renders nothing for null", () => {
    expect(severityPrefix(null)).toBe("");
  });
});

const FULL_SHAPE_JSON = JSON.stringify({
  verdict: "changes-requested",
  summary: "One blocker and a nit.",
  findings: [
    {
      path: "cmd/branchdam/main_test.go",
      line: 669,
      side: "RIGHT",
      severity: "blocker",
      body: "`defer occupied.Close()` ignores its error return.",
    },
    {
      path: "cmd/branchdam/main.go",
      line: 12,
      side: "RIGHT",
      severity: "nit",
      body: "Prefer `const` over `let` here.",
    },
  ],
  verified: ["make lint && make typecheck", "npx vitest run test/x.test.ts"],
  notes: ["Worth filing a follow-up issue for the flaky test."],
  looksGood: ["Root-cause-clean removal of the deprecated option."],
});

describe("renderReviewFindingsMarkdown", () => {
  it("returns the summary verbatim for a freeform (non-JSON) review, no headings", () => {
    const parsed = parseReviewFindings("Fix the null check on line 42.");
    const out = renderReviewFindingsMarkdown(parsed);
    expect(out).toBe("Fix the null check on line 42.");
    expect(out).not.toContain("**Verdict:**");
    expect(out).not.toContain("###");
  });

  it("returns the summary verbatim for malformed JSON too", () => {
    const parsed = parseReviewFindings('{"verdict": "clean", "summary": ');
    const out = renderReviewFindingsMarkdown(parsed);
    expect(out).not.toContain("**Verdict:**");
    expect(out).not.toContain("###");
  });

  // Hermes review, PR #992 — valid JSON in the OLD contract shape (the
  // whole review dumped into `summary`) still parses as `structured: true`;
  // length is the only signal left to catch it and avoid wrapping a
  // paragraph in "**Verdict:**" above four empty "- None" sections.
  it("returns a suspiciously long structured summary verbatim too, even though it parsed as JSON", () => {
    const longSummary =
      "Reviewed the full diff across every changed file. ".repeat(8) + "No issues found.";
    expect(longSummary.length).toBeGreaterThan(300);
    const parsed = parseReviewFindings(JSON.stringify({ verdict: "clean", summary: longSummary }));
    expect(parsed.structured).toBe(true);
    const out = renderReviewFindingsMarkdown(parsed);
    expect(out).toBe(longSummary);
    expect(out).not.toContain("**Verdict:**");
    expect(out).not.toContain("###");
  });

  it("does not leave a dangling em-dash when the reviewer left summary empty", () => {
    const parsed = parseReviewFindings(JSON.stringify({ verdict: "clean", summary: "" }));
    const out = renderReviewFindingsMarkdown(parsed);
    expect(out).toContain("**Verdict:** approved\n");
    expect(out).not.toContain("— \n");
    expect(out).not.toMatch(/— *$/m);
  });

  it("renders a legacy-shape (verdict/summary/findings only) JSON review with sections and no Verified", () => {
    const out = renderReviewFindingsMarkdown(parseReviewFindings(CLEAN_JSON));
    expect(out).toContain("**Verdict:** approved — Reviewed the diff and ran `go test ./...`");
    expect(out).toContain("### Critical\n- None");
    expect(out).toContain("### Warnings\n- None");
    expect(out).toContain("### Suggestions\n- None");
    expect(out).toContain("### Looks Good\n- None");
    expect(out).not.toContain("### Verified");
  });

  it("renders a full-shape review in Hermes section order, grouped by severity", () => {
    const out = renderReviewFindingsMarkdown(parseReviewFindings(FULL_SHAPE_JSON));
    const order = [
      "**Verdict:**",
      "### Critical",
      "### Warnings",
      "### Suggestions",
      "### Verified",
      "### Looks Good",
    ];
    let cursor = -1;
    for (const marker of order) {
      const idx = out.indexOf(marker);
      expect(idx).toBeGreaterThan(cursor);
      cursor = idx;
    }
    expect(out).toContain("### Critical\n- [critical] **cmd/branchdam/main_test.go:669**");
    expect(out).toContain("### Warnings\n- None");
    expect(out).toContain("### Suggestions\n- [suggestion] **cmd/branchdam/main.go:12**");
    expect(out).toContain(
      "### Verified\n- make lint && make typecheck\n- npx vitest run test/x.test.ts",
    );
    expect(out).toContain("### Notes\n- Worth filing a follow-up issue for the flaky test.");
    expect(out).toContain("### Looks Good\n- Root-cause-clean removal of the deprecated option.");
  });

  it("puts a severity-less finding under Warnings, not Suggestions", () => {
    const parsed = parseReviewFindings(
      JSON.stringify({
        verdict: "changes-requested",
        summary: "s",
        findings: [{ path: "a.go", line: 1, body: "b" }],
      }),
    );
    const out = renderReviewFindingsMarkdown(parsed);
    expect(out).toContain("### Warnings\n- **a.go:1** — b");
    expect(out).toContain("### Suggestions\n- None");
  });

  it("labels an all-suggestions review approved with suggestions, not changes requested", () => {
    const parsed = parseReviewFindings(
      JSON.stringify({
        verdict: "changes-requested",
        summary: "s",
        findings: [{ path: "a.go", line: 1, body: "b", severity: "nit" }],
      }),
    );
    const out = renderReviewFindingsMarkdown(parsed);
    expect(out).toContain("**Verdict:** approved with suggestions — s");
    expect(out).toContain("### Critical\n- None");
    expect(out).toContain("### Suggestions\n- [suggestion] **a.go:1** — b");
  });

  it("renders earlier-finding dispositions", () => {
    const parsed = parseReviewFindings(
      JSON.stringify({
        verdict: "changes-requested",
        summary: "s",
        previous: [
          { ref: "a.go:1", status: "still-open", evidence: "probe still fails" },
          { ref: "b.go:2", status: "addressed", evidence: "abc123" },
        ],
      }),
    );
    const out = renderReviewFindingsMarkdown(parsed);
    expect(out).toContain("### Earlier findings");
    expect(out).toContain("- **a.go:1** — still-open: probe still fails");
    expect(out).toContain("- **b.go:2** — addressed: abc123");
  });

  describe('mode: "review-body"', () => {
    it("emits a per-section anchored-count line instead of path:line prose", () => {
      const out = renderReviewFindingsMarkdown(parseReviewFindings(FULL_SHAPE_JSON), "review-body");
      expect(out).toContain("### Critical\n- 1 finding(s) anchored inline below");
      expect(out).toContain("### Suggestions\n- 1 finding(s) anchored inline below");
      expect(out).not.toContain("cmd/branchdam/main_test.go:669");
      expect(out).not.toContain("ignores its error return");
    });
  });

  describe('mode: "worker-prompt"', () => {
    it("renders findings and notes, but no Looks Good, Verified, or empty sections", () => {
      const out = renderReviewFindingsMarkdown(
        parseReviewFindings(FULL_SHAPE_JSON),
        "worker-prompt",
      );
      expect(out).toContain("[critical] **cmd/branchdam/main_test.go:669**");
      expect(out).toContain("[suggestion] **cmd/branchdam/main.go:12**");
      expect(out).toContain("Worth filing a follow-up issue for the flaky test.");
      expect(out).not.toContain("Looks Good");
      expect(out).not.toContain("Verified");
      expect(out).not.toContain("- None");
      expect(out).not.toContain("###");
      expect(out).not.toContain("**Verdict:**");
    });

    it("falls back to the summary verbatim for a freeform review", () => {
      const parsed = parseReviewFindings("Fix the null check on line 42.");
      expect(renderReviewFindingsMarkdown(parsed, "worker-prompt")).toBe(
        "Fix the null check on line 42.",
      );
    });
  });
});

describe("taskReviewFindingsPath", () => {
  it("builds a round-suffixed path under the given sessions dir", () => {
    expect(taskReviewFindingsPath("/srv/mullion-sessions", 42, 0)).toBe(
      "/srv/mullion-sessions/task-42.review.0.md",
    );
  });

  // Round-suffixed, not fixed — a second review (after an auto-returned
  // round) must not reuse or overwrite the first round's file.
  it("produces a different path per round for the same task", () => {
    const round0 = taskReviewFindingsPath("/srv/mullion-sessions", 42, 0);
    const round1 = taskReviewFindingsPath("/srv/mullion-sessions", 42, 1);
    expect(round0).not.toBe(round1);
  });
});

describe("taskCommitTitlePath", () => {
  it("builds a fixed (not round-suffixed) path under the given sessions dir", () => {
    expect(taskCommitTitlePath("/srv/mullion-sessions", 42)).toBe(
      "/srv/mullion-sessions/task-42.title",
    );
  });
});

describe("parseCommitTitle", () => {
  it.each([
    "feat: add credential storage",
    "fix(sidebar): stop the drag handle from jittering",
    "chore!: drop the deprecated v1 endpoints",
    "refactor(auth)!: replace the token cache with a single source of truth",
  ])("accepts a well-formed Conventional Commits title: %s", (title) => {
    expect(parseCommitTitle(title)).toBe(title);
  });

  it("trims surrounding whitespace and a trailing newline", () => {
    expect(parseCommitTitle("  feat: add credential storage  \n")).toBe(
      "feat: add credential storage",
    );
  });

  it.each([
    "just some prose with no type prefix",
    "feat : a space before the colon isn't the spec",
    "FEAT: uppercase type isn't a recognized type",
    "unknowntype: not one of the recognized types",
    "feat:missing the space after the colon",
    "",
    "   ",
  ])("rejects a malformed title: %s", (title) => {
    expect(parseCommitTitle(title)).toBeNull();
  });

  it("rejects an embedded newline even if the first line alone would parse", () => {
    expect(parseCommitTitle("feat: add credential storage\nrm -rf /")).toBeNull();
  });

  it("rejects a title beyond the length bound", () => {
    const tooLong = `feat: ${"x".repeat(200)}`;
    expect(parseCommitTitle(tooLong)).toBeNull();
  });
});

describe("resolvePrTitle", () => {
  // This precedence is what makes the release-please auto-enable sweep
  // (project-release-please.ts) safe to write conventionalCommitTitles: true
  // over a stored `0` — a repo whose issue titles were already conventional
  // must see no behavior change.
  it("prefers an already-conventional task.title over a set prTitle", () => {
    expect(
      resolvePrTitle({
        title: "fix(tasks): stop it exploding on Tuesdays",
        prTitle: "chore: unrelated worker guess",
      }),
    ).toBe("fix(tasks): stop it exploding on Tuesdays");
  });

  it("falls back to prTitle when task.title isn't Conventional-Commits-shaped", () => {
    expect(
      resolvePrTitle({
        title: "Fix the exploding thing",
        prTitle: "fix(tasks): stop it exploding on Tuesdays",
      }),
    ).toBe("fix(tasks): stop it exploding on Tuesdays");
  });

  it("falls back to the raw task.title when prTitle is null and title isn't conventional either", () => {
    expect(resolvePrTitle({ title: "Fix the exploding thing", prTitle: null })).toBe(
      "Fix the exploding thing",
    );
  });

  // resolvePrTitle trusts prTitle as already-validated (task-reconciler.ts's
  // ingest already ran it through parseCommitTitle) — it doesn't re-validate
  // here, so an (in practice impossible) invalid prTitle still wins over a
  // non-conventional issue title.
  it("does not re-validate prTitle — trusts it as already Conventional-Commits-shaped", () => {
    expect(
      resolvePrTitle({ title: "Fix the exploding thing", prTitle: "not conventional either" }),
    ).toBe("not conventional either");
  });
});

describe("verdict derivation", () => {
  const parse = (o: Record<string, unknown>) =>
    parseReviewFindings(JSON.stringify({ summary: "s", ...o }));
  const finding = (severity: string) => ({ path: "a.ts", line: 1, body: "b", severity });

  it("approves a review with no findings", () => {
    expect(parse({ verdict: "approved" }).verdict).toBe("approved");
  });

  it("approves with suggestions when every finding is a suggestion", () => {
    const parsed = parse({ verdict: "approved", findings: [finding("suggestion")] });
    expect(parsed.verdict).toBe("approved-with-suggestions");
  });

  it.each(["critical", "warning"])("requests changes for a %s finding", (severity) => {
    const parsed = parse({
      verdict: "approved",
      findings: [finding("suggestion"), finding(severity)],
    });
    expect(parsed.verdict).toBe("changes-requested");
  });

  it("treats a severity-less finding as blocking", () => {
    const parsed = parse({ verdict: "approved", findings: [{ path: "a.ts", line: 1, body: "b" }] });
    expect(parsed.verdict).toBe("changes-requested");
  });

  it.each([
    ["blocker", "changes-requested"],
    ["major", "changes-requested"],
    ["minor", "changes-requested"],
    ["nit", "approved-with-suggestions"],
  ])("reads the legacy severity %s as %s", (severity, expected) => {
    expect(parse({ verdict: "clean", findings: [finding(severity)] }).verdict).toBe(expected);
  });

  it("reads the legacy clean verdict as approved", () => {
    expect(parse({ verdict: "clean" }).verdict).toBe("approved");
  });

  it("keeps changes-requested when an earlier blocker is still open, even with no findings", () => {
    const parsed = parse({
      verdict: "approved",
      previous: [{ ref: "a.ts:1", status: "still-open", evidence: "probe fails" }],
    });
    expect(parsed.verdict).toBe("changes-requested");
    expect(parsed.previous).toEqual([
      { ref: "a.ts:1", status: "still-open", evidence: "probe fails" },
    ]);
  });

  it("treats a re-broken earlier finding like a still-open one", () => {
    const parsed = parse({
      verdict: "approved",
      previous: [{ ref: "a.ts:1", status: "re-broken", evidence: "" }],
    });
    expect(parsed.verdict).toBe("changes-requested");
  });

  it("approves when every earlier finding is addressed", () => {
    const parsed = parse({
      verdict: "approved",
      previous: [{ ref: "a.ts:1", status: "addressed", evidence: "abc" }],
    });
    expect(parsed.verdict).toBe("approved");
  });

  it("ignores listed dispositions after an approving prior round — an optional suggestion never blocks", () => {
    const raw = JSON.stringify({
      verdict: "approved",
      summary: "s",
      previous: [{ ref: "a.ts:1", status: "still-open", evidence: "skipped nit" }],
    });
    expect(parseReviewFindings(raw).verdict).toBe("changes-requested");
    const parsed = parseReviewFindings(raw, { ignorePrevious: true });
    expect(parsed.verdict).toBe("approved");
    expect(parsed.previous).toEqual([]);
  });

  it("drops malformed dispositions", () => {
    const parsed = parse({
      verdict: "approved",
      previous: [null, { ref: "", status: "addressed" }, { ref: "a", status: "wat" }, "x"],
    });
    expect(parsed.previous).toEqual([]);
    expect(parse({ verdict: "approved", previous: "nope" }).previous).toEqual([]);
  });

  it("fails safe: a bare changes-requested with nothing to derive from stays changes-requested", () => {
    expect(parse({ verdict: "changes-requested" }).verdict).toBe("changes-requested");
    expect(
      parse({
        verdict: "changes-requested",
        previous: [{ ref: "a.ts:1", status: "addressed", evidence: "abc" }],
      }).verdict,
    ).toBe("changes-requested");
  });

  it("notes when the reviewer's own verdict disagrees with its findings", () => {
    const parsed = parse({ verdict: "approved", findings: [finding("critical")] });
    expect(parsed.verdict).toBe("changes-requested");
    expect(parsed.notes.join("\n")).toContain('Reviewer wrote "approved"');
  });

  it("does not note anything when the verdict agrees", () => {
    expect(parse({ verdict: "approved" }).notes).toEqual([]);
  });

  it("accepts approved-with-suggestions as a claimed verdict", () => {
    const parsed = parse({
      verdict: "approved-with-suggestions",
      findings: [finding("suggestion")],
    });
    expect(parsed.verdict).toBe("approved-with-suggestions");
    expect(parsed.notes).toEqual([]);
  });

  it("deriveVerdict ignores notes and looksGood by construction", () => {
    expect(deriveVerdict({ findings: [], previous: [], claimed: "approved" })).toBe("approved");
  });
});

describe("isApprovingVerdict", () => {
  it.each(["approved", "approved-with-suggestions", "clean"])("approves %s", (v) => {
    expect(isApprovingVerdict(v)).toBe(true);
  });
  it.each(["changes-requested", "inconclusive", "", null, undefined])(
    "does not approve %s",
    (v) => {
      expect(isApprovingVerdict(v as string | null | undefined)).toBe(false);
    },
  );
});
