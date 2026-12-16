// Parsing of a scaffold generation turn's stdout, split out of
// scaffold-generate.ts (issue #3888) so that file stays under the line ceiling.

import { isDropDisposition, type ExistingInstructionsMode } from "../shared/constants.js";
import type { ScaffoldConflict } from "../shared/types.js";
import { stripMarkedRegion, topLevelLines } from "./marked-region.js";
import {
  CODEX_REVIEWER_DELEGATION_CLAUSE,
  MULLION_REGION_PLACEHOLDER,
  SCAFFOLD_REGION_END,
  SCAFFOLD_REGION_START,
  scaffoldSkillPath,
} from "./mullion-scaffold.js";
import {
  AGENTS_MD_END,
  AGENTS_MD_START,
  CONFLICTS_END,
  CONFLICTS_START,
  CONTRIBUTING_APPEND_END,
  CONTRIBUTING_APPEND_START,
} from "./scaffold-generate-prompt.js";
import {
  GENERATED_REGION_END,
  GENERATED_REGION_START,
  REVIEWER_END,
  REVIEWER_START,
  SKILL_END,
  SKILL_START,
  type MissingCitedPaths,
} from "./scaffold-cited-paths.js";
import { parseSkillFrontmatter } from "./skills.js";

export class GenerationOutputError extends Error {
  constructor(detail: string) {
    super(`Generation agent's output could not be used: ${detail}`);
    this.name = "GenerationOutputError";
  }
}

const CONFLICT_KINDS = ["contradicts", "duplicates", "misplaced"] as const;
export type ConflictKind = (typeof CONFLICT_KINDS)[number];

export interface GeneratedScaffoldContent {
  /** Absent on an instructions-only pass (the skill and reviewer already exist
   * and are not being refreshed, so the turn was not asked for them). */
  skill?: string;
  reviewer?: string;
  scaffoldRegion: string;
  /** Issue #1144, #1159 — whether the generation turn actually ran inside a
   * bwrap sandbox. `false` when sandboxing was opted out via
   * MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED, when bwrap is unusable and
   * the agent is claude/codex (agy/opencode fail-closed instead, never
   * reaching this point unsandboxed), or when a remote host is running an
   * agent build older than 0.3.11 that omits `sandboxed` from
   * `GenerationTurnResult` (defaulted conservatively to `false`; see that
   * type's doc comment). Surfaced in the /setup/generate response so the
   * primary/UI can warn the user. */
  sandboxed: boolean;
  /** Issue #2554 — whether the read canary verified that the agent read the
   * repo. `true` for a local turn (the canary wraps every one); for a remote
   * turn it is `false` when the agent build predates the canary and omitted
   * `canary` from `GenerationTurnResult`. Only `false` is a signal. */
  canary?: boolean;
  /** Issue #1145 — post-generation heuristic: when the generated content
   * references concrete file paths but none of them appear to be real
   * repo-specific paths, this is `true`. A signal, not a hard failure —
   * the caller surfaces it as a warning; tightening to a failure is a
   * follow-up once confidence is high. Absent (undefined) when validation
   * was not run.
   *
   * Only surfaced via `/setup/generate`'s response — ProjectSetupPanel's
   * agent-path Generate button shows it as a warning. `/setup/preview`
   * never carries it: the preview step runs no generation, so it can't know
   * the output yet. */
  possiblyGeneric?: boolean;
  /** Issue #2532 — how many of the cited repo paths do not exist in the
   * scratch worktree; the Generate banner quotes it. */
  missingCitedPaths?: MissingCitedPaths;
  /** `existingInstructions: "restructure"` only — the agent's proposed
   * AGENTS.md, containing exactly one `MULLION_REGION_PLACEHOLDER` line.
   * computeScaffold splices Mullion's region over that line. */
  agentsMdBody?: string;
  /** `restructure` only — procedural text the agent moved out of AGENTS.md,
   * appended to CONTRIBUTING.md inside its own marked region. Never replaces
   * anything already in CONTRIBUTING.md. */
  contributingAppend?: string;
  /** `report` and `restructure` — findings for a human; nothing is written for
   * them. In restructure these are passages outside AGENTS.md left unchanged. */
  conflicts?: ScaffoldConflict[];
  /** `report` and `restructure` — lines the agent returned that were not shown: not valid
   * JSON objects of the expected shape, or valid but past the 50-entry cap. */
  droppedConflictLines?: number;
  /** `restructure` only — heuristic: the rewrite looks like it lost more than
   * it should have (see `assessRewrite`). A signal for the reviewer, not a
   * failure. */
  possiblyLossy?: boolean;
}

