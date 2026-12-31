import { describe, it, expect, vi, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Drift guard for src/bundle/skills/taskmaster-issues/ — the skill tells
// authors exactly what ten directives do and how they're matched. Rather
// than re-declaring the parsers' regexes here (a copy drifts right along
// with the source and detects nothing), this feeds the skill's own worked
// example through the REAL production resolvers, so a future change to
// task-watcher.ts/task-agent-resolve.ts/task-model-resolve.ts that changes
// what the example resolves to fails this test, not just a live issue.
const mockGetStoredSettings = vi.hoisted(() => vi.fn());

vi.mock("../../../src/services/settings.js", () => ({
  getStoredSettings: mockGetStoredSettings,
}));

import { isManualOnly } from "../../../src/services/task-watcher.js";
import {
  resolveAgentCommand,
  resolveReviewAgentCommand,
} from "../../../src/services/task-agent-resolve.js";
import {
  resolveModel,
  resolveSmallModel,
  taskChoices,
} from "../../../src/services/task-model-resolve.js";

function mockApp(): FastifyInstance {
  return {
    log: { warn: vi.fn() },
    db: {},
  } as unknown as FastifyInstance;
}

const skillDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "src",
  "bundle",
  "skills",
  "taskmaster-issues",
);

const skillBody = readFileSync(path.join(skillDir, "SKILL.md"), "utf8");
const workedExample = readFileSync(path.join(skillDir, "references", "worked-example.md"), "utf8");

describe("taskmaster-issues skill — worked example resolves as documented", () => {
  beforeEach(() => {
    mockGetStoredSettings.mockReset();
    // Defaults deliberately null/different from the example's own values,
    // so a silent fall-through (the example's directive not actually
    // taking effect) fails loudly instead of passing by accident.
    mockGetStoredSettings.mockReturnValue({
      taskMaster: { defaultAgent: "opencode", defaultReviewAgent: "opencode" },
      models: { tiers: {}, steps: { task: "medium", review: "medium" } },
    });
  });

  it("is not Manual: true — the example is meant to auto-claim", () => {
    expect(isManualOnly(workedExample)).toBe(false);
  });

  it("resolves Agent: codex over a differing project default", () => {
    const command = resolveAgentCommand(mockApp(), {
      issueBody: workedExample,
      projectDefaultAgent: "opencode",
    });
    expect(command).toBe("codex");
  });

  it("resolves ReviewAgent: claude over a differing project default", () => {
    const command = resolveReviewAgentCommand(mockApp(), {
      issueBody: workedExample,
      projectDefaultReviewAgent: "opencode",
    });
    expect(command).toBe("claude");
  });

  it("has no Model:/Reviewer-Model:/SmallModel: directive — all resolve to the (null) global default", () => {
    const app = mockApp();
    const lines = (role: "implementer" | "reviewer") => taskChoices(null, workedExample, role);
    expect(resolveModel(app, "opencode", "task", lines("implementer"))).toBeNull();
    expect(resolveModel(app, "opencode", "review", lines("reviewer"))).toBeNull();
    expect(resolveSmallModel(app, "opencode", { body: workedExample })).toBeNull();
  });
});

