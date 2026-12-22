/**
 * The follow-up-issue bullet of the Task Master preamble.
 *
 * Split out of `task-prompt.ts` (file-length limit). A worker that skips or
 * defers a Scope item files an issue for it; this is the wording that tells it
 * to write that issue the way the `mullion-taskmaster-issues` skill describes,
 * with the rules a worker needs even if it never opens the skill. It names no
 * repo-specific command, like the rest of the preamble.
 */

/** The slice of a task's parent epic the bullet needs. */
export interface FollowUpParent {
  number: number;
  repo: string;
}

export interface FollowUpIssueOptions {
  /** The task's parent epic, when it has one; the epic sentence is omitted
   * for `null`/`undefined`. */
  parent?: FollowUpParent | null;
  /** `app.config.MULLION_TASK_LABEL`. Absent ⇒ the bullet says "the repo's
   * Task Master label" and names no label. */
  issueLabel?: string;
}

export function followUpIssueLines(opts: FollowUpIssueOptions): string[] {
  const { parent, issueLabel } = opts;
  const label = issueLabel
    ? `the Task Master label (\`--label ${issueLabel}\`)`
    : "the repo's Task Master label";
  const lines = [
    "- When you skip or defer a Scope item of the issue, file a follow-up issue for it",
    "  before you end your turn (`gh issue create`) and name it on the line, as",
    "  `Deferred: <what> (#<number>)`. Read the `mullion-taskmaster-issues` skill",
    "  before you file it and write the issue the way that skill describes. Even if",
    "  you never open it, the issue must have:",
    "  - a Conventional Commits `type(scope): summary` title, using this repo's own",
    "    scope vocabulary;",
    `  - ${label}, so Task Master can pick it up;`,
    "  - a body that stands on its own: paste the context that matters from this",
    "    task's issue and your diff instead of pointing at `#N`, because the next",
    "    worker sees only the issue text, not what `#N` says;",
    "  - Scope, acceptance criteria someone could pick up on their own, and an Out",
    "    of scope line;",
    "  - in a repo with `visual/scenes.json`, a visual-expect marker.",
  ];
  if (parent) {
    lines.push(
      `  Attach the new issue as a sub-issue of epic #${parent.number} in ${parent.repo}.`,
    );
  }
  lines.push(
    "  Do not attach it as a sub-issue of this task's own issue: that would park this",
    "  task. A skipped item with no issue behind it is treated by the reviewer as",
    "  not done. If you cannot file one (issues are disabled, or you have no",
    "  permission to), say so on a `Decision:` line instead, with why.",
  );
  return lines;
}
