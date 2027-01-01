// Issue #4346 — the shell code that brings a background session's test worker
// variables up to date before a command runs. It runs in every command shell,
// so: builtins only (no process), no output, no failure even with `set -e` or
// `set -u`, and the file's content is checked to be a number, never evaluated.
//
// MULLION_WORKERS_SET is the number Mullion last set; a variable that no longer
// holds it was set by someone else. MULLION_WORKERS_KEEP names those, so that a
// later number which happens to equal theirs does not claim them.

const WORKERS_FUNCTION_BODY = `
  local n='' more='' set="\${MULLION_WORKERS_SET-}" file="\${MULLION_WORKERS_FILE-}" keep jobs
  if [ -z "$set" ] || [ ! -f "$file" ] || [ ! -r "$file" ]; then return 0; fi
  { { IFS= read -r n || :; if IFS= read -r more || [ -n "$more" ]; then n=''; fi; } < "$file"; } 2>/dev/null || return 0
  case "$n" in ''|0*|*[!0123456789]*) return 0 ;; esac
  if [ "$n" = "$set" ]; then return 0; fi
  keep=" \${MULLION_WORKERS_KEEP-} "
  if [ "\${VITEST_MAX_WORKERS-}" != "$set" ]; then
    if [ -n "\${VITEST_MAX_WORKERS-}" ]; then keep="$keep vitest "; fi
  else
    case "$keep" in *' vitest '*) ;; *) export VITEST_MAX_WORKERS="$n" ;; esac
  fi
  if [ "\${PYTEST_XDIST_AUTO_NUM_WORKERS-}" != "$set" ]; then
    if [ -n "\${PYTEST_XDIST_AUTO_NUM_WORKERS-}" ]; then keep="$keep pytest "; fi
  else
    case "$keep" in *' pytest '*) ;; *) export PYTEST_XDIST_AUTO_NUM_WORKERS="$n" ;; esac
  fi
  jobs="-j $set -l \${MULLION_HOST_CORES-}"
  if [ "\${MAKEFLAGS-}" != "$jobs" ]; then
    if [ -n "\${MAKEFLAGS-}" ]; then keep="$keep make "; fi
  else
    case "$keep" in *' make '*) ;; *) export MAKEFLAGS="-j $n -l \${MULLION_HOST_CORES-}" ;; esac
  fi
  export MULLION_WORKERS_KEEP="$keep" MULLION_WORKERS_SET="$n"
  return 0
`;

function workersSnippet(prelude: string): string {
  return (
    'if [ -n "${MULLION_WORKERS_FILE-}" ]; then\n' +
    `_mullion_workers() {${prelude}${WORKERS_FUNCTION_BODY}}\n` +
    "_mullion_workers\n" +
    "unset -f _mullion_workers\n" +
    "fi\n"
  );
}

/**
 * Puts the directories of `MULLION_PATH_PREPEND` (the `gh` wrapper, `mic-bin`)
 * first on PATH again: a user's profile may have put another `gh` ahead of
 * them. Same rules as above; the value is only ever used as directories.
 */
export const PATH_PREPEND_SNIPPET =
  'if [ -n "${MULLION_PATH_PREPEND-}" ]; then\n' +
  '  case "${PATH-}:" in "$MULLION_PATH_PREPEND:"*) ;; *) PATH="$MULLION_PATH_PREPEND${PATH:+:$PATH}" ;; esac\n' +
  "fi\n";

/** Appended to the zsh shim's `.zshenv`. */
export const ZSH_WORKERS_SNIPPET = workersSnippet("\n  emulate -L zsh");

/**
 * The file `BASH_ENV` names. The user's own `BASH_ENV` runs first. Bash expands
 * that value before reading it, so the same is done here: a leading `~` or
 * `~user` first, then `$` and backticks in the rest.
 */
export const BASH_ENV_CONTENT =
  'if [ -n "${MULLION_USER_BASH_ENV-}" ]; then\n' +
  "  _mullion_env=$MULLION_USER_BASH_ENV _mullion_home=''\n" +
  // Only a name's characters reach `eval`. An unknown user stays as written.
  "  case \"$_mullion_env\" in '~'*)\n" +
  "    _mullion_tilde=${_mullion_env%%/*}\n" +
  '    case "${_mullion_tilde#?}" in *[!A-Za-z0-9_.+-]*) ;; *)\n' +
  '      _mullion_env=${_mullion_env#"$_mullion_tilde"}\n' +
  '      eval "_mullion_home=$_mullion_tilde" ;;\n' +
  "    esac ;;\n" +
  "  esac\n" +
  '  case "$_mullion_env" in *\'$\'*|*\'`\'*) eval "_mullion_env=\\"$_mullion_env\\"" ;; esac\n' +
  "  _mullion_env=$_mullion_home$_mullion_env\n" +
  // Bash reads a bare name from the working directory; `.` would search PATH.
  '  case "$_mullion_env" in */*|*\\\\*) ;; *) _mullion_env="./$_mullion_env" ;; esac\n' +
  '  if [ -f "$_mullion_env" ]; then . "$_mullion_env"; fi\n' +
  "  unset _mullion_env _mullion_home _mullion_tilde\n" +
  "fi\n" +
  PATH_PREPEND_SNIPPET +
  workersSnippet("");
