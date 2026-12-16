// Prompt text for a scaffold generation turn, split out of scaffold-generate.ts
// (issue #3888) so that file stays under the line ceiling. The section markers
// are the contract the parser reads; they live here so the two cannot drift.

import type { ExistingInstructionsMode } from "../shared/constants.js";
import {
  CODEX_REVIEWER_DELEGATION_CLAUSE,
  MULLION_REGION_PLACEHOLDER,
  scaffoldReviewerPath,
  scaffoldSkillPath,
} from "./mullion-scaffold.js";
import {
  GENERATED_REGION_END,
  GENERATED_REGION_START,
  REVIEWER_END,
  REVIEWER_START,
  SKILL_END,
  SKILL_START,
} from "./scaffold-cited-paths.js";

/** `project_tooling.skill`/`.reviewerAgent`/`.briefing` DB drafts (see
 * project-tooling.ts) — read by the ROUTE, not this module, and passed in
 * only for the fields that don't already have a committed file (see the
 * issue's "DB draft: consulted once, pre-file only — then dead" section:
 * once a real file exists, the DB draft is never read for anything again,
 * generation included). `null`/`undefined`/empty all mean "nothing to
 * seed with" — the prompt below only mentions a seed section when it has
 * actual content to show. */
export interface GenerationSeed {
  skill?: string | null;
  reviewerAgent?: string | null;
  briefing?: string | null;
}

// Issue #2316 — request-scoped; only requested when existingInstructions is
// not "keep". Skill, reviewer and region markers live in scaffold-cited-paths.ts.
export const AGENTS_MD_START = "<<<MULLION_AGENTS_MD_START>>>";
export const AGENTS_MD_END = "<<<MULLION_AGENTS_MD_END>>>";
export const CONTRIBUTING_APPEND_START = "<<<MULLION_CONTRIBUTING_APPEND_START>>>";
export const CONTRIBUTING_APPEND_END = "<<<MULLION_CONTRIBUTING_APPEND_END>>>";
export const CONFLICTS_START = "<<<MULLION_CONFLICTS_START>>>";
export const CONFLICTS_END = "<<<MULLION_CONFLICTS_END>>>";

/** The generation agent never writes files itself (see this module's own
 * header) — it reports back by printing exactly these three delimited
 * sections to stdout, which `parseGeneratedOutput` below extracts. Kept as
 * a single exported function so the prompt text and the parser can never
 * drift out of sync with each other. */
