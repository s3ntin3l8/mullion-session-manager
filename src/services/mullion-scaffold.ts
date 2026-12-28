import path from "node:path";
import { createHash } from "node:crypto";
import {
  extractMarkedRegion,
  stripMarkedRegion,
  topLevelLines,
  upsertMarkedRegion,
  upsertMarkedRegionAfterIntro,
} from "./marked-region.js";
import { isDangerousSkillName } from "./hook-adapters/skill-name.js";
import { parseSkillFrontmatter } from "./skills.js";
import type { DockControl } from "./project-config.js";
// Issue #1036 — only the PURE assembly helper and its static question data,
// never the I/O-bearing session-file helpers workflow-conventions.ts also
// exports (writeSessionWorkflowConventions et al., which do touch
// node:fs) — this module's own header comment on computeScaffold's "no
// filesystem access of its own" purity still holds.
import { buildWorkflowConventionsText } from "./workflow-conventions.js";
import { isDropDisposition, type DropDisposition } from "../shared/constants.js";

// Issue #1215 — the marker VALUE is a wire format, not just an identifier:
// it's already committed into every repo this scaffold has ever run
// against, and upsertMarkedRegion locates a region by matching `startMarker`
// and `endMarker` as standalone top-level lines (outside closed frontmatter,
// fenced code blocks, and multi-line HTML comments; see marked-region.ts) —
// if no complete pair matches, it APPENDS a new region instead of failing
// (see that function's own doc comment), so changing the bytes here or
// narrowing what counts as a top-level marker line would make the next
// scaffold of any existing repo grow a duplicate region rather than update
// the one already there.
// "briefing" is therefore frozen at the wire level while the identifier
// below says what this actually is: the scaffold's own write-side upsert
// boundary in a target repo's AGENTS.md, not the operator-authored pinned
// note project-briefing.ts carries (that feature legitimately keeps the
// "briefing" name — see docs/agent-context.md). Moved here from
// project-briefing.ts, which never had anything to do with this constant
// beyond being where it happened to be declared.
export const SCAFFOLD_REGION_START = "<!-- mullion:briefing:start -->";
export const SCAFFOLD_REGION_END = "<!-- mullion:briefing:end -->";

// Issue #942 — a SEPARATE marker pair from SCAFFOLD_REGION_START/END above:
// those wrap a full mirrored copy of AGENTS.md's own scaffold region (the
// thing this issue is retiring), while these wrap a one-line POINTER back
// to AGENTS.md instead. Reusing the same markers for both would make this
// repo's own scripts/check-scaffold-region-sync.mjs's "does this file
// re-acquire a mullion:briefing region" guard fire on its own committed
// CLAUDE.md just for carrying the pointer it's SUPPOSED to carry — a new,
// distinct pair keeps "a full mirror reappeared" (bad) and "the pointer
// this scaffold itself wrote is present" (expected) unambiguous. Exported
// so tests (and this repo's own committed CLAUDE.md, which has to use the
// identical literal) never risk drifting from a hardcoded copy of these
// strings.
export const POINTER_MARKER_START = "<!-- mullion:pointer:start -->";
export const POINTER_MARKER_END = "<!-- mullion:pointer:end -->";

/** Issue #2316 — the single line of a restructured AGENTS.md body (produced by
 * a generation turn, see scaffold-generate.ts) that computeScaffold replaces
 * with Mullion's own `mullion:briefing` region. Exactly one is required. */
export const MULLION_REGION_PLACEHOLDER = "<<<MULLION_REGION>>>";

// Issue #2316 — wraps text a restructuring generation turn moved out of
// AGENTS.md into CONTRIBUTING.md. A third, distinct pair (not the pointer pair
// above, which holds a one-line pointer and is rewritten wholesale on every
// scaffold): this region is the moved text itself: a re-run adds new moved text
// after what is there (never replacing it) and skips text already present, so
// it can't accumulate duplicates either.
const MOVED_MARKER_START = "<!-- mullion:moved:start -->";
const MOVED_MARKER_END = "<!-- mullion:moved:end -->";

// The worktree convention names `.wt/<branch>` as the place worktrees live
// (workflow-conventions.ts's `worktree` option), so a repo whose committed
// conventions say so must also ignore that directory, or every worktree shows
// up as untracked content in the main checkout. `.gitignore` is not HTML, so
// its region carries `#` comment markers.
export const WORKTREES_IGNORE_MARKER_START = "# mullion:worktrees:start";
export const WORKTREES_IGNORE_MARKER_END = "# mullion:worktrees:end";

// The `.prettierignore` region that keeps the `.claude/` and `.agents/` skill
// mirrors formatted alike (see `missingPrettierIgnoreDir`).
export const PRETTIER_IGNORE_MARKER_START = "# mullion:prettierignore:start";
export const PRETTIER_IGNORE_MARKER_END = "# mullion:prettierignore:end";

/** Whether a `.prettierignore` has a line covering `dir` (e.g. `.claude`):
 * `.claude`, `/.claude/`, `**\/.claude/**` or a path below it. Comments and
 * negations are not coverage. */
function prettierIgnoresDir(text: string, dir: string): boolean {
  return text.split(/\r?\n/).some((raw) => {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) return false;
    const norm = line
      .replace(/^\/+/, "")
      .replace(/^(\*\*\/)+/, "")
      .replace(/(\/\*{0,2})+$/, "");
    return norm === dir || norm.startsWith(`${dir}/`);
  });
}

/** When a `.prettierignore` covers only one of the two skill-mirror trees,
 * `prettier --write` rewrites just the other copy and the pair drifts. Returns
 * the tree to add an ignore line for, or null when both or neither are covered
 * (neither: the repo formats both alike). */
function missingPrettierIgnoreDir(text: string): ".claude" | ".agents" | null {
  const claude = prettierIgnoresDir(text, ".claude");
  const agents = prettierIgnoresDir(text, ".agents");
  if (claude === agents) return null;
  return claude ? ".agents" : ".claude";
}