function extractSection(raw: string, start: string, end: string, label: string): string {
  const startIdx = raw.indexOf(start);
  if (startIdx === -1) {
    throw new GenerationOutputError(`missing ${label} section (no ${start} marker found)`);
  }
  const contentStart = startIdx + start.length;
  const endIdx = raw.indexOf(end, contentStart);
  if (endIdx === -1) {
    throw new GenerationOutputError(`missing ${label} section (no matching ${end} marker found)`);
  }
  const content = raw.slice(contentStart, endIdx).trim();
  if (content.length === 0) {
    throw new GenerationOutputError(`${label} section was empty`);
  }
  return content + "\n";
}

/** Parses the generation agent's raw stdout into the three target-file
 * contents, and enforces two cross-cutting invariants a prompt instruction
 * alone can't guarantee — checked here, not left to hope, so a generation
 * pass that drifts fails loudly instead of silently shipping broken
 * content: (1) the reviewer body must actually name the skill's real path,
 * not just have been ASKED to (issue's "skill<->reviewer relationship must
 * be explicit" section); (2) the reviewer's `description:` frontmatter
 * field specifically must carry the CODEX_REVIEWER_DELEGATION_CLAUSE
 * verbatim (issue #943) — without it, the generated reviewer's codex
 * mirror exists on disk but is never actually discoverable by codex's
 * `spawn_agent` delegation. */
export function parseGeneratedOutput(
  raw: string,
  slug: string,
  instructions?: {
    mode?: ExistingInstructionsMode;
    originalAgentsMd?: string;
    /** Issue #2320 — the turn was not asked for a skill or reviewer. */
    instructionsOnly?: boolean;
    /** Issue #2473 — no pointer paragraph was asked for either. */
    noPointer?: boolean;
  },
): GeneratedScaffoldContent {
  const noPointer = instructions?.noPointer === true;
  const instructionsOnly = instructions?.instructionsOnly === true || noPointer;
  const skill = instructionsOnly ? undefined : extractSection(raw, SKILL_START, SKILL_END, "skill");
  const reviewer = instructionsOnly
    ? undefined
    : extractSection(raw, REVIEWER_START, REVIEWER_END, "reviewer");
  const scaffoldRegion = noPointer
    ? ""
    : extractSection(raw, GENERATED_REGION_START, GENERATED_REGION_END, "scaffold region");

  const skillPath = scaffoldSkillPath(slug);
  if (reviewer !== undefined && !reviewer.includes(skillPath)) {
    throw new GenerationOutputError(
      `reviewer content never references the skill's own path (${skillPath}) — ` +
        `regenerate rather than commit a reviewer with no real cross-reference`,
    );
  }
  // Hermes review, PR #1188 — the original version of this check tested
  // the clause against the WHOLE reviewer section (`reviewer.includes(...)`),
  // but discoverability depends only on the `description:` frontmatter
  // field: that's the one thing deriveCodexReviewerSkillContent
  // (mullion-scaffold.ts) actually copies into the codex mirror. A
  // generation pass that put the clause in the reviewer's BODY text but
  // not its description would have passed the old check while still
  // shipping an undiscoverable mirror — exactly the silent failure this
  // fail-loud gate exists to prevent. Parsing the frontmatter and
  // checking its description specifically closes that gap; a reviewer
  // whose frontmatter doesn't even parse is rejected too, since that
  // would silently drop the codex mirror downstream regardless of what
  // its body says (mullion-scaffold.ts's own doc comment on
  // deriveCodexReviewerSkillContent).
  const parsedReviewer = reviewer === undefined ? null : parseSkillFrontmatter(reviewer);
  if (
    reviewer !== undefined &&
    (!parsedReviewer || !parsedReviewer.description.includes(CODEX_REVIEWER_DELEGATION_CLAUSE))
  ) {
    throw new GenerationOutputError(
      `reviewer content's description frontmatter field never includes the required ` +
        `codex-delegation clause ("${CODEX_REVIEWER_DELEGATION_CLAUSE}") — regenerate rather ` +
        `than commit a reviewer codex's spawn_agent delegation can't discover`,
    );
  }

  const base: GeneratedScaffoldContent = {
    skill,
    reviewer,
    scaffoldRegion,
    sandboxed: false,
    canary: true,
    possiblyGeneric: false,
  };
  const mode = instructions?.mode ?? "keep";
  // The skill and reviewer bodies are free text and may legitimately quote
  // these section markers (Mullion's own repo contains them), so the extra
  // sections are looked for only AFTER the scaffold-region section the prompt
  // asks to come first, never in the text before it.
  const regionEnd = raw.indexOf(GENERATED_REGION_END, raw.indexOf(GENERATED_REGION_START));
  const afterRegion = regionEnd === -1 ? raw : raw.slice(regionEnd + GENERATED_REGION_END.length);
  // Where to look for one of the extra sections. Normally after the scaffold
  // region. A complete but misordered answer (the section placed earlier) is
  // still found when its start marker occurs exactly once in the whole output:
  // that loses nothing, and a skill that merely quotes the markers still can't
  // outrank a section the agent wrote itself, because then the marker occurs
  // in `afterRegion` too (or twice overall).
  const haystackFor = (start: string): string =>
    afterRegion.includes(start) || raw.split(start).length - 1 !== 1 ? afterRegion : raw;
  if (mode === "report") {
    // The prompt always asks for this section (the word `none` when there is
    // nothing), so an absent or empty one is a protocol violation, not "no
    // conflicts": reading it as an empty list would show an all-clear.
    const conflictsSection = optionalSection(
      haystackFor(CONFLICTS_START),
      CONFLICTS_START,
      CONFLICTS_END,
    );
    if (conflictsSection === null) {
      throw new GenerationOutputError(
        "the conflicts section is missing or empty (the agent should have written `none` if " +
          "there were none) — regenerate rather than read that as 'no conflicts'",
      );
    }
    const { conflicts, dropped } = parseConflicts(conflictsSection);
    return { ...base, conflicts, droppedConflictLines: dropped };
  }
  if (mode === "restructure") {
    const agentsMdBody = parseRestructuredAgentsMd(haystackFor(AGENTS_MD_START));
    const appendRaw = optionalSection(
      haystackFor(CONTRIBUTING_APPEND_START),
      CONTRIBUTING_APPEND_START,
      CONTRIBUTING_APPEND_END,
    );
    const contributingAppend =
      appendRaw && !/^none\.?$/i.test(appendRaw) ? appendRaw + "\n" : undefined;
    if (contributingAppend && MULLION_MARKER_RE.test(contributingAppend)) {
      throw new GenerationOutputError(
        "the CONTRIBUTING append carries a Mullion marker — regenerate rather than commit it",
      );
    }
    // Optional here: absent means nothing to report.
    const { conflicts, dropped } = parseConflicts(
      optionalSection(haystackFor(CONFLICTS_START), CONFLICTS_START, CONFLICTS_END),
      { openKinds: true },
    );
    return {
      ...base,
      agentsMdBody,
      contributingAppend,
      conflicts,
      droppedConflictLines: dropped,
      possiblyLossy: assessRewrite(
        instructions?.originalAgentsMd ?? "",
        agentsMdBody,
        contributingAppend,
      ),
    };
  }
  return base;
}

