// What kind of problem a review finding is, next to how severe the reviewer
// said it was. Reviewers file real defects as `suggestion`, which never blocks
// (it is collected for a later sweep), so a suggestion they also tag `defect`
// counts as a warning.

const FINDING_KINDS = ["defect", "test", "docs", "nit"] as const;

export type FindingKind = (typeof FINDING_KINDS)[number];

/** A missing or unknown value is `null`, which changes nothing. */
export function normalizeFindingKind(raw: unknown): FindingKind | null {
  return FINDING_KINDS.find((k) => k === raw) ?? null;
}

/** The kinds an approval may leave unapplied, to be collected for a sweep. */
export type CollectableKind = Extract<FindingKind, "test" | "docs" | "nit"> | "other";

export function isCollectableKind(kind: unknown): kind is CollectableKind {
  return kind === "test" || kind === "docs" || kind === "nit" || kind === "other";
}

/** The suggestion tag opening a PR comment's body, in the form
 * `severityPrefix` writes; a bare `[suggestion]` is `other`. A comment tagged
 * with anything else, a higher severity included, or with nothing has no kind
 * here. */
export function collectableKindOfComment(body: string): CollectableKind | null {
  const tag = /^\s*\[(suggestion(?: · (?:test|docs|nit))?|docs|nit)\]/.exec(body)?.[1];
  if (!tag) return null;
  return tag === "suggestion" ? "other" : (tag.replace("suggestion · ", "") as CollectableKind);
}

/** `ReviewFinding`'s two rating fields, spelled out so this module imports
 * nothing from `task-prompt.ts`, which imports it. */
interface Rated {
  severity: "critical" | "warning" | "suggestion" | null;
  kind?: FindingKind | null;
}

/** The severity the verdict and the rendered section go by. The finding keeps
 * the reviewer's own `severity`. */
export function effectiveSeverity(f: Rated): Rated["severity"] {
  return f.severity === "suggestion" && f.kind === "defect" ? "warning" : f.severity;
}

/** Which rendered-markdown section a finding belongs under — mapped
 * mechanically, never left to the LLM to decide. `null` severity (a reviewer
 * that gave none at all) goes to Warnings, not Suggestions: a severity-less
 * finding from a reviewer that asked for changes isn't necessarily a nit. */
export function findingSection(f: Rated): "critical" | "warnings" | "suggestions" {
  const severity = effectiveSeverity(f);
  if (severity === "critical") return "critical";
  if (severity === "suggestion") return "suggestions";
  return "warnings";
}

/** `"[severity · kind] "`, with `→ warning` on a promoted suggestion so the
 * promotion shows even where there are no section headings. Shared by the
 * bullet form and `task-github-sync.ts`'s inline-anchor comment body. */
export function severityPrefix(f: Rated): string {
  const effective = effectiveSeverity(f);
  const severity = effective === f.severity ? (f.severity ?? "") : `${f.severity} → ${effective}`;
  const label = [severity, f.kind ?? ""].filter(Boolean).join(" · ");
  return label ? `[${label}] ` : "";
}

/** The findings-JSON explanation `buildReviewPrompt` carries. */
export const FINDING_KIND_PROMPT_LINES = [
  "`kind` says what sort of problem a finding is:",
  '- "defect" — a concrete wrong behaviour: a crash, data loss, a race, a security',
  "  hole, a wrong result.",
  '- "test" — missing coverage, or a test that would not fail if the code broke.',
  '- "docs" — docs, comments, wording.',
  '- "nit" — style or a preference.',
  'A "suggestion" with kind "defect" counts as a warning and sends the task back.',
];

/** For a follow-up review, whose "blocks only if critical" rule the promotion
 * would otherwise override. */
export const FINDING_KIND_FOLLOW_UP_LINES = [
  "Leave `kind` off a suggestion you file under that rule: tagged",
  '"defect" it would count as a warning and block.',
];