export function buildGenerationPrompt(opts: {
  slug: string;
  seed: GenerationSeed;
  hasSkill: boolean;
  hasReviewer: boolean;
  hasScaffoldRegion: boolean;
  /** Issue #2316 — absent means "keep". */
  existingInstructions?: ExistingInstructionsMode;
  /** The text Mullion will commit as `## Workflow Conventions`; shown to the
   * agent in `report`/`restructure` so it can tell what contradicts it. */
  conventionsText?: string;
  /** Issue #2320 — the skill and reviewer already exist and are not being
   * refreshed, so only the region paragraph and the instructions output are
   * asked for. Requires a non-"keep" `existingInstructions`. */
  instructionsOnly?: boolean;
  /** Issue #2473 — the scaffold writes no skill, reviewer or AGENTS.md pointer
   * paragraph, so the turn is asked for the instructions item alone. Requires
   * a non-"keep" `existingInstructions`. */
  noPointer?: boolean;
}): string {
  const { slug, seed, hasSkill, hasReviewer, hasScaffoldRegion } = opts;
  const mode = opts.existingInstructions ?? "keep";
  if ((opts.instructionsOnly || opts.noPointer) && mode !== "keep") {
    return buildInstructionsOnlyPrompt(opts);
  }
  const skillPath = scaffoldSkillPath(slug);
  const reviewerPath = scaffoldReviewerPath(slug);

  const seedLines: string[] = [];
  if (!hasSkill && seed.skill) {
    seedLines.push(
      `A draft skill description was previously saved via Mullion's UI — treat it as a strong ` +
        `hint for what to cover, not a final answer:\n---\n${seed.skill}\n---`,
    );
  }
  if (!hasReviewer && seed.reviewerAgent) {
    seedLines.push(
      `A draft reviewer description was previously saved via Mullion's UI — treat it as a ` +
        `strong hint, not a final answer:\n---\n${seed.reviewerAgent}\n---`,
    );
  }
  if (!hasScaffoldRegion && seed.briefing) {
    seedLines.push(
      `A short pinned briefing note already exists for this project — you may draw on it, ` +
        `but the AGENTS.md region you write is a different, longer-lived thing:\n---\n${seed.briefing}\n---`,
    );
  }
  const seedSection = seedLines.length > 0 ? `\n\n${seedLines.join("\n\n")}` : "";

  return (
    `You have READ-ONLY access to this repository. Do not create, edit, or delete any file — ` +
    `your entire job is to READ the codebase (source, tests, docs, config) and report back ` +
    `text; nothing you do in this session is committed or kept.\n\n` +
    `Analyze this codebase and write genuinely specific content for ` +
    `${mode === "keep" ? "three things" : "four things"} Mullion ` +
    `(the tool hosting this session) will commit on your behalf:\n\n` +
    `1. A skill file at \`${skillPath}\` — this repo's own non-obvious correctness invariants: ` +
    `the kind of mistake that looks reasonable in isolation but breaks an assumption another ` +
    `part of the codebase depends on. Independently useful to ANY agent working in this repo, ` +
    `not just during review — its description should invite that.\n` +
    `2. A reviewer subagent file at \`${reviewerPath}\` — a role guaranteed to consult the ` +
    `skill above during review specifically. It MUST explicitly instruct the reader to read ` +
    `\`${skillPath}\` first (name that exact path), the same way this repo's own ` +
    `\`.claude/agents/mullion-reviewer.md\` says "Read \`.claude/skills/mullion-review-` +
    `invariants/SKILL.md\` first; it's the compact checklist this review is built on." Never ` +
    `invent invariants independently of what you wrote in the skill — the reviewer's checklist ` +
    `IS the skill's content, applied. Its \`description:\` frontmatter field MUST include this ` +
    `exact clause, verbatim, appended after your own description text: "${CODEX_REVIEWER_DELEGATION_CLAUSE}" ` +
    `— this is the only mechanism by which codex's own delegation (\`spawn_agent\`) can ` +
    `discover this reviewer as a skill; omitting it makes the reviewer silently invisible to ` +
    `codex sessions.\n` +
    `3. A short AGENTS.md scaffold-region paragraph naming where the skill and reviewer live ` +
    `and when to use them. Do NOT include a "## Workflow Conventions" section or any branching/` +
    `review/commit-convention content — Mullion appends its own Workflow Conventions section ` +
    `after your paragraph, sourced from this install's own configured conventions, not from ` +
    `you. Report back the pointer paragraph only.` +
    `${instructionsItem(mode, opts.conventionsText)}${seedSection}\n\n` +
    `Report back EXACTLY this shape and nothing else outside these markers — no preamble, no ` +
    `commentary, no markdown fences around the markers themselves:\n\n` +
    `${SKILL_START}\n(full skill file contents, including YAML frontmatter with name/description)\n${SKILL_END}\n` +
    `${REVIEWER_START}\n(full reviewer file contents, including YAML frontmatter with name/description/tools/model)\n${REVIEWER_END}\n` +
    `${GENERATED_REGION_START}\n(the scaffold-region paragraph only)\n${GENERATED_REGION_END}\n` +
    instructionsOutputShape(mode)
  );
}

/** Issue #2320 — the prompt for a report/restructure pass over a repo whose
 * skill and reviewer already exist: just the region paragraph (which names
 * them) and the instructions item. */
