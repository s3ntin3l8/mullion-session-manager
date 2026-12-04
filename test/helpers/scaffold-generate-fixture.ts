// Shared fixture for the test/services/scaffold-generate*.test.ts suites: a
// well-formed generation turn's output, as parseGeneratedOutput expects it.
import { CODEX_REVIEWER_DELEGATION_CLAUSE } from "../../src/services/mullion-scaffold.js";

export function validOutput(slug: string, extra = ""): string {
  return (
    `some preamble the parser should ignore\n` +
    `<<<MULLION_SKILL_START>>>\n---\nname: ${slug}\n---\nReal invariant.\n<<<MULLION_SKILL_END>>>\n` +
    // Issue #943 — the description line carries CODEX_REVIEWER_DELEGATION_CLAUSE
    // verbatim, same as every real generated reviewer must, now that
    // parseGeneratedOutput enforces it (see the dedicated describe block
    // below for the negative case).
    `<<<MULLION_REVIEWER_START>>>\n---\nname: ${slug}-reviewer\ndescription: "Review changes. ${CODEX_REVIEWER_DELEGATION_CLAUSE}"\n---\nRead .claude/skills/${slug}/SKILL.md first.\n<<<MULLION_REVIEWER_END>>>\n` +
    `<<<MULLION_SCAFFOLD_REGION_START>>>\nThe skill lives at .claude/skills/${slug}/SKILL.md.\n<<<MULLION_SCAFFOLD_REGION_END>>>\n` +
    extra
  );
}
