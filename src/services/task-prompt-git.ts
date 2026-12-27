// The git instructions Task Master's worker prompts share (task-prompt.ts).

/** A person may have pushed to the pull request branch since the worker's last
 * turn (#4409): every prompt that sends it back says to pick that up first. */
export function fetchBranchHint(branchName: string): string {
  return (
    `Run \`git fetch origin\` first. If \`origin/${branchName}\` has commits you lack, rebase ` +
    'onto that first so the push does not drop them (a "do not switch, rebase onto, or create ' +
    'another branch" rule is about branch identity, not this update of your own branch)'
  );
}

/** The files a mechanical rebase stopped on, as the prompt reports them. */
export interface RebaseConflictInfo {
  paths: string[];
  /** The subset that is generated output (a head containing "Code generated"). */
  generated?: string[];
}

/**
 * The rebase hints both conflict prompts share: the conflicted paths when
 * known, the rule for a generated file, and the migration-number check. A
 * conflict is always resolved by rebasing, never by merging the base branch in.
 */
export function rebaseConflictHints(baseRef: string, conflicts?: RebaseConflictInfo): string {
  const listed = conflicts?.paths ?? [];
  const generated = conflicts?.generated ?? [];
  const paths =
    listed.length > 0
      ? `The rebase stopped on: ${listed.map((p) => `\`${p}\``).join(", ")}.\n\n`
      : "";
  const generatedNote =
    generated.length > 0
      ? `These conflicted files are generated ("Code generated" in their header): ${generated
          .map((p) => `\`${p}\``)
          .join(", ")}. Do not hand-merge them: resolve the source they are generated from, ` +
        "then regenerate them with the repo's generator.\n\n"
      : "";
  return (
    paths +
    generatedNote +
    'Any file whose header says "Code generated" is generated output: resolve its source, ' +
    "regenerate it with the repo's generator, and do not hand-merge it.\n\n" +
    "After the rebase, check for duplicate numeric prefixes in migration directories: " +
    `\`git ls-tree --name-only origin/${baseRef} <migrations dir>/\` against the same on your branch ` +
    "(and `git ls-tree --name-only HEAD <migrations dir>/`). If your branch's migration number " +
    "is now taken on the base, renumber your migration(s) past the base's highest.\n\n" +
    "Never merge the base branch into this branch: always rebase, so history stays linear and " +
    "the diff holds only this task's own changes."
  );
}

/** #4621 — what the orchestrator of a feature build does about a conflict with
 * the default branch, in place of the rebase every other task is asked for. */
export function featureMergeInstructions(branch: string, baseRef: string, reason: string): string {
  return (
    `The pull request for ${branch} conflicts with ${baseRef}, so GitHub cannot merge it and ` +
    `runs no checks on it. ${reason}\n\n` +
    `Run \`git fetch origin\`, then merge \`origin/${baseRef}\` into ${branch} in this worktree ` +
    "with a merge commit (`git merge --no-ff`). Never rebase this branch: it holds the merged " +
    `parts, and a rebase would flatten them. If \`origin/${branch}\` has commits you lack, merge ` +
    "them first. Resolve every conflict; regenerate a generated file from its source, and " +
    "renumber a migration whose number the base has since taken.\n\n" +
    "Confirm no conflict markers remain (`git grep -nE '^(<<<<<<<|>>>>>>>)'`), re-run the repo's " +
    "own verification gate and commit everything. Then run `mullion task done` " +
    "(`finish_feature_task`) and end your turn: Mullion pushes the branch and the review runs on " +
    "the result."
  );
}

/** A rebase started while signing was on keeps that choice in its own
 * `gpg_sign_opt` file, which `commit.gpgsign=false` does not override (#4378). */
export const REBASE_SIGNING_HINT =
  "If signing fails on `git rebase --continue`, run `git rebase --abort` and start the rebase " +
  "again.";