function buildInstructionsOnlyPrompt(opts: {
  slug: string;
  seed: GenerationSeed;
  hasScaffoldRegion: boolean;
  existingInstructions?: ExistingInstructionsMode;
  conventionsText?: string;
  noPointer?: boolean;
}): string {
  const mode = opts.existingInstructions ?? "keep";
  if (opts.noPointer) {
    return (
      `You have READ-ONLY access to this repository. Do not create, edit, or delete any file — ` +
      `your entire job is to READ the codebase (source, tests, docs, config) and report back ` +
      `text; nothing you do in this session is committed or kept.\n\n` +
      `Read this codebase and write content for one thing Mullion (the tool hosting this ` +
      `session) will commit on your behalf. No project skill or reviewer is being written ` +
      `and AGENTS.md gets no pointer to one, so do not mention either.\n\n` +
      `${instructionsItem(mode, opts.conventionsText, 1).trimStart()}\n\n` +
      `Report back EXACTLY this shape and nothing else outside these markers — no preamble, no ` +
      `commentary, no markdown fences around the markers themselves:\n\n` +
      instructionsOutputShape(mode)
    );
  }
  const skillPath = scaffoldSkillPath(opts.slug);
  const reviewerPath = scaffoldReviewerPath(opts.slug);
  const briefing =
    !opts.hasScaffoldRegion && opts.seed.briefing
      ? `\n\nA short pinned briefing note already exists for this project — you may draw on it, ` +
        `but the AGENTS.md region you write is a different, longer-lived thing:\n---\n${opts.seed.briefing}\n---`
      : "";
  return (
    `You have READ-ONLY access to this repository. Do not create, edit, or delete any file — ` +
    `your entire job is to READ the codebase (source, tests, docs, config) and report back ` +
    `text; nothing you do in this session is committed or kept.\n\n` +
    `Read this codebase and write content for two things Mullion (the tool hosting this ` +
    `session) will commit on your behalf. The repo's skill (\`${skillPath}\`) and reviewer ` +
    `(\`${reviewerPath}\`) already exist; do not write them, but read them first so ` +
    `the paragraph describes what they actually say.\n\n` +
    `1. A short AGENTS.md scaffold-region paragraph naming where that skill and reviewer live ` +
    `and when to use them. Do NOT include a "## Workflow Conventions" section or any branching/` +
    `review/commit-convention content — Mullion appends its own Workflow Conventions section ` +
    `after your paragraph, sourced from this install's own configured conventions, not from ` +
    `you. Report back the pointer paragraph only.` +
    `${instructionsItem(mode, opts.conventionsText, 2)}${briefing}\n\n` +
    `Report back EXACTLY this shape and nothing else outside these markers — no preamble, no ` +
    `commentary, no markdown fences around the markers themselves:\n\n` +
    `${GENERATED_REGION_START}\n(the scaffold-region paragraph only)\n${GENERATED_REGION_END}\n` +
    instructionsOutputShape(mode)
  );
}

/** Issue #2316 — the fourth item of the prompt, only for `report` and
 * `restructure`. Kept as its own function so the keep-mode prompt stays
 * byte-identical to what it was before this option existed. */
