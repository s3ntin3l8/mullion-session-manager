// Conventional Commits titles (`type(scope)!: summary`), for the board's Type and
// Area filters (#4224). The area of a task is its title's scope.

export const COMMIT_TYPES = [
  "feat",
  "fix",
  "docs",
  "test",
  "ci",
  "chore",
  "refactor",
  "perf",
  "build",
  "style",
  "revert",
] as const;

export type CommitType = (typeof COMMIT_TYPES)[number];

export interface ConventionalTitle {
  type: CommitType;
  /** Lower-cased, so one area is not listed twice. Null without a scope. */
  scope: string | null;
  breaking: boolean;
  summary: string;
}

const TITLE = /^\s*([a-z]+)(?:\(([^()]*)\))?(!)?:\s+(\S.*)$/i;

/** Null for a title that is not one, including an unknown type. */
export function parseConventionalTitle(title: string): ConventionalTitle | null {
  const match = TITLE.exec(title);
  if (!match) return null;
  const [, rawType, rawScope, bang, summary] = match;
  const type = COMMIT_TYPES.find((t) => t === rawType.toLowerCase());
  if (!type) return null;
  const scope = rawScope?.trim().toLowerCase() || null;
  return { type, scope, breaking: bang === "!", summary: summary.trim() };
}
