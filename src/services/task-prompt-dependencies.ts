// The dependency sentences of the worker preamble (task-prompt.ts's
// buildTaskMasterPreamble), inside its verification-gate bullet: one for a
// project with no setup recipe, one for a project whose recipe Mullion runs
// beside the worker (#4359).

export const FRESH_WORKTREE_DEPENDENCY_LINES = [
  "  actually ran, and say so plainly if you skipped something. A fresh worktree",
  "  has no installed dependencies: if the checks need them, install them with the",
  "  repo's own package manager and lockfile (for example `npm ci`), never with",
  "  sudo or the system package manager. A syntax-only check, or a check command",
  "  that failed to start, does not count as a check. If a check truly cannot run",
  "  here, record it on a `Not run locally:` line instead of reporting the work",
  "  as verified.",
];

export const SETUP_RECIPE_DEPENDENCY_LINES = [
  "  actually ran, and say so plainly if you skipped something. Mullion is",
  "  installing this worktree's dependencies in the background: do not start an",
  "  install while it runs, even if the repo's docs say a fresh worktree needs",
  "  one. Read the code and plan meanwhile. Before the first command that needs",
  "  dependencies, run `mullion project setup --wait`. On `ok`, do not reinstall.",
  "  On `failed`, `timeout` or `none`, check whether the dependencies are there",
  "  and install them if not, with the repo's own package manager and lockfile",
  "  (for example `npm ci`), never with sudo or the system package manager. On",
  "  `running` the wait's own limit passed: wait again. A syntax-only check, or a",
  "  check command that failed to start, does not count as a check. If a check",
  "  truly cannot run here, record it on a `Not run locally:` line instead of",
  "  reporting the work as verified.",
];