function instructionsItem(
  mode: ExistingInstructionsMode,
  conventionsText: string | undefined,
  itemNumber = 4,
): string {
  if (mode === "keep") return "";
  const conventions =
    conventionsText && conventionsText.trim().length > 0
      ? `\n\nThe workflow conventions Mullion will commit into AGENTS.md (inside its own ` +
        `region) are:\n---\n${conventionsText.trim()}\n---`
      : "";
  const scope =
    `Look at every file that tells agents or contributors how to work in this repo (AGENTS.md, ` +
    `CLAUDE.md, CONTRIBUTING.md, and any docs they point to for workflow), ignoring anything ` +
    `between \`<!-- mullion:...:start -->\` and \`<!-- mullion:...:end -->\` markers — ` +
    `Mullion owns those. Workflow rules (branching, commit/PR titles, merging, reviews, ` +
    `review-bot handling, issue filing, cleanup, pre-push checks) belong to the conventions ` +
    `above, not to the repo's own instructions. A repo that already has instructions is not a ` +
    `fresh repo, so expect leftovers: instructions that contradict or duplicate the conventions, ` +
    `in any wording or by any mechanism; references to sections or concepts the rewrite renamed ` +
    `or removed (the intro, pointers in other files); and anything else the rewrite makes ` +
    `inconsistent.`;
  if (mode === "report") {
    return (
      `\n${itemNumber}. A conflicts report. ${scope} List every passage outside those regions that ` +
      `contradicts the conventions (kind "contradicts"), restates them (kind "duplicates"), ` +
      `or is a workflow rule that does not belong in the repo's own instructions ` +
      `(kind "misplaced"). One JSON object per line, with exactly the keys ` +
      `"file", "excerpt" (the passage, at most 200 characters), "kind", "note" (one ` +
      `sentence on why). If there are none, write the single word none.${conventions}`
    );
  }
  return (
    `\n${itemNumber}. A restructured AGENTS.md. ${scope} Return the COMPLETE proposed AGENTS.md. Its ` +
    `layout: the title and a short intro; then a line containing only ` +
    `${MULLION_REGION_PLACEHOLDER} (Mullion replaces that line with its own region — write ` +
    `it exactly once, replace any existing Mullion region with it, and never write ` +
    `workflow conventions yourself); then \`## Repo specifics\` (how THIS repo applies those ` +
    `conventions: its real commands, gates, CI quirks and footguns, stated as facts, not ` +
    `rules); then the repo's existing invariants and command sections. Keep a commands ` +
    `table or list (\`make\` targets, \`npm run\` scripts) in AGENTS.md; CI internals may ` +
    `move to CONTRIBUTING.md. Drop passages that ` +
    `contradict or restate the conventions. Mind the context budget: AGENTS.md is read in every ` +
    `session, so every line costs every session. Keep what an agent needs and cannot get from ` +
    `the repo itself (Makefile, config, CI, tool output); drop what is standard or discoverable ` +
    `(CI check names, timing remarks, framework ` +
    `boilerplate). Anything needed on every change stays in AGENTS.md. Procedure that is only ` +
    `needed rarely may move to a file that is not auto-loaded (return it verbatim as a ` +
    `CONTRIBUTING append) only with a one-line pointer left in AGENTS.md saying when to read ` +
    `it. Before moving text into another file, check that file does not already say it, and ` +
    `never append a duplicate. Keep wording of kept passages unchanged.${conventions}` +
    `\nAlso report the passages OUTSIDE AGENTS.md that you saw in any file you looked at and ` +
    `did not change (they stay as they are): ones that contradict the conventions ` +
    `(kind "contradicts"), restate them ("duplicates"), are workflow rules that belong in the ` +
    `conventions ("misplaced"), point at something the rewrite renamed or removed ` +
    `("stale-reference"), or are otherwise inconsistent ("other"). One JSON object per line, ` +
    `with the keys "file", "excerpt" (at most 200 characters), "kind", "note" (one ` +
    `sentence) and, when you dropped the passage on purpose, "disposition" ("dropped-obsolete" if the repo says it no longer applies, "not-carried" if you left it out and the note says why). Mullion reduces CLAUDE.md to its title plus an \`@AGENTS.md\` import. Report file "CLAUDE.md" for every passage the rewrite does not cover (workflow rules the conventions replace excepted). A CLAUDE.md conflict whose disposition is "dropped-obsolete" or "not-carried" still reduces CLAUDE.md; any other CLAUDE.md conflict keeps the body. Between the conflicts markers below; write the single word none if there are none.`
  );
}

function instructionsOutputShape(mode: ExistingInstructionsMode): string {
  if (mode === "report") {
    return `${CONFLICTS_START}\n(one JSON object per line, or the word none)\n${CONFLICTS_END}\n`;
  }
  if (mode === "restructure") {
    return (
      `${AGENTS_MD_START}\n(the complete proposed AGENTS.md)\n${AGENTS_MD_END}\n` +
      `${CONTRIBUTING_APPEND_START}\n(text moved to CONTRIBUTING.md, or omit this section)\n${CONTRIBUTING_APPEND_END}\n` +
      `${CONFLICTS_START}\n(one JSON object per line for passages outside AGENTS.md you left unchanged, or the word none, or omit this section)\n${CONFLICTS_END}\n`
    );
  }
  return "";
}