/** Like `extractSection`, but a section that is absent or empty is `null`
 * rather than an error. A section that STARTS and never ends is still an
 * error: it means the output was cut off mid-way. */
function optionalSection(raw: string, start: string, end: string): string | null {
  const startIdx = raw.indexOf(start);
  if (startIdx === -1) return null;
  const contentStart = startIdx + start.length;
  const endIdx = raw.indexOf(end, contentStart);
  if (endIdx === -1) {
    throw new GenerationOutputError(`unterminated section (no matching ${end} marker found)`);
  }
  const content = raw.slice(contentStart, endIdx).trim();
  return content.length > 0 ? content : null;
}

/** Any Mullion region marker, whatever its name or case. Mullion itself only
 * matches its own exact, case-sensitive markers, but one that merely looks
 * like one would still confuse the sync checker and a human reader. */
const MULLION_MARKER_RE = /mullion:[\w-]+:(start|end)/i;

const MAX_CONFLICTS = 50;
const MAX_CONFLICT_EXCERPT = 200;
const MAX_CONFLICT_NOTE = 400;

/** One JSON object per line; a line that is not a valid, correctly-shaped
 * object is counted and dropped rather than failing a turn that already spent
 * minutes of agent time. */
export function parseConflicts(
  section: string | null,
  opts: { openKinds?: boolean } = {},
): {
  conflicts: ScaffoldConflict[];
  dropped: number;
} {
  const conflicts: ScaffoldConflict[] = [];
  let dropped = 0;
  if (!section || /^none\.?$/i.test(section.trim())) return { conflicts, dropped };
  for (const line of section.split("\n")) {
    const text = line.trim();
    if (text.length === 0 || /^```/.test(text)) continue;
    try {
      const v = JSON.parse(text) as Record<string, unknown>;
      if (
        typeof v.file === "string" &&
        typeof v.excerpt === "string" &&
        typeof v.note === "string" &&
        typeof v.kind === "string" &&
        (opts.openKinds
          ? v.kind.trim().length > 0
          : (CONFLICT_KINDS as readonly string[]).includes(v.kind))
      ) {
        if (conflicts.length < MAX_CONFLICTS) {
          const disposition = isDropDisposition(v.disposition) ? v.disposition : undefined;
          conflicts.push({
            file: v.file.slice(0, 200),
            excerpt: v.excerpt.slice(0, MAX_CONFLICT_EXCERPT),
            kind: v.kind.slice(0, 40),
            note: v.note.slice(0, MAX_CONFLICT_NOTE),
            ...(disposition ? { disposition } : {}),
          });
        } else {
          // Valid, but past the cap: counted so the UI can say some were left out.
          dropped += 1;
        }
        continue;
      }
    } catch {
      // fall through to the drop below
    }
    dropped += 1;
  }
  return { conflicts, dropped };
}

/** Validates the agent's proposed AGENTS.md. The prompt asks for these
 * properties; a prompt alone can't guarantee them, so they are checked here
 * and a violation fails the turn loudly instead of committing a file that
 * would carry two regions or no region. */
function parseRestructuredAgentsMd(raw: string): string {
  const body = extractSection(raw, AGENTS_MD_START, AGENTS_MD_END, "restructured AGENTS.md");
  const occurrences = body.split(MULLION_REGION_PLACEHOLDER).length - 1;
  const lines = body.split("\n");
  const top = topLevelLines(lines);
  // A placeholder inside a code fence, an HTML comment or frontmatter would
  // have Mullion's region (whose conventions text may itself contain a fence)
  // spliced into that block.
  const placeholderLines = lines.filter(
    (l, i) => top[i] && l.trim() === MULLION_REGION_PLACEHOLDER,
  );
  if (occurrences !== 1 || placeholderLines.length !== 1) {
    throw new GenerationOutputError(
      `restructured AGENTS.md must contain ${MULLION_REGION_PLACEHOLDER} exactly once, on its own ` +
        `top-level line, outside any code block or comment (found ${occurrences}) — regenerate`,
    );
  }
  if (MULLION_MARKER_RE.test(body)) {
    throw new GenerationOutputError(
      "restructured AGENTS.md carries a Mullion marker of its own — it must use only the " +
        "placeholder line; regenerate",
    );
  }
  if (/^##\s+Workflow Conventions\s*$/im.test(body)) {
    throw new GenerationOutputError(
      "restructured AGENTS.md has its own '## Workflow Conventions' section — Mullion's region " +
        "supplies that; regenerate",
    );
  }
  return body;
}

function normalizeForCompare(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Heuristic (issue #2316): did the rewrite lose more than a restructure
 * should? True when the rewrite plus anything moved to CONTRIBUTING.md is
 * under 30% of the original's size (Mullion's own region, which the original
 * may already carry, is excluded from the original), or when the original
 * has at least four `##` sections and more than 60% of their titles appear
 * nowhere in the rewrite or the moved text. Dropping the workflow rules is
 * the point of a restructure, so a single vanished section is expected; this
 * only catches wholesale loss. A signal for the reviewer, never a failure. */
export function assessRewrite(
  originalAgentsMd: string,
  rewrite: string,
  contributingAppend?: string,
): boolean {
  const original = stripMarkedRegion(originalAgentsMd, SCAFFOLD_REGION_START, SCAFFOLD_REGION_END);
  if (original.trim().length === 0) return false;
  const kept = rewrite.replace(MULLION_REGION_PLACEHOLDER, "") + (contributingAppend ?? "");
  if (kept.trim().length < original.trim().length * 0.3) return true;
  const lines = original.split("\n");
  const top = topLevelLines(lines);
  const titles = lines
    .filter((l, i) => top[i] && /^##\s+\S/.test(l))
    .map((l) => normalizeForCompare(l.replace(/^##\s+/, "")))
    .filter((t) => t.length > 0);
  if (titles.length < 4) return false;
  const haystack = normalizeForCompare(kept);
  const vanished = titles.filter((t) => !haystack.includes(t)).length;
  return vanished / titles.length > 0.6;
}
