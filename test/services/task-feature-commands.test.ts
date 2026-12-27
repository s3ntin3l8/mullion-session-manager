// #4622 — the orchestrator's prompt and skill name only commands, flags and MCP
// tools that exist.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { COMMANDS, USAGE } from "../../src/cli/core.mjs";
import { TOOLS } from "../../src/mcp/tools.mjs";
import { buildFeaturePrompt, ORCHESTRATOR_SKILL } from "../../src/services/task-feature-prompt.js";
import { buildTaskMasterPreamble } from "../../src/services/task-prompt.js";

const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
const skill = read("src/bundle/skills/task-orchestrator/SKILL.md");
const prompt = buildFeaturePrompt({
  task: { id: 1, issueNumber: 7, title: "t", body: "b" },
  subIssues: [],
  parts: [],
  branchName: "mullion/task-1",
  worktreePath: "/wt",
  mode: "retry",
  budgetHours: 24,
  commitTitlePath: "/sessions/task-1.title",
  hasSetupRecipe: true,
});
const followUp = buildTaskMasterPreamble({
  task: { id: 1, issueNumber: 7, title: "t", body: "b", featureMode: true },
  branchName: "mullion/task-1",
  worktreePath: "/wt",
  budgetMinutes: 120,
  hasSetupRecipe: false,
});
const texts = [skill, prompt, followUp];

const commands = COMMANDS as unknown as Record<string, unknown>;
const toolNames = new Set((TOOLS as { name: string }[]).map((t) => t.name));

describe("the feature orchestrator's prompt and skill", () => {
  it("name only CLI commands that exist", () => {
    for (const text of texts) {
      const flat = text.replace(/\s+/g, " ");
      // Only what is written as code: prose says "Mullion wakes you".
      for (const [, noun, verb] of flat.matchAll(/\bmullion (\w[\w-]*)(?: ([a-z][\w-]*))?/g)) {
        const entry = commands[noun];
        expect(entry, `mullion ${noun}`).toBeDefined();
        if (typeof entry === "object") {
          expect(Object.keys(entry as object), `mullion ${noun} ${verb}`).toContain(verb);
        }
      }
    }
  });

  it("name only CLI flags that exist", () => {
    const sessionCli = read("src/cli/core-session.mjs");
    for (const flag of ["command", "isolate", "part", "request-id", "initial-prompt"]) {
      expect(skill).toContain(`--${flag}`);
      expect(sessionCli).toMatch(new RegExp(`"?${flag}"?: "(string|boolean)"`));
    }
    const taskCli = read("src/cli/task-commands.mjs");
    expect(taskCli).toContain('{ kind: "string", note: "string" }');
    expect(taskCli).toContain('{ title: "string" }');
    expect(USAGE).toContain("--kind plan|preview|question --note <text>");
  });

  it("name only MCP tools that exist", () => {
    const named = texts.flatMap((text) =>
      [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]),
    );
    expect(named).toContain("spawn_child_session");
    for (const name of named) expect(toolNames, name).toContain(name);
  });

  it("uses the name the skill is installed under", () => {
    expect(skill).toMatch(/^name: task-orchestrator$/m);
    expect(ORCHESTRATOR_SKILL).toBe("mullion-task-orchestrator");
    expect(prompt).toContain(`\`${ORCHESTRATOR_SKILL}\``);
  });

  it("tell a follow-up round to declare that it is done", () => {
    expect(followUp).toContain("`mullion task done`");
    expect(followUp).not.toContain("there is nothing to call");
    expect(followUp).not.toContain("Budget:");
  });
});
