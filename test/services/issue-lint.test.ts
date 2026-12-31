import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { lintIssue, type IssueLintInput } from "../../src/services/issue-lint.js";

const OPTS = { taskLabel: "mullion-task" };
const WORKED_EXAMPLE = readFileSync(
  new URL(
    "../../src/bundle/skills/taskmaster-issues/references/worked-example.md",
    import.meta.url,
  ),
  "utf8",
);
const GOOD: IssueLintInput = {
  title: "fix(users): reject a malformed email address",
  body: WORKED_EXAMPLE,
  labels: ["mullion-task"],
};

const rules = (input: Partial<IssueLintInput>, sceneNames?: string[]) =>
  lintIssue({ ...GOOD, ...input }, { ...OPTS, sceneNames }).map((f) => `${f.severity}:${f.rule}`);
const withLine = (line: string) => rules({ body: `${WORKED_EXAMPLE}\n${line}\n` });
const without = (heading: string) =>
  rules({ body: WORKED_EXAMPLE.replace(`## ${heading}`, "## Other") });

describe("lintIssue (issue #4169)", () => {
  it("finds nothing in the skill's worked example", () => {
    expect(rules({})).toEqual([]);
    expect(rules({ title: "ci: cache the build", labels: ["Mullion-Task"] })).toEqual([]);
  });

  it.each([
    "reject a malformed address",
    "fix: no scope",
    "design(users): invented type",
    "fix(users):no space",
  ])("rejects the title %j", (title) => {
    expect(rules({ title })).toEqual(["error:title"]);
  });

  it("requires the task label", () => {
    expect(rules({ labels: ["bug"] })).toEqual(["error:label"]);
  });

  it.each([
    "Agent: Claude",
    "Agent: claude # default",
    "ReviewAgent: nobody",
    "Model: -x",
    "Platform: mac",
    "Host: my mac",
    "Capability: xcode,ios",
    "Capability: xcode, android-emulator",
    "Capability: ,",
    "Priority: urgent",
    "Manual: yes",
  ])("flags the directive %j", (line) => {
    // The worked example's own `Agent:` line comes first, as a resolver reads it.
    expect(withLine(line)).toEqual(["error:directive"]);
  });

  it("judges a model by the agent that will run it", () => {
    const body = (agent: string) => `Manual: true\nAgent: ${agent}\nModel: sonnet`;
    expect(rules({ body: body("opencode") })).toEqual(["error:directive"]);
    expect(rules({ body: body("claude") })).toEqual([]);
  });

  it("accepts the opencode shape only where no known CLI is named", () => {
    const body = (lines: string) => ({ body: `Manual: true\n${lines}` });
    expect(rules(body("Agent: claude\nModel: opus/v2!"))).toEqual(["error:directive"]);
    expect(rules(body("Agent: opencode\nModel: HIGH"))).toEqual([]);
    expect(rules(body("Reviewer-Model: a$b\nSmallModel: haiku"))).toEqual([
      "warning:directive",
      "warning:directive",
    ]);
    expect(rules(body("Model: opus/v2!"))).toEqual([]);
  });

  it("accepts valid directives, and ignores fenced or prefixed ones", () => {
    expect(
      withLine(
        "ReviewAgent: hermes\nPlatform: Darwin\nPriority: HIGH\n- Agent: Claude\n```\nAgent: Claude\n```",
      ),
    ).toEqual([]);
  });

  it("checks the first visual-expect marker when the repo has scenes", () => {
    const marked = (names: string) => ({
      body: `${WORKED_EXAMPLE}\n<!-- visual-expect: ${names} -->`,
    });
    expect(rules({}, ["board"])).toEqual(["error:visual-expect"]);
    expect(rules(marked("none"), ["board"])).toEqual([]);
    expect(rules(marked("board"), ["board"])).toEqual([]);
    expect(rules(marked("bord"), ["board"])).toEqual(["error:visual-expect"]);
    const quoted = `\`<!-- visual-expect: bord -->\`\n${marked("board").body}`;
    expect(rules({ body: quoted }, ["board"])).toEqual(["error:visual-expect"]);
  });

  it("accepts a scene the Scope section adds in inline code", () => {
    const body = `${WORKED_EXAMPLE}\n<!-- visual-expect: new-screen -->\n\n## Scope\n\n- [ ] Add the scene \`new-screen\`.`;
    expect(rules({ body }, ["board"])).toEqual([]);
  });

  it("still rejects an unknown scene that Scope does not give in inline code", () => {
    const body = `${WORKED_EXAMPLE}\n<!-- visual-expect: new-screen -->\n\nAdd \`new-screen\`.\n\n## Scope\n\n- [ ] Add new-screen.`;
    expect(rules({ body }, ["board"])).toEqual(["error:visual-expect"]);
  });

  it("warns about each missing section, unless the issue is manual", () => {
    expect(without("Scope")).toEqual(["warning:scope"]);
    expect(rules({ body: WORKED_EXAMPLE.replace(/- \[ \] .*\n/g, "") })).toEqual(["warning:scope"]);
    expect(without("Acceptance criteria")).toEqual(["warning:acceptance-criteria"]);
    expect(without("Out of scope")).toEqual(["warning:out-of-scope"]);
    expect(rules({ body: "Decide the direction.\n\nManual: true" })).toEqual([]);
  });

  describe("Scope size (#4525)", () => {
    const items = (count: number) => "- [ ] Do it.\n".repeat(count);
    const spec = (scope: string, acceptance = items(1)) =>
      `## Scope\n\n${scope}\n## Acceptance criteria\n\n${acceptance}\n## Out of scope\n\n- None.`;
    const sizeFindings = (body: string) =>
      lintIssue({ ...GOOD, body }, OPTS).filter((f) => f.rule === "size");

    it("warns once, with the count, above 10 items", () => {
      expect(sizeFindings(spec(items(10)))).toEqual([]);
      const findings = sizeFindings(spec(items(11)));
      expect(findings).toHaveLength(1);
      expect(findings[0].severity).toBe("warning");
      expect(findings[0].message).toContain("11 items");
      expect(findings[0].message).toContain("`blocked_by`");
    });

    it("counts neither acceptance criteria nor fenced items", () => {
      const scope = `${items(10)}\n\`\`\`\n${items(5)}\`\`\`\n`;
      expect(sizeFindings(spec(scope, items(20)))).toEqual([]);
    });

    it("skips a manual issue", () => {
      expect(sizeFindings(`${spec(items(20))}\n\nManual: true`)).toEqual([]);
    });
  });

  it("reads headings in a CRLF body, however they are spaced", () => {
    expect(rules({ body: WORKED_EXAMPLE.replace(/\n/g, "\r\n") })).toEqual([]);
    expect(rules({ body: WORKED_EXAMPLE.replace("## Scope", "## \t Scope") })).toEqual([]);
  });

  it("warns when a bare #N is a paragraph's only reference", () => {
    expect(withLine("\nAs discussed in #870.")).toEqual(["warning:bare-reference"]);
    expect(withLine("\nThe guard in `src/a.ts` came with #870.")).toEqual([]);
    expect(withLine("\nSee https://github.com/o/r/issues/870#note, or #870.")).toEqual([]);
  });
});
