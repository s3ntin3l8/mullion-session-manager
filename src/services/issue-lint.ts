// Issue #4169 — checks an issue against the Task Master authoring rules (the
// bundled `taskmaster-issues` skill) before it is filed. Pure: everything it
// needs comes in as arguments. Directive values are judged by the same
// allow-lists and resolvers that act on them at claim time, so a value the
// linter accepts is one Task Master will use.

import { PLACEMENT_PLATFORMS } from "../shared/constants.js";
import { KNOWN_AGENTS } from "./agent-detect.js";
import { validateClaudeSmallModel, validateCliModel } from "./hook-adapters/shared.js";
import { hasManualDirective, stripFencedCode } from "./issue-body-directives.js";
import { HERMES_REVIEW_AGENT, issueDirectiveNames } from "./task-agent-resolve.js";
import { validateModel } from "./task-model-resolve.js";
import { parsePlacementRequirement } from "./task-placement-resolve.js";
import { resolveTaskPriority } from "../shared/task-priority.js";
import { CONVENTIONAL_COMMIT_TITLE_PATTERN } from "./task-prompt.js";

export type IssueLintRule =
  | "title"
  | "label"
  | "directive"
  | "visual-expect"
  | "scope"
  | "acceptance-criteria"
  | "out-of-scope"
  | "bare-reference"
  | "size";

export interface IssueLintFinding {
  rule: IssueLintRule;
  severity: "error" | "warning";
  message: string;
}

export interface IssueLintInput {
  title: string;
  body: string;
  labels: readonly string[];
}

export interface IssueLintOptions {
  /** The label Task Master's watcher polls for (`MULLION_TASK_LABEL`). */
  taskLabel: string;
  /** The repo's visual check scenes; omit where there is no visual check. */
  sceneNames?: readonly string[];
}

const DIRECTIVE_LINE_RE =
  /^(Agent|ReviewAgent|Model|Reviewer-Model|SmallModel|Platform|Host|Capability|Priority|Manual):(.*)$/i;

const isKnownAgent = (name: string): boolean => (KNOWN_AGENTS as readonly string[]).includes(name);

/** Why `value` does nothing for the directive `key`, or null when it works. */
function directiveProblem(
  key: string,
  value: string,
  agents: { agent: string | null; reviewAgent: string | null },
): string | null {
  if (/\s/.test(value)) return "the value can't contain spaces or a trailing comment";
  const role = key === "reviewer-model" ? agents.reviewAgent : agents.agent;
  switch (key) {
    case "agent":
      return isKnownAgent(value) ? null : `expected one of ${KNOWN_AGENTS.join(", ")} (lower-case)`;
    case "reviewagent":
      return isKnownAgent(value) || [HERMES_REVIEW_AGENT, "none", "false"].includes(value)
        ? null
        : `expected one of ${KNOWN_AGENTS.join(", ")}, ${HERMES_REVIEW_AGENT} or none (lower-case)`;
    case "model":
    case "reviewer-model":
      if (role === "opencode") {
        return validateModel(value) ? null : "opencode needs a provider/model value";
      }
      // A known CLI's resolver accepts only the CLI shape; the opencode shape
      // counts only when the issue doesn't say which agent runs it.
      return validateCliModel(value) || (role === null && validateModel(value))
        ? null
        : "not a valid model name";
    case "smallmodel":
      if (role === "opencode") {
        return validateModel(value) ? null : "opencode needs a provider/model value";
      }
      return validateClaudeSmallModel(value) ? null : "expected a full model id, not an alias";
    case "platform":
      return (PLACEMENT_PLATFORMS as readonly string[]).includes(value.toLowerCase())
        ? null
        : `expected one of ${PLACEMENT_PLATFORMS.join(", ")}`;
    case "capability": {
      const requirement = parsePlacementRequirement(`Capability: ${value}`);
      if (requirement === null) return "the line names no capability";
      const unknown = requirement.unknownCapabilities;
      return unknown === undefined ? null : `unknown capability ${unknown.join(", ")}`;
    }
    case "priority": {
      let invalid = false;
      resolveTaskPriority(`Priority: ${value}`, () => (invalid = true));
      return invalid ? "expected high, normal or low" : null;
    }
    case "manual":
      return /^(true|false)$/i.test(value) ? null : "only `Manual: true` has an effect";
    default:
      return null; // `Host:` takes any host id
  }
}