describe("taskmaster-issues skill — the example obeys the skill's own rules", () => {
  it("names no other issue by bare number", () => {
    expect(workedExample).not.toMatch(/#\d+/);
  });

  it("puts no PR/merge/cleanup step in Scope — Mullion owns that, not the worker", () => {
    expect(workedExample).not.toMatch(
      /open a pull request|open the pr|push the branch|merge |comment on the issue|git worktree remove/i,
    );
  });
});

// Shared by both the SKILL.md prose-collision guard and the worked-example
// exact-count guard below, so the two can't drift apart from each other.
const DIRECTIVE_PATTERNS = [
  { name: "Manual:", re: /^\s*Manual:\s*true\s*$/im },
  { name: "Agent:", re: /^\s*Agent:\s*(\S+)\s*$/im },
  { name: "ReviewAgent:", re: /^\s*ReviewAgent:\s*(\S+)\s*$/im },
  { name: "Model:", re: /^\s*Model:\s*(\S+)\s*$/im },
  { name: "Reviewer-Model:", re: /^\s*Reviewer-Model:\s*(\S+)\s*$/im },
  { name: "SmallModel:", re: /^\s*SmallModel:\s*(\S+)\s*$/im },
  { name: "Platform:", re: /^\s*Platform:\s*(\S+)\s*$/im },
  { name: "Host:", re: /^\s*Host:\s*(\S+)\s*$/im },
  { name: "Capability:", re: /^\s*Capability:\s*(\S+)\s*$/im },
  { name: "Priority:", re: /^\s*Priority:\s*(\S+)\s*$/im },
];

function countDirectiveLines(text: string, re: RegExp): number {
  const globalRe = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  return [...text.matchAll(globalRe)].length;
}

describe("taskmaster-issues skill — SKILL.md's own prose never doubles as a directive", () => {
  // Mirrors task-prompt.test.ts's "directive-line collisions" guard on the
  // preamble text, extended to all ten directives this skill documents.
  // Not a live hazard (nothing parses SKILL.md), but a skill that
  // illustrates a directive on its own line would be teaching the wrong
  // lesson about what "on its own line" means.
  for (const { name, re } of DIRECTIVE_PATTERNS) {
    it(`contains no whole line matching ${name}`, () => {
      expect(countDirectiveLines(skillBody, re)).toBe(0);
    });
  }
});

describe("taskmaster-issues skill — `Manual: true` is documented as the exception", () => {
  // The failure this guards against is quiet and expensive: an issue marked
  // `Manual: true` is ingested to `backlog` instead of `ready`, so it is
  // never auto-claimed. An install whose agents mark everything manual
  // sees a queue that looks like "Task Master isn't picking anything up"
  // when in fact it was told not to. The skill is where that default is
  // set, so its framing is worth pinning.
  it("frames `Manual: true` as the exception rather than the default", () => {
    // Anchored to the SECTION HEADING, not to the phrase. The "Common
    // mistakes" bullet cross-references this section by name ("See
    // "`Manual: true` is the exception, not the default" above"), so a
    // looser pattern matches that bullet too — and stays green with the
    // section itself deleted.
    expect(skillBody).toMatch(/^###\s+`Manual: true` is the exception, not the default$/m);
  });

  it("says to leave it off by default", () => {
    expect(skillBody).toMatch(/leave\s+`Manual: true`\s+off/i);
  });

  it("still names the narrow case where it belongs — a human weighing in first", () => {
    // Anchored to the NEW section's own wording ("a human genuinely has to
    // weigh in"), not to the "Common mistakes" bullet — that bullet says
    // "needs a human to weigh in", so a test written against the looser
    // phrase would pass on the bullet alone and keep passing even if the
    // positive guidance above were deleted.
    expect(skillBody).toMatch(/a human\s+genuinely has to\s+weigh in/i);
  });

  it("says a deferral is filed as a spec, not a note", () => {
    // The "Defer instead of footnoting" paragraph tells the author to file
    // a deferred item AS A SPEC. The portable half of that sentence is
    // pinned by workflow-conventions.test.ts, but this half had no
    // assertion: deleting it left every test in this file green.
    expect(skillBody).toMatch(/File it as a spec, not a note/);
  });

  it("warns against marking deferred work as manual", () => {
    // "This is a follow-up" and "this was deferred" are not reasons: a
    // deferral is work someone has to do, and a well-specified one is
    // exactly what Task Master picks up.
    expect(skillBody).toMatch(
      /Adding\s+`Manual: true`\s+to an issue that is simply deferred work/i,
    );
  });
});

describe("taskmaster-issues skill — worked-example.md carries exactly its two directives", () => {
  // Hermes review on #1031: the resolver-driven assertions above only ever
  // read the FIRST Agent:/ReviewAgent: line (exec with no /g — "first match
  // wins" is the documented behavior), so a later edit that appends a stray
  // extra directive line below the intended two would pass every assertion
  // above silently. Count occurrences instead of just resolving one.
  const EXPECTED_COUNTS: Record<string, number> = {
    "Manual:": 0,
    "Agent:": 1,
    "ReviewAgent:": 1,
    "Model:": 0,
    "Reviewer-Model:": 0,
    "SmallModel:": 0,
    "Platform:": 0,
    "Host:": 0,
    "Capability:": 0,
    "Priority:": 0,
  };

  for (const { name, re } of DIRECTIVE_PATTERNS) {
    it(`has exactly ${EXPECTED_COUNTS[name]} ${name} line(s)`, () => {
      expect(countDirectiveLines(workedExample, re)).toBe(EXPECTED_COUNTS[name]);
    });
  }
});

describe("taskmaster-issues skill — the documented Platform:/Host: rules hold against the real parser (#1954)", () => {
  it("matches the key case-insensitively and the first occurrence wins", async () => {
    const { parsePlacementRequirement } =
      await import("../../../src/services/task-placement-resolve.js");
    expect(parsePlacementRequirement("platform: Darwin\nPlatform: linux")).toEqual({
      platform: "darwin",
    });
  });

  it("does not match a prefixed line, trailing comment, multi-word value or prose", async () => {
    const { parsePlacementRequirement } =
      await import("../../../src/services/task-placement-resolve.js");
    expect(parsePlacementRequirement("- Platform: darwin")).toBeNull();
    expect(parsePlacementRequirement("> Platform: darwin")).toBeNull();
    expect(parsePlacementRequirement("Platform: darwin # needs xcode")).toBeNull();
    expect(parsePlacementRequirement("run on Platform: darwin please")).toBeNull();
  });

  it("is ignored inside a fenced code block, like every other directive", async () => {
    const { parsePlacementRequirement } =
      await import("../../../src/services/task-placement-resolve.js");
    expect(parsePlacementRequirement("```\nPlatform: darwin\n```")).toBeNull();
    expect(parsePlacementRequirement("```\nx\n```\nPlatform: darwin")).toEqual({
      platform: "darwin",
    });
  });
});

describe("taskmaster-issues skill — documented matching rules hold against the real parsers", () => {
  // Hermes review on #1031: the worked-example tests above only exercise
  // the example's own two directives. These exercise the OTHER rules the
  // skill's "Matching rules" section documents, each through the real
  // production resolver rather than a re-declared regex.
  beforeEach(() => {
    mockGetStoredSettings.mockReset();
    mockGetStoredSettings.mockReturnValue({
      taskMaster: { defaultAgent: "opencode", defaultReviewAgent: "opencode" },
      models: { tiers: {}, steps: { task: "medium", review: "medium" } },
    });
  });

  it("Agent: Claude (wrong case) fails the allow-list and falls through", () => {
    const command = resolveAgentCommand(mockApp(), {
      issueBody: "Agent: Claude",
      projectDefaultAgent: "codex",
    });
    expect(command).toBe("codex");
  });

  it("ReviewAgent: none disables review", () => {
    expect(
      resolveReviewAgentCommand(mockApp(), {
        issueBody: "ReviewAgent: none",
        projectDefaultReviewAgent: "claude",
      }),
    ).toBeNull();
  });

  it("ReviewAgent: false disables review", () => {
    expect(
      resolveReviewAgentCommand(mockApp(), {
        issueBody: "ReviewAgent: false",
        projectDefaultReviewAgent: "claude",
      }),
    ).toBeNull();
  });

  it("Reviewer-Model: falls back to Model: when absent", () => {
    const lines = taskChoices(null, "Model: anthropic/claude-sonnet-4-5", "reviewer");
    const command = resolveModel(mockApp(), "opencode", "review", lines);
    expect(command).toBe("anthropic/claude-sonnet-4-5");
  });

  it("a directive inside a fenced code block is ignored", () => {
    const body = "Some context.\n\n```\nAgent: codex\n```\n";
    const command = resolveAgentCommand(mockApp(), {
      issueBody: body,
      projectDefaultAgent: "opencode",
    });
    expect(command).toBe("opencode");
  });

  it("the first Agent: line wins when the body has two", () => {
    const body = "Agent: codex\nAgent: claude\n";
    const command = resolveAgentCommand(mockApp(), {
      issueBody: body,
      projectDefaultAgent: "opencode",
    });
    expect(command).toBe("codex");
  });
});

describe("taskmaster-issues skill — governs every agent-filed issue, not only autonomous pickup", () => {
  // The skill used to say "read this before filing an issue meant for
  // autonomous pickup", so an agent filing a plain deferred follow-up never
  // loaded it and its titles drifted (`design:`, `idea:`, coined scopes) with
  // no epic link. These pins keep the broadened trigger and the three
  // sections that came with it; each is anchored to a heading or to the
  // skill's own wording so deleting the section turns the test red.
  it("the frontmatter description triggers on ANY issue filed from a Mullion session", () => {
    const description = /^description:\s*"(.*)"$/m.exec(skillBody)?.[1] ?? "";
    expect(description).toMatch(/before filing ANY GitHub issue/);
    expect(description).toMatch(/Mullion-hosted session/);
  });

  it("has a title section that names the Conventional Commits types and forbids invented ones", () => {
    expect(skillBody).toMatch(/^## The title$/m);
    expect(skillBody).toMatch(/Types are the Conventional Commits set only/);
    expect(skillBody).toMatch(
      /Don't invent `design:`, `decide:`, `idea:` or\s+`investigate:` as types/,
    );
  });

  it("tells the author to reuse an existing scope rather than coin a synonym", () => {
    expect(skillBody).toMatch(/Reuse the repo's existing scope/);
    expect(skillBody).toMatch(/Never coin a\s+synonym/);
  });

  it("has an epic section with the sub_issues endpoint and the id-not-number caveat", () => {
    expect(skillBody).toMatch(/^## Link it to an existing epic$/m);
    expect(skillBody).toContain("/issues/<epic>/sub_issues -F sub_issue_id=<id>");
    expect(skillBody).toMatch(/REST `id`[^\n]*\n?[^\n]*not its issue number/);
    expect(skillBody).toMatch(/may only have\s+one parent/);
  });

  it("documents the blocked_by dependency endpoint, and says to set it rather than write prose", () => {
    expect(skillBody).toContain(
      "/issues/<blocked>/dependencies/blocked_by -F issue_id=<blocker id>",
    );
    expect(skillBody).toMatch(/not by writing "blocked by #N" in\s+prose/);
  });
});

describe("taskmaster-issues skill — the wiring rules for writing a spec body", () => {
  it("pins the three rules and the clauses that scope them", () => {
    // Collapse whitespace once so a cosmetic reflow never turns a pin red.
    const flat = skillBody.replace(/\s+/g, " ");
    expect(flat).toMatch(/\*\*Name the producer and the consumer of anything new\.\*\*/);
    expect(flat).toMatch(/passes every test that sets it by hand/);
    expect(flat).toMatch(/\*\*Give the search, not the list, for a family of call sites\.\*\*/);
    expect(flat).toMatch(/git grep "instanceof HostUnreachableError"/);
    expect(flat).toMatch(/\*\*One entry-point test per behavioural claim\.\*\*/);
    expect(flat).toMatch(/When the behaviour is only observable at such a boundary/);
    expect(flat).toMatch(/pure resolver or parser is its own entry point/);
  });
});

// The issue-writing skill's PR-metadata rule mirrors what the worker prompt and
// the review prompt enforce: a criterion about the PR itself can never pass.
describe("taskmaster-issues skill — PR-level acceptance criteria", () => {
  it("tells authors not to write criteria about the PR itself", () => {
    const flat = skillBody.replace(/\s+/g, " ");
    expect(flat).toContain("Only write criteria the worker can deliver from its worktree");
    expect(flat).toContain("Never make the pull request itself a criterion");
  });
});