/** Whether the conventions text that will be committed puts worktrees under `.wt/`. */
export function conventionsUseWtDirectory(text: string | undefined): boolean {
  // A path segment, not any substring: `foo.wt/` is not the directory.
  return /(^|[\s`'"(])\.wt\//.test(text ?? "");
}

// Issue #1123 — session-lifecycle.ts's committed-scaffold gate used to match
// purely on SHAPE (a `.claude/skills/<slug>/SKILL.md` +
// `.claude/agents/<slug>-reviewer.md` pair, any slug), which false-positives
// on any repo that happens to carry an unrelated skill/reviewer pair with no
// connection to Mullion's own scaffold feature — this repo's own
// `.claude/skills/mullion-review-invariants` + `.claude/agents/
// mullion-reviewer.md` is a real example. This single-line marker gives the
// gate an identity signal to check FIRST, before falling back to the shape
// match: a file this exact function wrote carries this exact line for its
// own slug, so the gate can tell "Mullion actually scaffolded this" apart
// from "something shape-compatible happens to live here."
//
// Lives in the file's BODY, never its YAML frontmatter — every generated
// skill/reviewer file already promises frontmatter with exactly `name`/
// `description` (skill) or `name`/`description`/`tools`/`model` (reviewer),
// consumed by CLI-specific parsers (deriveContentName in
// hook-adapters/mullion-bundle.ts, each CLI's own skill/subagent loader). A
// stray extra frontmatter key risks one of those parsers in a way a body
// comment — inert markdown/prose to every one of them — never does.
export function scaffoldStampLine(slug: string): string {
  return `<!-- mullion:scaffold:${slug} -->`;
}

/** Whether `contents` carries `slug`'s own stamp — deliberately a plain
 * substring check, not position-sensitive: `stampScaffoldBody` below always
 * places it right after the frontmatter, but detection (the gate's only use
 * of this) shouldn't break if a human moves it while hand-editing. Safe
 * against slug-prefix collisions (`"foo"` vs `"foobar"`) because the full
 * stamp line's trailing ` -->` is part of the match. */
export function hasScaffoldStamp(contents: string, slug: string): boolean {
  return contents.includes(scaffoldStampLine(slug));
}

/**
 * Inserts `slug`'s own stamp as the first line of BODY content, immediately
 * after the file's YAML frontmatter block. Idempotent by construction for
 * computeScaffold's own use (below): every input this is ever called with
 * (the static template, or `options.generated`) is raw, unstamped content —
 * this only guards against a generation agent's own output happening to
 * already contain the literal marker text, not against computeScaffold
 * calling this twice on its own prior output (it never does — see
 * `computeScaffold`'s own "create once, never overwrite" comment: a file
 * that already exists is preserved verbatim and this function is never
 * called on it again).
 */
function stampScaffoldBody(contents: string, slug: string): string {
  const stamp = scaffoldStampLine(slug);
  // mullion-reviewer, this PR's own review pass — the frontmatter-detection
  // boundary here MUST stay at least as lenient as skills.ts's own
  // `parseFlatFrontmatterFields` (`/^---\r?\n([\s\S]*?)\r?\n---/`), the
  // real parser both CLI-native discovery and deriveContentName
  // (hook-adapters/mullion-bundle.ts) rely on to recognize this file's
  // frontmatter at all. That parser only requires finding `\n---` — it
  // does not require the closing delimiter to be immediately followed by
  // a newline, so a file with e.g. trailing whitespace after the closing
  // `---` still parses there. An earlier version of this regex REQUIRED
  // `\r?\n` right after the closing `---`, which is a real, narrower
  // requirement — feeding that mismatch a file that skills.ts would parse
  // fine (trailing whitespace on the closing line) fell into the "no
  // frontmatter found" branch below, which prepends the stamp BEFORE the
  // `---`, corrupting a file that otherwise loads correctly. `[^\n]*\r?\n?`
  // additionally consumes whatever else trails the delimiter on its own
  // line (skills.ts's parser doesn't care what that is), so the stamp
  // always lands on its own fresh line after the WHOLE closing-delimiter
  // line, not glued onto the end of it.
  const frontmatterMatch = /^---\r?\n[\s\S]*?\r?\n---[^\n]*\r?\n?/.exec(contents);
  // Hermes review, PR #1150 — mirrors the file's own EOL style (CRLF vs
  // LF) rather than always injecting LF-only separators: an LF-only
  // separator into a CRLF file (agent-generated content from a Windows
  // checkout) produced hybrid EOLs and a doubled blank line, since
  // `rest.replace(/^\n+/, "")` never matched a leading `\r`. Detected once,
  // globally, from the raw input — every real caller's content is
  // consistently one or the other, so this is not a per-line decision.
  const eol = contents.includes("\r\n") ? "\r\n" : "\n";
  if (!frontmatterMatch) {
    // Defensive fallback — every caller of this function always produces
    // frontmatter (the static template above and the generation prompt
    // both require it), so this branch is not expected to be exercised in
    // production.
    return contents.startsWith(`${stamp}${eol}`) ? contents : `${stamp}${eol}${eol}${contents}`;
  }
  // The match itself may not end in a newline (a closing `---` with
  // nothing after it at all, e.g. no trailing newline in the source) —
  // padded here, AFTER slicing `rest` against the real match length below,
  // so the stamp is never glued directly onto the same line as `---`.
  let frontmatter = frontmatterMatch[0];
  const rest = contents.slice(frontmatterMatch[0].length);
  if (!frontmatter.endsWith(eol)) frontmatter += eol;
  if (rest.startsWith(`${stamp}${eol}`)) return contents;
  return `${frontmatter}${stamp}${eol}${eol}${rest.replace(/^(?:\r?\n)+/, "")}`;
}

// PR-6 (scaffold Mullion integration as a PR) — the zero-repo-change
// delivery mechanisms PR-1 through PR-5 built (the shipped bundle,
// per-project skills/reviewer authored from the UI) only ever apply
// Mullion's own tooling automatically; the FEATURES they deliver — a
// project's own scaffold region, a project's own skill, a project's own
// reviewer subagent — still need somewhere to live if a repo wants them
// committed and shared with the team rather than authored per-project in
// Mullion's own UI (project-tooling.ts). This module computes exactly
// those files, as plain data, with NO filesystem access of its own — the
// caller (routes/project-setup.ts) is responsible for reading
// `existingFiles` off disk (or a remote host, once issue #895 lands) and
// for actually writing `ScaffoldEntry[]` into a real worktree before
// diffing/committing it. Pure in, pure out: the exact same call with the
// exact same inputs always produces the exact same output, which is what
// lets the setup route's own preview/apply split be provably the same
// bytes (preview computes and shows this array; apply recomputes it
// against the SAME inputs it read for preview and writes it — see that
// route's own doc comment for how a stale preview is rejected instead of
// silently re-diffing against contents that already changed underneath
// it).

export class MissingRegionPlaceholderError extends Error {
  constructor() {
    super(
      `a restructured AGENTS.md body has no ${MULLION_REGION_PLACEHOLDER} line to put ` +
        `Mullion's region on`,
    );
    this.name = "MissingRegionPlaceholderError";
  }
}

export class InvalidScaffoldSlugError extends Error {
  constructor(slug: string) {
    super(`"${slug}" is not a safe slug for a scaffolded project`);
    this.name = "InvalidScaffoldSlugError";
  }
}

/** A slug becomes multiple path segments below (`.claude/skills/<slug>/`,
 * `.claude/agents/<slug>-reviewer.md`, `.agents/skills/<slug>/`,
 * `.agents/skills/<slug>-reviewer/` — issue #943) — reuses
 * hook-adapters/skill-name.ts's own guard (path separators, `.`/`..`,
 * control characters, dangerous object-key names) rather than a second,
 * independently-drifting validator for the same "safe to join into a
 * path" property PR-5 already had to get right for the same reason. */
export function isValidScaffoldSlug(slug: string): boolean {
  return slug.length > 0 && !isDangerousSkillName(slug);
}

/** Issue #956 — the two committed-file paths computeScaffold itself
 * hardcodes below, exported so scaffold-generate.ts's generation prompt and
 * output validation (the reviewer file must reference the skill's actual
 * path) and project-setup.ts's own existing-file probing never
 * independently re-derive the same join and risk drifting from it. */
export function scaffoldSkillPath(slug: string): string {
  return path.join(".claude", "skills", slug, "SKILL.md");
}

export function scaffoldReviewerPath(slug: string): string {
  return path.join(".claude", "agents", `${slug}-reviewer.md`);
}

export interface ScaffoldOptions {
  /** Names the project's own skill (`.claude/skills/<slug>/SKILL.md`,
   * `.agents/skills/<slug>/SKILL.md`) and reviewer subagent
   * (`.claude/agents/<slug>-reviewer.md`, mirrored for codex at
   * `.agents/skills/<slug>-reviewer/SKILL.md` — issue #943) — and appears
   * in the scaffolded AGENTS.md scaffold region's pointer text. Validated
   * by the caller
   * (routes/project-setup.ts) via isValidScaffoldSlug before this module
   * ever sees it; computeScaffold itself still throws
   * InvalidScaffoldSlugError rather than silently emitting an unsafe path,
   * since a pure function's own caller-independence is the whole point of
   * writing it this way. */
  slug: string;
  /** Issue #942 — optional, opt-in only (a checkbox, never a default-on
   * mirror, since `CONTRIBUTING.md` is a human/GitHub convention Mullion
   * has no functional need to touch): upserts a short pointer paragraph
   * ("see AGENTS.md's Workflow Conventions section...") into
   * `CONTRIBUTING.md`, via the same marked-region upsert mechanism as
   * `CLAUDE.md`'s import above — never the whole file, never touching
   * anything outside the marked region, so an existing Code-of-Conduct/
   * dev-setup file is left completely alone. Creates a fresh
   * `CONTRIBUTING.md` (pointer only) when the option is on and none
   * exists yet; when the option is off, `CONTRIBUTING.md` is never
   * created or touched, existing or not. */
  includeContributingPointer?: boolean;
  /** Default false: `.agents/skills/<slug>/SKILL.md` is a plain file
   * carrying the SAME content as `.claude/skills/<slug>/SKILL.md` (codex's
   * and agy's own project-scope skill discovery — see the plan's S6 spike:
   * both read a workspace-relative `.agents/skills/<slug>/SKILL.md`, not a
   * home-relative one). Set true to make it a real symlink into
   * `.claude/skills/<slug>` instead — this repo does that for itself, but
   * a symlink is a review-hostile diff, breaks on a Windows checkout
   * without `core.symlinks`, and trips some CI file scanners, so a
   * SCAFFOLD imposing that choice on someone else's repo needs to be an
   * explicit opt-in, not the default (plan's own PR-6 section). */
  symlinkAgentsSkills?: boolean;
  /** Default false: also scaffold an empty `.crs/dock.json`
   * (`{"controls": []}`, dock-config.ts's own writeDockConfig format) —
   * a harmless, valid starting point per docs/dock.md's own Quick Start,
   * left empty because this module has no way to know what commands are
   * actually useful for an arbitrary target repo; guessing wrong would be
   * worse than an empty file the project can hand-edit. */
  includeDockConfig?: boolean;
  /** Issue #956 — real, codebase-specific content produced by a generation
   * agent turn (routes/project-setup.ts's `/setup/generate`), rather than
   * this module's own static placeholder text. Optional and per-field: any
   * field left unset falls back to the placeholder generator it replaces,
   * so every existing preview/apply call site (and every existing test)
   * that never sets `generated` keeps producing EXACTLY the same bytes as
   * before this issue — computeScaffold itself stays pure and agent-free,
   * generation happens entirely upstream in the route, and its OUTPUT is
   * just more `ScaffoldOptions` data flowing into the same pure function.
   * This is deliberate: computeScaffold's whole reason for existing is the
   * "preview and apply are provably the same bytes" argument in this
   * module's own header, which only holds if it never has an I/O- or
   * agent-turn-shaped side effect of its own. */
  generated?: {
    skill?: string;
    reviewer?: string;
    scaffoldRegion?: string;
    /** Issue #2316 — a complete proposed AGENTS.md with exactly one
     * `MULLION_REGION_PLACEHOLDER` line (scaffold-generate.ts validates
     * that). When set, AGENTS.md is this body with Mullion's region spliced
     * over that line, instead of the region being inserted into whatever the
     * repo already had. */
    agentsMdBody?: string;
    /** Issue #2316 — text moved out of AGENTS.md. Appended to CONTRIBUTING.md
     * inside its own `mullion:moved` region; nothing already there is
     * touched. */
    contributingAppend?: string;
    /** Issue #2646 / #2934 — a conflict about `CLAUDE.md` keeps the body,
     * unless its disposition is a deliberate drop (`dropped-obsolete` or
     * `not-carried`). `possiblyLossy` keeps the body regardless. */
    conflicts?: { file: string; disposition?: DropDisposition }[];
    possiblyLossy?: boolean;
  };
  /** Issue #2473 — whether this scaffold writes the project's own skill
   * (`.claude/skills/<slug>/SKILL.md`), its reviewer subagent
   * (`.claude/agents/<slug>-reviewer.md`) and their codex/agy mirrors
   * (`.agents/skills/<slug>`, `.agents/skills/<slug>-reviewer/SKILL.md`) at
   * all. Default true — the historical behavior, unchanged.
   *
   * False means "scaffold the conventions, not the agent tooling": no skill,
   * no reviewer, no mirrors, and (crucially) the AGENTS.md scaffold region
   * carries ONLY its `## Workflow Conventions` section — no pointer
   * paragraph naming a skill and reviewer that were never written. A
   * committed pointer to a file that is not in the repository is worse than
   * no pointer at all: every agent that reads AGENTS.md is then told to
   * consult a file it cannot find.
   *
   * Deliberately independent of the target repo's `.gitignore` (issue
   * #2473's "exclude the skill and reviewer" option): a repo may want the
   * conventions committed while keeping its agent tooling local, and it may
   * want both committed even when a `.gitignore` happens to match
   * `.claude/`. The gitignore case is handled separately, by the preview's
   * `ignoredPaths` report and the panel's force-add choice. */
  includeSkillAndReviewer?: boolean;
  /** This Mullion install's own `settings.sessions.workflowConventionsText`
   * (issue #937's Settings → Sessions field, resolved by the caller —
   * `routes/project-setup.ts` — before this pure function ever sees it,
   * same "arrives as data" posture as `generated` above). When non-empty,
   * this is what `computeScaffold` commits into the `## Workflow
   * Conventions` section of the `AGENTS.md` scaffold region — REGARDLESS
   * of whether `generated.scaffoldRegion` is also set. Before this field
   * existed, a scaffolded repo's committed conventions and this install's
   * own injected-per-session conventions were two different texts from two
   * different sources (`SCAFFOLD_DEFAULT_WORKFLOW_ANSWERS`'s fixed defaults
   * vs. whatever was actually authored in Settings), with the committed one
   * silently authoritative per `workflow-conventions.ts`'s own "AGENTS.md
   * wins" rule. Falls back to
   * `buildWorkflowConventionsText(SCAFFOLD_DEFAULT_WORKFLOW_ANSWERS)` when
   * empty/undefined — a fresh install with nothing authored yet must keep
   * producing exactly the same bytes as before this field existed. */
  workflowConventionsText?: string;
}

export type ScaffoldEntry =
  | { path: string; kind: "file"; contents: string }
  | { path: string; kind: "symlink"; target: string };

const SKILL_TEMPLATE_BODY = (slug: string) => `# ${slug}

This is a starter skill scaffolded by Mullion. Replace the placeholder
section below with this repository's own non-obvious correctness rules —
the kind of mistake that looks reasonable in isolation but breaks an
assumption another part of the codebase depends on.

## (Replace this section with a real invariant)

Describe an invariant here: what it is, why it exists, and the "red flag"
pattern a reviewer should watch for when it's violated.

## Test conventions

(Describe where tests live, what running them looks like, and any
non-obvious test-isolation rules this repo relies on.)
`;

function skillFileContents(slug: string): string {
  return (
    `---\n` +
    `name: ${slug}\n` +
    `description: "Repo-specific correctness invariants for this codebase — read this before reviewing or writing a diff here. Replace this description with a short sentence naming the actual invariants below."\n` +
    `---\n\n${SKILL_TEMPLATE_BODY(slug)}`
  );
}

// Issue #943 — this exact clause is deliberate, not incidental: it mirrors
// codex's own bundled `~/.codex/skills/.system/review-agent` description.
// Codex's `spawn_agent` has no structured named-skill parameter (confirmed
// live, 2026-09-09 spike) — a delegating model resolves this skill purely
// from its description text, so the description IS the discovery
// mechanism, and that mechanism only works if this clause (or its
// equivalent) actually reaches the codex mirror's frontmatter. Exported so
// scaffold-generate.ts's generation prompt can both REQUIRE it verbatim in
// agent-generated reviewer content and VALIDATE its presence
// (parseGeneratedOutput) — the same "prompt text and parser can never
// drift out of sync" pattern that module already uses for its
// SKILL_START/REVIEWER_START markers. Without this, the static template
// below would be the only reviewer content ever guaranteed to be
// codex-discoverable — every real-world `/setup/generate` reviewer
// (the actual, intended way most projects get reviewer content) would
// reach codex only by chance.
export const CODEX_REVIEWER_DELEGATION_CLAUSE =
  "Use when another agent delegates review of uncommitted changes.";

function reviewerAgentFileContents(slug: string): string {
  return (
    `---\n` +
    `name: ${slug}-reviewer\n` +
    // Edited on the SHARED template rather than in a codex-only translation
    // step, so this also changes what Claude Code's own subagent picker
    // shows — intentional, since the clause is equally true there.
    `description: "Review a diff or PR in this repo for correctness against this repo's own domain invariants, not just general code quality. Use this before declaring a change done, or when asked for a review pass specific to this codebase. ${CODEX_REVIEWER_DELEGATION_CLAUSE}"\n` +
    `tools: Read, Grep, Glob, Bash\n` +
    `model: inherit\n` +
    `---\n\n` +
    `You are reviewing a change in this repository. Your job is to catch\n` +
    `violations of this repo's own domain invariants — the kind of mistake\n` +
    `that looks reasonable in isolation but breaks an assumption another part\n` +
    `of the codebase depends on. Read \`.claude/skills/${slug}/SKILL.md\` first;\n` +
    `it's the compact checklist this review is built on.\n\n` +
    `## What to check, in order\n\n` +
    `1. (Replace this with your repo's own invariants.)\n` +
    `2. **General correctness and test coverage** — the things any careful\n` +
    `   reviewer checks regardless of repo: does the diff do what it claims,\n` +
    `   are edge cases covered, do the new/changed tests actually exercise the\n` +
    `   changed behavior rather than just asserting it doesn't throw.\n\n` +
    `## How to report\n\n` +
    `For each finding: file, line if applicable, what's wrong, and — for\n` +
    `invariant violations specifically — which invariant it breaks and why\n` +
    `that matters. If you find nothing, say so plainly rather than\n` +
    `manufacturing a nitpick to seem thorough.\n`
  );
}

// Issue #943 — codex has no static per-agent config file; the live spike
// confirmed it discovers a *skill* by name/description via `spawn_agent`
// delegation instead (same mechanism `.agents/skills/<slug>/SKILL.md`
// already serves for the project skill). This reduces the reviewer's
// Claude-Code-only four-field subagent frontmatter (name/description/
// tools/model) down to SKILL.md's two-field shape (name/description) —
// deliberately modelled on `deriveAgyAgentFile`
// (hook-adapters/mullion-bundle.ts), which reduces the exact same shape
// for agy and documents that the two-field result IS "the exact same
// two-field shape SKILL.md itself already uses." NOT importing that
// function directly: mullion-bundle.ts is an fs-heavy module
// (installBundleSkills et al.), and pulling it into this module would
// break computeScaffold's documented "no filesystem access of its own,
// pure in, pure out" contract for a single shared helper's sake.
// `tools`/`model` are Claude-Code-specific execution config with no codex
// equivalent, so they're dropped, not translated.
//
// Returns `null` for unparseable frontmatter (mirroring
// deriveAgyAgentFile/deriveOpenCodeReviewerAgentFile's own silent-skip
// posture). `computeScaffold` treats `null` as "emit no codex reviewer
// entry" rather than throwing; the rest of the scaffold still proceeds.
//
// Hermes review, PR #1188 — narrowing a claim this doc comment used to
// make ("the mirror always reflects whatever the preserved reviewer
// resolved to"): that does NOT hold for every well-formed reviewer.
// `parseSkillFrontmatter` (skills.ts) is built on a deliberately minimal
// parser that treats a block-scalar `description: |`/`description: >`
// as unparseable BY DESIGN (skills.ts's own comment on
// parseFlatFrontmatterFields) — not a bug this function introduces, the
// same limitation every other caller of that parser already silently
// inherits (deriveAgyAgentFile, deriveOpenCodeReviewerAgentFile, and
// every CLI-native skill/reviewer discovery path in this repo). A
// PRESERVED reviewer whose description happens to use a folded/literal
// YAML scalar — a legitimate, common style for a multi-sentence
// description — hits this: `parsed` is `null`, this function returns
// `null`, and computeScaffold silently emits no codex mirror entry at
// all on that re-scaffold (no error, no diff line). Freshly generated or
// templated reviewer content never hits this (both are always flat
// scalars, verified by scaffold-generate.ts's own generation-prompt
// example and this module's own static template) — only a PRESERVED,
// hand-authored reviewer can trigger it. See the dedicated regression
// test for this exact shape in mullion-scaffold.test.ts.
//
// mullion-reviewer's own pass on this issue's PR caught a real bug in an
// earlier version of this function: it propagated `parsed.name` (the
// PRESERVED reviewer's own frontmatter `name:`) as the emitted mirror's
// identity, independent of the slug-derived directory it actually lands
// in (`.agents/skills/<slug>-reviewer/`). A hand-edited reviewer whose
// `name:` was never updated to match its own slug — plausible after a
// copy-paste, or simply drift over time — could then emit `name:
// <slug>` verbatim, IDENTICAL to the project skill's own mirror at
// `.agents/skills/<slug>/SKILL.md`. Per skills.ts's own header comment,
// codex/opencode key enable/disable on frontmatter `name`, not path, so
// two skills sharing a name become impossible to toggle independently.
// Fixed by forcing the emitted `name:` to `<slug>-reviewer` — the same
// value `scaffoldReviewerPath`/the directory this mirror is written into
// already commit to — rather than trusting whatever the preserved file's
// own frontmatter happens to say. `slug` reaching this function has
// already passed `isValidScaffoldSlug` (computeScaffold throws
// InvalidScaffoldSlugError before this point), so `${slug}-reviewer` is
// safe to emit without a separate isDangerousSkillName check on it.
function deriveCodexReviewerSkillContent(raw: string, slug: string): string | null {
  const parsed = parseSkillFrontmatter(raw);
  if (!parsed) return null;
  const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
  return `---\nname: ${slug}-reviewer\ndescription: ${JSON.stringify(parsed.description)}\n---\n\n${body}\n`;
}

// Issue #1036 — before this, a scaffolded repo's AGENTS.md said nothing
// about commit/PR-title/branch/merge conventions at all, and
// contributingPointerBody below already claimed a "Workflow Conventions"
// section existed to point at — a claim that was false until now. Reuses
// workflow-conventions.ts's own question/fragment data (built for issue
// #937's separate per-install Settings wizard) rather than hand-writing
// parallel prose here, via a fixed, explicit default answer set reasoned
// out for what a FRESH scaffolded repo (no other maintainers yet, but
// wanting good defaults from day one) should start with: always branch +
// PR (never direct-commit), branch off the latest remote default branch,
// Conventional Commits titles required (this repo's own AGENTS.md requires
// exactly this), squash merge, green CI required before merging
// (deliberately NOT also requiring review — a fresh repo may have no other
// maintainers yet), and the full lint/typecheck/test/format gate before
// every push. The other questions in the file (codeReview, reviewFeedback,
// deferredWork, issueFiling, postMergeCleanup) are left unanswered on purpose: the
// existing paragraph below already covers code review (the reviewer
// subagent / `/code-review`), and reviewFeedback's GitHub-API-reply-and-
// GraphQL-resolveReviewThread recipe is Mullion-repo-specific, not a
// reasonable default to impose on an arbitrary scaffolded project.
//
// Issue #1201 — this is now the FALLBACK `workflowConventionsSection` uses
// when the caller passes no `ScaffoldOptions.workflowConventionsText` (an
// install with nothing authored yet in Settings → Sessions), not the only
// path. When this install HAS its own conventions text, that text is what
// gets committed instead — the whole point of #1201 is that a scaffolded
// project's committed conventions and this install's own injected-per-
// session conventions must be the SAME text, not two independently-sourced
// ones. Every reasoning point above (why these six, why the other six —
// WORKFLOW_CONVENTION_QUESTIONS has grown to 12 entries since this comment
// was first written, including a later-added `worktrees` question — are
// left unanswered) still applies to this default set specifically; it just
// no longer applies unconditionally.
//
// Hermes review, PR #1200 round 3 (suggestion) — exported so
// routes/workflow-conventions.ts's `/api/workflow-conventions/scaffold-
// defaults` endpoint (and, through it, ProjectSetupPanel.tsx's disclosure)
// can derive the ACTUAL defaults text via `buildWorkflowConventionsText`
// rather than hand-copying a prose paraphrase that could silently drift
// from this object.
export const SCAFFOLD_DEFAULT_WORKFLOW_ANSWERS: Record<string, string> = {
  branching: "branch-pr",
  branchBase: "remote",
  titleConvention: "conventional-commits",
  mergeStrategy: "squash",
  preMergeRequirements: "green-ci",
  prePushChecks: "full-gate",
};

// Issue #1201 — split off the `## Workflow Conventions` section (now
// `workflowConventionsSection` below) so `computeScaffold` can own it
// UNCONDITIONALLY, independent of whether `generated.scaffoldRegion` is
// set. Before this split, `scaffoldRegionPointerBody`'s return value was
// the entire region, and `computeScaffold` picked either the agent-generated
// region OR this static one — never both — which is what let a generation
// turn silently omit conventions entirely (the exact contradiction
// scaffold-generate.ts's own prompt used to contain: it asked for a
// conventions section, then told the model to report back "the
// scaffold-region paragraph only"). This function now returns ONLY the pointer prose
// naming where the skill/reviewer live; it never mentions conventions.
//
// The region is read by every CLI, so it cites the vendor-neutral
// `.agents/skills/` copies, which the scaffold always writes alongside the
// `.claude/` ones (a symlinked skill mirror resolves to the same SKILL.md).
// The reviewer falls back to its `.claude/agents/` path when no codex mirror
// was emitted (`reviewerMirrored` false: unparseable preserved frontmatter).
function scaffoldRegionPointerBody(slug: string, reviewerMirrored: boolean): string {
  const skill = path.posix.join(".agents", "skills", slug, "SKILL.md");
  const reviewer = reviewerMirrored
    ? path.posix.join(".agents", "skills", `${slug}-reviewer`, "SKILL.md")
    : path.posix.join(".claude", "agents", `${slug}-reviewer.md`);
  return (
    `This repository uses [Mullion](https://github.com/s3ntin3l8/mullion-session-manager)\n` +
    `to run AI coding agents. A project-specific skill and reviewer subagent for\n` +
    `this repo live at \`${skill}\` and\n` +
    `\`${reviewer}\` — read the skill before making\n` +
    `changes, and use the reviewer subagent (or \`/code-review\`) before\n` +
    `declaring a change done.`
  );
}

// A stray heading a generation turn might still emit even though the
// prompt no longer asks for one (scaffold-generate.ts's buildGenerationPrompt
// dropped the conventions ask, but nothing stops a model from including the
// heading anyway when it's inferring conventions from CONTRIBUTING.md/
// AGENTS.md on its own initiative). Hermes review, PR #1200 round 1 (W2) —
// this used to anchor at `^`, the very first byte of the region, which only
// catches the layout where the model's stray section comes BEFORE its own
// pointer paragraph. The pre-#1201 generation prompt (buildGenerationPrompt)
// actually asked the model to put a conventions section AFTER the pointer
// paragraph — the exact layout a model ignoring the new "Do NOT include"
// instruction would realistically fall back to — which a `^`-anchored regex
// can never see: the compose step then emitted TWO "## Workflow
// Conventions" headings (the model's guessed one, then this module's own
// canonical one), silently breaking the "never two headings" guarantee.
// Matched anywhere in the region now (global, `(^|\n)`-anchored so it still
// only ever matches a heading that starts its own line, never text that
// merely contains the phrase mid-sentence) and stripped globally — this
// module appends exactly ONE canonical heading itself, at the very end, so
// removing every occurrence the model produced is always correct, never a
// "removed too much" risk. Still a literal, case-sensitive match on the
// exact heading `workflowConventionsSection` itself emits, immediately
// followed by a blank line, so this can only ever remove a heading this
// module's own convention would have written.
const STRAY_WORKFLOW_CONVENTIONS_HEADING = /(^|\n)## Workflow Conventions\n\n/g;

function stripStrayWorkflowConventionsHeading(region: string): string {
  return region.replace(STRAY_WORKFLOW_CONVENTIONS_HEADING, "$1");
}

// Issue #1201 — the ONE place that decides what actually lands in the
// committed `## Workflow Conventions` heading, called unconditionally by
// computeScaffold regardless of whether the pointer prose above it came
// from a generation turn or the static template. `text` is
// ScaffoldOptions.workflowConventionsText (this install's own Settings →
// Sessions text, resolved by the caller); empty/undefined falls back to
// `SCAFFOLD_DEFAULT_WORKFLOW_ANSWERS`'s fixed defaults, preserving this
// function's pre-#1201 byte output for a fresh install with nothing
// authored yet.
//
// Exported as of Phase 3 (drift detection) so routes/project-setup.ts can
// hash the EXACT same string both at stamp time (/setup/apply) and at
// drift-check time (from live settings) — reusing this function at both
// sites is what keeps the two hashes from silently diverging.
export function workflowConventionsSection(text: string | undefined): string {
  const workflowConventions =
    text && text.length > 0
      ? text
      : buildWorkflowConventionsText(SCAFFOLD_DEFAULT_WORKFLOW_ANSWERS);
  return `## Workflow Conventions\n\n${workflowConventions}`;
}

// Phase 3 (drift detection, issue #1205, follow-up to #1201) — the ONE place that hashes
// a committed conventions section, called both when routes/project-setup.ts
// stamps `projects.conventionsHash` at `/setup/apply` and when it later
// re-derives the same value from live settings to check for drift. Wrapping
// `workflowConventionsSection` here (rather than each call site hashing its
// own call to that function) is what guarantees the two can never compute
// the digest over a subtly different string — an unsalted, non-security
// digest purely for change detection, same posture as bundle-sync.ts's own
// private `sha256` helper.
export function hashWorkflowConventionsSection(text: string | undefined): string {
  return createHash("sha256").update(workflowConventionsSection(text)).digest("hex");
}

// Claude Code does NOT auto-load AGENTS.md (its own memory docs: "Claude
// Code reads CLAUDE.md, not AGENTS.md" — confirmed empirically) — so a
// prose "Read AGENTS.md." pointer here (the shape contributingPointerBody
// below uses) would deliver nothing at all. The `@AGENTS.md` line below is
// an IMPORT: Claude Code expands it into the session's auto-loaded context
// at launch (relative to the importing file, max 4 hops). Deliberately
// contains NO backticks: an import inside a code span or fenced block is
// skipped, so following contributingPointerBody's own backtick convention
// (`` `AGENTS.md` ``) would silently turn this whole file into a no-op that
// still looks right in review — see test/services/mullion-scaffold.test.ts's
// dedicated regression assertion for this. The import sits alone on its own line, at
// column 0 of that line — not necessarily the file's first line: the
// pointer markers (upsertMarkedRegion) or an existing CLAUDE.md's own
// prose can sit above it, and that's fine, Claude Code scans the whole
// file. What matters is that the import's OWN line has nothing else on
// it. The comment below it is for a human maintainer wondering why the file
// is one line; it is deliberately a one-line HTML comment, not prose, because
// CLAUDE.md is loaded into every Claude Code session (#2536).
function claudeMdImportBody(): string {
  return (
    "@AGENTS.md\n" +
    "\n" +
    "<!-- Claude Code does not read AGENTS.md on its own; this import delivers it. -->"
  );
}

// Issue #942 — CONTRIBUTING.md's process-rules section (branch conventions,
// PR title format, merge strategy, review process) genuinely overlaps with
// AGENTS.md's Workflow Conventions section (issue #937) — left
// independently maintained, the two drift the same way CLAUDE.md/GEMINI.md
// did before this issue. Pointer paragraph only, never the whole file.
function contributingPointerBody(): string {
  return "See `AGENTS.md`'s Workflow Conventions section for our process rules.";
}

/** Removes a pre-#942 byte-identical mirror region (the `SCAFFOLD_REGION_START`/
 * `SCAFFOLD_REGION_END` pair a scaffold used to write into `GEMINI.md`, the
 * actual historical mirror target) from `CLAUDE.md` before the new pointer
 * region is upserted into what's left. `CLAUDE.md` was never itself a mirror
 * target, pre- or post-#942, but a hand-pasted legacy region is still
 * possible there — leaving it in place would let a target repo's
 * `CLAUDE.md` keep silently duplicating `AGENTS.md`'s own content instead
 * of just pointing at it, and would append the new pointer region below
 * that stale content rather than replacing it. A no-op when the old
 * markers aren't present — the ordinary, post-#942 case. */
function stripLegacyScaffoldRegionMirror(text: string): string {
  return stripMarkedRegion(text, SCAFFOLD_REGION_START, SCAFFOLD_REGION_END);
}

/** Issue #2316 — turns a restructuring turn's AGENTS.md body into the file to
 * commit: Mullion's region replaces the body's single placeholder line. The
 * line endings follow the repo's existing AGENTS.md (the agent's text is
 * LF). The caller guarantees exactly one placeholder (scaffold-generate.ts
 * rejects anything else); a body without one throws
 * `MissingRegionPlaceholderError` rather than being committed unchanged. */
function spliceRegionIntoRewrite(body: string, region: string, existingAgentsMd: string): string {
  const block = `${SCAFFOLD_REGION_START}\n${region.trim()}\n${SCAFFOLD_REGION_END}`;
  const lines = body.split("\n");
  const at = lines.findIndex((l) => l.trim() === MULLION_REGION_PLACEHOLDER);
  // Fail closed like every sibling input: committing the body as-is would
  // leave an AGENTS.md with no Mullion region at all.
  if (at === -1) throw new MissingRegionPlaceholderError();
  lines[at] = block;
  let out = lines.join("\n").trimEnd() + "\n";
  if (existingAgentsMd.includes("\r\n")) out = out.replace(/\r?\n/g, "\r\n");
  return out;
}

/** True when the restructure turn reported a passage of `CLAUDE.md` it neither
 * carried over nor deliberately dropped, or flagged the rewrite as lossy.
 * `dropped-obsolete` and `not-carried` are shown in the panel and do not keep
 * the body. No disposition, or one this build does not know, still blocks. */
function claudeMdHasUncoveredPassages(
  generated: NonNullable<ScaffoldOptions["generated"]>,
): boolean {
  if (generated.possiblyLossy) return true;
  return (generated.conflicts ?? []).some((c) => {
    if (!/(^|\/)CLAUDE\.md$/i.test(c.file.trim())) return false;
    return !isDropDisposition(c.disposition);
  });
}

/** Issue #2646 — after a restructure moved CLAUDE.md's instructions into
 * AGENTS.md, CLAUDE.md keeps only its title line (the first top-level `# `
 * heading) above the pointer region, so Claude Code does not load the same text
 * twice (the body plus the import). An empty CLAUDE.md has no title to keep and
 * is left to the ordinary upsert; line endings follow the existing file. */
function reduceClaudeMdToTitle(existing: string): string {
  if (existing.trim().length === 0) return existing;
  const lines = existing.split("\n");
  const top = topLevelLines(lines);
  const title = lines.find((l, i) => top[i] && /^#\s+\S/.test(l.replace(/\r$/, "")));
  const crlf = existing.includes("\r\n");
  const out = `${(title ?? "# CLAUDE.md").replace(/\r$/, "")}\n`;
  return crlf ? out.replace(/\n/g, "\r\n") : out;
}

/** Removes a hand-written bare `@AGENTS.md` import line (and the HTML comment
 * block directly above it that mentions AGENTS.md) from the parts of a
 * CLAUDE.md outside the scaffold's own pointer region, so the pointer region
 * the scaffold upserts is the file's only import rather than a second one
 * under it. Line-based and fence/comment/frontmatter-aware (an example import
 * quoted in a code block is left alone); text inside the pointer markers is
 * left alone (an idempotent re-run replaces it wholesale anyway); line endings
 * are preserved. Returns the input untouched, byte for byte, when there is no
 * such line. */
function stripHandWrittenAgentsImport(text: string): string {
  const lines = text.split("\n");
  const top = topLevelLines(lines, POINTER_MARKER_START, POINTER_MARKER_END);
  // Pointer-region lines are not "outside" it.
  let inPointer = false;
  const outside = lines.map((l, i) => {
    const trimmed = l.replace(/\r$/, "").trim();
    if (top[i] && trimmed === POINTER_MARKER_START) inPointer = true;
    const keep = top[i] && !inPointer;
    if (top[i] && trimmed === POINTER_MARKER_END) inPointer = false;
    return keep;
  });
  const drop = new Set<number>();
  for (let j = 0; j < lines.length; j++) {
    if (!outside[j] || lines[j].replace(/\r$/, "").trim() !== "@AGENTS.md") continue;
    drop.add(j);
    let start = j;
    const above = j - 1;
    if (above >= 0 && lines[above].replace(/\r$/, "").trimEnd().endsWith("-->")) {
      let s = above;
      while (s >= 0 && !lines[s].includes("<!--") && !(s < above && lines[s].includes("-->"))) s--;
      if (s >= 0 && lines[s].includes("<!--")) {
        const block = lines.slice(s, above + 1).join("\n");
        if (block.includes("AGENTS.md")) start = s;
      }
    }
    for (let k = start; k < j; k++) drop.add(k);
    // One blank line separated this import from what follows; don't leave two.
    const blankBefore = start === 0 || lines[start - 1].trim() === "";
    if (blankBefore && j + 1 < lines.length && lines[j + 1].trim() === "") drop.add(j + 1);
  }
  if (drop.size === 0) return text;
  return lines.filter((_, i) => !drop.has(i)).join("\n");
}

/**
 * Computes the target file set for scaffolding Mullion's tooling into a
 * project — pure, no I/O (see this module's own header for the full
 * "preview and apply are provably the same bytes" reasoning). `existingFiles`
 * is keyed by repo-relative path; a path absent from the map (or mapped to
 * `undefined`) means "this file doesn't exist yet" — computeScaffold
 * creates it fresh (a bare region for AGENTS.md, a full starter file for
 * everything else) rather than requiring the caller to pre-populate every
 * possible path with an empty string.
 *
 * Always returns at least an AGENTS.md entry (upserting the scaffold
 * region is safe to repeat by design — see upsertMarkedRegion). The
 * starter skill/reviewer/`.crs/dock.json` entries, by contrast, are
 * "create once, never overwrite" (Hermes review, PR #896 round 2): each
 * is OMITTED from the result when `existingFiles` already shows something
 * at that path, so a re-scaffold over a repo that already committed or
 * hand-edited them leaves that content alone rather than silently
 * clobbering it with the generic starter text. The `.agents/skills/<slug>`
 * mirror, and the `.agents/skills/<slug>-reviewer/SKILL.md` codex reviewer
 * mirror (issue #943), are the two exceptions that are always (re-)emitted
 * regardless — neither has an independent identity to preserve, each just
 * carries whatever the skill's / reviewer's own resolved content is
 * (freshly generated, or preserved from an existing `.claude/skills` or
 * `.claude/agents` file) into codex's own project-scope discovery path (and
 * agy's too, for the skill mirror — agy has no reviewer discovery path at
 * all, see #943's 2026-09-05 spike). "Always re-emitted" describes the
 * unconditional code path, not an unconditional OUTCOME for the reviewer
 * mirror specifically — see deriveCodexReviewerSkillContent's own doc
 * comment for the one input shape (a preserved reviewer using a
 * block-scalar YAML description) where it resolves to no entry at all.
 *
 * `realPaths` (host-files.ts's readHostFilesWithRealPaths) says where a path
 * really lands, so two paths a committed link joins are written once.
 */
export function computeScaffold(
  existingFiles: Record<string, string | undefined>,
  options: ScaffoldOptions,
  realPaths: Record<string, string> = {},
): ScaffoldEntry[] {
  if (!isValidScaffoldSlug(options.slug)) {
    throw new InvalidScaffoldSlugError(options.slug);
  }
  const { slug } = options;
  const entries: ScaffoldEntry[] = [];

  // Issue #1201 — the pointer prose (where the skill/reviewer live) and
  // the conventions section are now two independent sources composed
  // together, rather than one all-or-nothing region: whichever produced
  // the pointer prose (a generation turn, or the static template),
  // `workflowConventionsSection` ALWAYS supplies the conventions half,
  // sourced from this install's own Settings text — never from the
  // generation turn, which no longer even asks for one (see
  // scaffold-generate.ts's buildGenerationPrompt). Stripping a stray
  // heading from `generated.scaffoldRegion` first means a model that
  // ignores the prompt and includes one anyway still yields exactly one
  // "## Workflow Conventions" heading in the final region, not two.
  // `.trimEnd()` — scaffold-generate.ts's extractSection always appends
  // exactly one trailing "\n" to generated content, while the static
  // template below has none; normalizing here means both sources compose
  // with the SAME single-blank-line separator before the heading, rather
  // than the generated path silently getting an extra blank line.
  // Issue #2473 — the pointer prose names where the skill and the reviewer
  // live. When the scaffold excludes them (`includeSkillAndReviewer: false`),
  // that prose would point at files this scaffold never writes — a dangling
  // pointer committed into the repo's AGENTS.md, which is the very failure
  // this issue is about (a region pointing at a file the repo does not have).
  // So the pointer prose is dropped entirely in that mode, and the region is
  // the Workflow Conventions section alone. The generated region prose (an
  // agent's own paragraph about the repo) is dropped with it: it is written
  // to describe the same skill/reviewer pair the prompt asked for.
  const includeSkillAndReviewer = options.includeSkillAndReviewer !== false;
  // Whether the codex reviewer mirror will be emitted below decides which
  // reviewer path the static pointer cites.
  const reviewerMirrored =
    includeSkillAndReviewer &&
    deriveCodexReviewerSkillContent(
      existingFiles[scaffoldReviewerPath(slug)] ??
        stampScaffoldBody(options.generated?.reviewer ?? reviewerAgentFileContents(slug), slug),
      slug,
    ) !== null;
  const pointerBody = !includeSkillAndReviewer
    ? ""
    : (options.generated?.scaffoldRegion
        ? stripStrayWorkflowConventionsHeading(options.generated.scaffoldRegion)
        : scaffoldRegionPointerBody(slug, reviewerMirrored)
      ).trimEnd();
  const conventionsSection = workflowConventionsSection(options.workflowConventionsText);
  const region = pointerBody ? `${pointerBody}\n\n${conventionsSection}` : conventionsSection;
  const existingAgentsMd = existingFiles["AGENTS.md"] ?? "";
  const agentsMd = options.generated?.agentsMdBody
    ? spliceRegionIntoRewrite(options.generated.agentsMdBody, region, existingAgentsMd)
    : upsertMarkedRegionAfterIntro(
        existingAgentsMd,
        SCAFFOLD_REGION_START,
        SCAFFOLD_REGION_END,
        region,
      );
  // A link makes AGENTS.md and CLAUDE.md one file: write it once, under its
  // real path (git shows no diff for the link), with no import of itself.
  const sharedFile =
    realPaths["AGENTS.md"] === realPaths["CLAUDE.md"] ? realPaths["AGENTS.md"] : undefined;
  entries.push({
    path: sharedFile ?? "AGENTS.md",
    kind: "file",
    contents: sharedFile
      ? stripHandWrittenAgentsImport(
          stripMarkedRegion(agentsMd, POINTER_MARKER_START, POINTER_MARKER_END),
        )
      : agentsMd,
  });

  // Issue #942 (this restructure) — CLAUDE.md gets an `@AGENTS.md` IMPORT,
  // unconditional like AGENTS.md above, not opt-in like CONTRIBUTING.md's
  // pointer below. Claude Code does not read AGENTS.md natively, so without
  // this a target repo's Claude Code sessions would see nothing this
  // scaffold wrote. Upserted into its own pointer marker pair, same posture
  // as CONTRIBUTING.md's pointer: never touches content outside the marked
  // region, so an existing multi-section CLAUDE.md keeps everything else.
  // `stripLegacyScaffoldRegionMirror` guards against a hand-pasted legacy
  // scaffold region (see that function's own doc comment).
  // Issue #2646 — a restructure (the rewritten AGENTS.md is accepted) also
  // reduces CLAUDE.md to its title plus the pointer region, unless the turn
  // reported CLAUDE.md passages it did not carry over: then the body stays and
  // the conflicts list is what tells the human.
  const existingClaudeMd = existingFiles["CLAUDE.md"] ?? "";
  const reduceClaudeMd =
    !!options.generated?.agentsMdBody && !claudeMdHasUncoveredPassages(options.generated);
  if (!sharedFile) {
    entries.push({
      path: "CLAUDE.md",
      kind: "file",
      contents: upsertMarkedRegion(
        reduceClaudeMd
          ? reduceClaudeMdToTitle(existingClaudeMd)
          : stripHandWrittenAgentsImport(stripLegacyScaffoldRegionMirror(existingClaudeMd)),
        POINTER_MARKER_START,
        POINTER_MARKER_END,
        claudeMdImportBody(),
      ),
    });
  }

  // The `.wt/` worktree directory (see WORKTREES_IGNORE_MARKER_START): only
  // when the conventions being committed name it, and upserted into its own
  // marked region so the rest of an existing .gitignore is left alone.
  // A repo that already ignores `.wt/` outside the region keeps its own line:
  // writing the region too would only list the directory twice.
  const existingIgnore = existingFiles[".gitignore"] ?? "";
  const ignoresWtElsewhere = /^(\*\*\/)?\/?\.wt(\/(\*\*)?)?\s*$/m.test(
    stripMarkedRegion(existingIgnore, WORKTREES_IGNORE_MARKER_START, WORKTREES_IGNORE_MARKER_END),
  );
  if (conventionsUseWtDirectory(options.workflowConventionsText) && !ignoresWtElsewhere) {
    entries.push({
      path: ".gitignore",
      kind: "file",
      contents: upsertMarkedRegion(
        existingIgnore,
        WORKTREES_IGNORE_MARKER_START,
        WORKTREES_IGNORE_MARKER_END,
        ".wt/",
      ),
    });
  }

  // Issue #942 — CONTRIBUTING.md pointer, opt-in only. Creates a fresh
  // pointer-only file when none exists (the checkbox itself IS the
  // "explicitly opts in to creating one" the option's own doc comment
  // requires — there's no separate, second opt-in), or upserts just the
  // marked region into an existing file, leaving Code-of-Conduct/dev-setup
  // content completely alone.
  const movedText = options.generated?.contributingAppend;
  if (options.includeContributingPointer || movedText) {
    let contributing = existingFiles["CONTRIBUTING.md"] ?? "";
    if (options.includeContributingPointer) {
      contributing = upsertMarkedRegion(
        contributing,
        POINTER_MARKER_START,
        POINTER_MARKER_END,
        contributingPointerBody(),
      );
    }
    if (movedText) {
      // The agent never sees an earlier run's moved text (the prompt tells it
      // to ignore every `mullion:*` region), so a later run must ADD to the
      // region rather than replace it, or text a person has since edited or
      // an earlier run moved would be destroyed. The same text twice is a
      // no-op, which keeps a re-run byte-identical.
      // Compared with LF endings: a CRLF CONTRIBUTING.md holds the region
      // with CRLF, and a CRLF-sensitive match would append the text again on
      // every run.
      const prior = extractMarkedRegion(
        contributing,
        MOVED_MARKER_START,
        MOVED_MARKER_END,
      )?.replace(/\r\n/g, "\n");
      const wanted = movedText.trim().replace(/\r\n/g, "\n");
      const body = !prior ? wanted : prior.includes(wanted) ? prior : `${prior}\n\n${wanted}`;
      contributing = upsertMarkedRegion(contributing, MOVED_MARKER_START, MOVED_MARKER_END, body);
    }
    entries.push({ path: "CONTRIBUTING.md", kind: "file", contents: contributing });
  }

  // Hermes review, PR #896 round 2 — this used to emit the starter
  // skill/reviewer/dock-config UNCONDITIONALLY, silently clobbering a
  // target repo's own hand-edited (or previously-scaffolded-and-since-
  // customized) content on every re-run. Unlike the scaffold region above
  // (explicitly marker-delimited and DESIGNED for repeated safe upserts),
  // these are one-time starter files a human is expected to edit
  // afterward — the safe, idempotent posture is "create if missing, never
  // touch if already there", the same convention scaffolding tools
  // generally use. `existingFiles[path] !== undefined` means the caller
  // (routes/project-setup.ts's readExistingFiles) found SOMETHING already
  // there — real content for a text file, or an empty-string existence
  // sentinel for a directory/symlink it can't read as text (see that
  // function's own doc comment).
  // Issue #2473 — `includeSkillAndReviewer: false` writes none of the skill,
  // the reviewer or their `.agents/skills` mirrors.
  if (includeSkillAndReviewer) {
    const skillPath = scaffoldSkillPath(slug);
    const skillAlreadyExists = existingFiles[skillPath] !== undefined;
    // Whatever the skill's FINAL content is (freshly generated, or the
    // existing repo's own content preserved) is what the `.agents/skills`
    // mirror below copies — never its own independently-regenerated starter
    // text, which would silently diverge from a preserved `.claude/skills`
    // copy the moment a re-scaffold ran. The stamp is only ever added to
    // FRESH content (generated or template) — an already-existing file is
    // preserved byte-for-byte, unstamped or not, same as every other field
    // this function refuses to silently rewrite.
    const skillContent =
      existingFiles[skillPath] ??
      stampScaffoldBody(options.generated?.skill ?? skillFileContents(slug), slug);
    if (!skillAlreadyExists) {
      entries.push({ path: skillPath, kind: "file", contents: skillContent });
    }

    // Issue #943 — same "resolve final content once, mirror always carries
    // it" shape as skillContent/skillPath above: reviewerContent must be
    // hoisted OUT of the create-once `if` (unlike before this issue, when
    // nothing needed the resolved value outside that branch) so a PRESERVED
    // existing reviewer — not just freshly generated/template content — is
    // what the codex mirror below reflects. Getting this wrong would silently
    // diverge the codex reviewer from the Claude Code one on every re-scaffold
    // of a repo whose reviewer was hand-edited after the first scaffold.
    const reviewerPath = scaffoldReviewerPath(slug);
    const reviewerAlreadyExists = existingFiles[reviewerPath] !== undefined;
    const reviewerContent =
      existingFiles[reviewerPath] ??
      stampScaffoldBody(options.generated?.reviewer ?? reviewerAgentFileContents(slug), slug);
    if (!reviewerAlreadyExists) {
      entries.push({ path: reviewerPath, kind: "file", contents: reviewerContent });
    }

    // Issue #943 — codex-readable mirror of the reviewer, translated to
    // SKILL.md's two-field frontmatter shape (see deriveCodexReviewerSkillContent
    // above). Always (re-)written, same "no independent identity of its own to
    // preserve" rationale as the skill mirror below — it only ever carries
    // whatever reviewerContent resolved to. UNLIKE the skill mirror, this is
    // NEVER a symlink, even under symlinkAgentsSkills: the skill mirror can
    // symlink because both ends are the same SKILL.md format, but
    // `.claude/agents/<slug>-reviewer.md` is Claude Code subagent frontmatter
    // and the codex target needs a genuinely different shape — there is no
    // valid symlink target to point at. A `null` translation (unparseable/
    // unsafe preserved reviewer frontmatter) silently emits no entry here;
    // `finishPreview`'s diff loop iterates `entries`, not the scaffoldable
    // path list, so a read-but-not-emitted path is simply not diffed.
    const codexReviewerContent = deriveCodexReviewerSkillContent(reviewerContent, slug);
    if (codexReviewerContent !== null) {
      entries.push({
        path: path.join(".agents", "skills", `${slug}-reviewer`, "SKILL.md"),
        kind: "file",
        contents: codexReviewerContent,
      });
    }

    if (options.symlinkAgentsSkills) {
      // A linked directory can make the mirror the source directory itself:
      // creating the link would delete the skill and point at itself.
      const mirror = realPaths[path.join(".agents", "skills", slug)];
      if (!mirror || mirror !== realPaths[path.dirname(skillPath)]) {
        entries.push({
          path: path.join(".agents", "skills", slug),
          kind: "symlink",
          // Issue #895 (fixed pre-existing bug) — a relative symlink target is
          // resolved by the OS relative to the LINK'S OWN DIRECTORY
          // (`.agents/skills`, two segments deep), not the link's own full path
          // including its own name. The previous three-".." target instead
          // landed one level ABOVE the repo root (verified: a real symlink
          // created with the old target failed to resolve at all in a repro —
          // `symlinkAgentsSkills` mode was silently producing a dangling link
          // for every project that used it, never caught by any existing test,
          // none of which checked whether the link actually resolved to real
          // content). This repo's own hand-made
          // `.agents/skills/mullion-review-invariants` symlink is the ground
          // truth this now matches: `../../.claude/skills/<slug>`, two levels
          // up from `.agents/skills`, then down into `.claude/skills/<slug>`.
          target: path.join("..", "..", ".claude", "skills", slug),
        });
      }
    } else {
      // Always (re-)written, regardless of skillAlreadyExists — this mirror
      // has no independent identity of its own to preserve; it exists only
      // to carry whatever `.claude/skills/<slug>/SKILL.md`'s content
      // resolved to above, in file form for codex/agy's own project-scope
      // discovery.
      entries.push({
        path: path.join(".agents", "skills", slug, "SKILL.md"),
        kind: "file",
        contents: skillContent,
      });

      // Two plain-file copies drift when a formatter touches only one: a
      // `.prettierignore` covering `.claude/` but not `.agents/` (or the
      // reverse) makes `prettier --write` rewrite just the other. Offer the
      // missing ignore line, in a marked region of its own, as part of the
      // diff. Judged on the file without that region, so a re-run is stable.
      const existingPrettierIgnore = existingFiles[".prettierignore"];
      if (existingPrettierIgnore !== undefined) {
        const missing = missingPrettierIgnoreDir(
          stripMarkedRegion(
            existingPrettierIgnore,
            PRETTIER_IGNORE_MARKER_START,
            PRETTIER_IGNORE_MARKER_END,
          ),
        );
        if (missing) {
          entries.push({
            path: ".prettierignore",
            kind: "file",
            contents: upsertMarkedRegion(
              existingPrettierIgnore,
              PRETTIER_IGNORE_MARKER_START,
              PRETTIER_IGNORE_MARKER_END,
              `${missing}/`,
            ),
          });
        }
      }
    }
  }

  const dockConfigPath = path.join(".crs", "dock.json");
  if (options.includeDockConfig && existingFiles[dockConfigPath] === undefined) {
    const emptyControls: DockControl[] = [];
    entries.push({
      path: dockConfigPath,
      kind: "file",
      contents: JSON.stringify({ controls: emptyControls }, null, 2) + "\n",
    });
  }

  return entries;
}