function lintDirectives(body: string): IssueLintFinding[] {
  const agents = issueDirectiveNames(body);
  const findings: IssueLintFinding[] = [];
  for (const line of stripFencedCode(body).split("\n")) {
    const match = DIRECTIVE_LINE_RE.exec(line.trim());
    if (match === null) continue;
    const value = match[2].trim();
    if (value === "") continue;
    const problem = directiveProblem(match[1].toLowerCase(), value, agents);
    if (problem === null) continue;
    findings.push({
      rule: "directive",
      severity: "error",
      message: `\`${line.trim().slice(0, 120)}\` does nothing: ${problem}.`,
    });
  }
  return findings;
}

// Exactly one separator: `[ \t]+` would overlap the text group and backtrack. No
// `$` either, so a CRLF line still matches.
const HEADING_RE = /^(#{1,6})[ \t](.*)/;
const LIST_ITEM_RE = /^(?:[-*+]|\d+[.)])[ \t]+\S/;

// The same marker the shared visual check reads: the first one anywhere in the
// body, on one line, fenced code and inline code included.
const VISUAL_EXPECT_RE = /<!--[ \t]*visual-expect:([^<>\r\n]*)-->/;

function lintVisualExpect(body: string, sceneNames: readonly string[]): IssueLintFinding[] {
  const finding = (message: string): IssueLintFinding => ({
    rule: "visual-expect",
    severity: "error",
    message,
  });
  const match = VISUAL_EXPECT_RE.exec(body);
  const names = match?.[1].split(/[\s,]+/).filter(Boolean) ?? [];
  if (names.length === 0) {
    return [
      finding(
        "This repo has a visual check: add a visual-expect marker naming the scenes that should change, or `none`.",
      ),
    ];
  }
  // A scene the issue adds itself is not in the file yet; its Scope names it.
  const added = scopeInlineCode(stripFencedCode(body).split("\n"));
  const unknown = names.filter(
    (name) => name !== "none" && !sceneNames.includes(name) && !added.has(name),
  );
  if (unknown.length === 0) return [];
  return [
    finding(
      `The first visual-expect marker names scenes that are not in visual/scenes.json: ${unknown.join(", ")}.`,
    ),
  ];
}

/** The lines inside every `## Scope` section, its sub-headings left out. */
function scopeLines(lines: readonly string[]): string[] {
  const inScope: string[] = [];
  let level = 0;
  for (const line of lines) {
    const heading = HEADING_RE.exec(line);
    if (heading !== null) {
      if (level !== 0 && heading[1].length <= level) level = 0;
      if (/^scope\b/i.test(heading[2].trimStart())) level = heading[1].length;
    } else if (level !== 0) {
      inScope.push(line);
    }
  }
  return inScope;
}

/** A larger spec is approved less often at first review and takes longer to merge (#4525). */
const MAX_SCOPE_ITEMS = 10;

/** How many list items the `## Scope` sections hold, nested ones included. */
function countScopeItems(lines: readonly string[]): number {
  return scopeLines(lines).filter((line) => LIST_ITEM_RE.test(line.trim())).length;
}

/** Every inline code span under `## Scope`. */
function scopeInlineCode(lines: readonly string[]): Set<string> {
  return new Set(
    scopeLines(lines).flatMap((line) => [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim())),
  );
}

/** A line that starts a section or a paragraph called `name`. */
function hasLabelledLine(lines: readonly string[], name: RegExp): boolean {
  return lines.some((line) => name.test(line.trim().replace(/^[#>*_\s-]+/, "")));
}

function lintSections(body: string): IssueLintFinding[] {
  if (hasManualDirective(body)) return [];
  const lines = stripFencedCode(body).split("\n");
  const findings: IssueLintFinding[] = [];
  const warn = (rule: IssueLintRule, message: string) =>
    findings.push({ rule, severity: "warning", message });
  const scopeItems = countScopeItems(lines);
  if (scopeItems === 0) warn("scope", "No `## Scope` section with at least one item.");
  if (scopeItems > MAX_SCOPE_ITEMS) {
    warn(
      "size",
      `\`## Scope\` has ${scopeItems} items, more than ${MAX_SCOPE_ITEMS}: split the issue and order the parts with \`blocked_by\`.`,
    );
  }
  if (!hasLabelledLine(lines, /^acceptance criteria\b/i)) {
    warn("acceptance-criteria", "No acceptance criteria.");
  }
  if (!hasLabelledLine(lines, /^out of scope\b/i)) {
    warn("out-of-scope", "No Out of scope line.");
  }
  return findings;
}

/** Blank-line-separated blocks, with every heading and list item on its own. */
function paragraphs(body: string): string[] {
  const out: string[] = [];
  let current: string[] = [];
  const flush = () => {
    if (current.length > 0) out.push(current.join(" "));
    current = [];
  };
  for (const raw of stripFencedCode(body).split("\n")) {
    const line = raw.trim();
    if (line === "" || HEADING_RE.test(line) || LIST_ITEM_RE.test(line)) flush();
    if (line !== "") current.push(line);
    if (HEADING_RE.test(line)) flush();
  }
  flush();
  return out;
}

const BARE_ISSUE_RE = /(?<![\w/#&.-])#\d+\b/g;
// Anything else in the paragraph a worker can follow: a URL, inline code, or a
// file path / file name.
const OTHER_REFERENCE_RE =
  /https?:\/\/|`[^`]+`|[\w-]\/[\w.-]+\.\w|[\w-]\.(?:ts|tsx|mjs|js|json|md|sql|yml|yaml|sh|css)\b/;

function lintBareReferences(body: string): IssueLintFinding[] {
  const findings: IssueLintFinding[] = [];
  for (const paragraph of paragraphs(body)) {
    const refs = paragraph.match(BARE_ISSUE_RE);
    if (refs === null || OTHER_REFERENCE_RE.test(paragraph)) continue;
    findings.push({
      rule: "bare-reference",
      severity: "warning",
      message: `The only reference in "${paragraph.slice(0, 80)}" is ${refs.join(", ")}, which the worker can't expand: paste the conclusion.`,
    });
  }
  return findings;
}

function lintTitle(title: string): IssueLintFinding[] {
  const match = CONVENTIONAL_COMMIT_TITLE_PATTERN.exec(title.trim());
  if (match !== null && (match[2] !== undefined || match[1] === "ci")) return [];
  return [
    {
      rule: "title",
      severity: "error",
      message:
        "The title must be `type(scope): summary` with a Conventional Commits type (only `ci:` may omit the scope).",
    },
  ];
}

export function lintIssue(
  { title, body, labels }: IssueLintInput,
  { taskLabel, sceneNames }: IssueLintOptions,
): IssueLintFinding[] {
  // GitHub label names are case-insensitive.
  const labelled = labels.some((label) => label.toLowerCase() === taskLabel.toLowerCase());
  const missingLabel: IssueLintFinding[] = labelled
    ? []
    : [
        {
          rule: "label",
          severity: "error",
          message: `The \`${taskLabel}\` label is missing, so Task Master will not pick the issue up.`,
        },
      ];
  return [
    ...lintTitle(title),
    ...missingLabel,
    ...lintDirectives(body),
    ...(sceneNames === undefined ? [] : lintVisualExpect(body, sceneNames)),
    ...lintSections(body),
    ...lintBareReferences(body),
  ];
}
