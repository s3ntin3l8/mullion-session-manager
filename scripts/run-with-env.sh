#!/bin/sh
# The launchd launcher — the macOS analogue of the systemd unit's
# EnvironmentFile= + ExecStart= pair (issue #1718, roadmap 8.4).
#
# launchd has no EnvironmentFile, and the systemd unit's EnvironmentFile= is
# exactly what makes the install's .env visible at every start. Inlining the
# .env's values into the plist would freeze them at install time — an
# operator could no longer edit MULLION_ROLE, the auth vars or the frontend
# settings without re-installing. So the plist runs this script instead: it
# reads the .env and execs node, which is what systemd would have done.
#
# The .env is PARSED, not sourced. systemd's EnvironmentFile= parses
# KEY=VALUE literally; `set -a; . "$MULLION_HOME/.env"` would instead EXECUTE
# it — so `MULLION_AGENT_NAME=Studio Mac` would run `Mac` and leave the
# variable unset, and a hand-edited secret holding `$` or a backtick would be
# expanded or executed. Parsing keeps the two paths equivalent.
#
# The paths come from the plist's EnvironmentVariables (MULLION_HOME and
# MULLION_NODE_BIN, plus the PATH that makes `dtach` resolvable — a launchd
# job gets only /usr/bin:/bin:/usr/sbin:/sbin, and a Homebrew dtach lives in
# /opt/homebrew/bin), so nothing here depends on the ambient PATH.

# `export "$key=$value"` assigns the value literally: no word splitting, no
# globbing, no command substitution — the property EnvironmentFile= has.
read_env_file() {
  env_file="$1"
  [ -f "$env_file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "" | \#*) continue ;;
      *=*) ;;
      *) continue ;;
    esac
    key="${line%%=*}"
    value="${line#*=}"
    # A key is a plain name; anything else is not an assignment.
    case "$key" in
      [A-Za-z_]* ) ;;
      *) continue ;;
    esac
    case "$key" in
      *[!A-Za-z0-9_]*) continue ;;
    esac
    # Strip one layer of matching surrounding quotes, the way a dotenv
    # parser does — and leave the contents of the value alone.
    case "$value" in
      \"*\")
        value="${value#\"}"
        value="${value%\"}"
        ;;
      \'*\')
        value="${value#\'}"
        value="${value%\'}"
        ;;
    esac
    export "$key=$value"
  done < "$env_file"
}

read_env_file "$MULLION_HOME/.env"

# Where the server writes its own log. launchd's StandardOutPath/StandardErrorPath
# files are only ever appended to — nothing rotates them, and one grew to
# 835 MB. Because node is exec'd below (so launchd keeps tracking node itself),
# there is no parent to rotate for it: the server rotates its own log instead
# (src/services/log-destination.ts, scripts/rotating-log.mjs: 10 MiB, one
# `.1` generation). It must be a DIFFERENT file from the launchd ones: a
# rename would leave launchd's open descriptor writing into the `.1` file.
# The out/err files keep what is written before the server starts, and crashes.
# Set after the .env is read, so MULLION_ROLE is known; an operator can point
# it elsewhere (or set it empty to log to stdout again) from the .env.
if [ -z "${MULLION_LOG_FILE+x}" ]; then
  MULLION_LOG_FILE="$MULLION_HOME/logs/com.mullion.${MULLION_ROLE:-primary}.log"
  export MULLION_LOG_FILE
fi

# Before that exec, load every native addon this release ships. `npm ci`
# compiles them for whichever node ran it; a later major node upgrade
# (Homebrew's `brew upgrade node`, on the installs whose job runs that node
# directly) leaves the `.node` files on the old ABI, and the server dies on
# `ERR_DLOPEN_FAILED`. launchd's KeepAlive would restart that crash forever.
# Rebuild once per (release directory, Node ABI) instead (issue #4012). The
# `.env` parsing above is untouched: it is still parsed, never sourced.
#
# The list is discovered, not hard-coded: every `build/Release/*.node` under
# `node_modules` (better-sqlite3 and node-pty today, plus anything added
# later). The success path is one node process. A failure that is not an ABI
# mismatch, a rebuild that fails, and a rebuild that was already attempted
# all fall through to the same `exec` — this preflight must never be the
# reason a server does not start.

# How long `npm rebuild` may run before it is killed. Compiling the native
# addons is the slow part; past this, launchd would be stuck not restarting.
NATIVE_REBUILD_TIMEOUT_SECONDS=300

# Load the discovered addons. Returns 0 when they load (or there is nothing
# to load). Returns 1 on any failure, with the child's stderr in
# `_preflight_output` and copied to this script's stderr.
preflight_native_modules() {
  _preflight_output=""
  if [ ! -d node_modules ]; then
    return 0
  fi
  _preflight_list=$(mktemp "${TMPDIR:-/tmp}/mullion-native-list.XXXXXX") || return 0
  find "$PWD/node_modules" -name '*.node' -path '*/build/Release/*' -type f >"$_preflight_list" 2>/dev/null || true
  if [ ! -s "$_preflight_list" ]; then
    rm -f "$_preflight_list"
    return 0
  fi
  # Positional parameters here belong to the function, not the script.
  set --
  while IFS= read -r _preflight_file || [ -n "$_preflight_file" ]; do
    [ -n "$_preflight_file" ] || continue
    set -- "$@" "$_preflight_file"
  done <"$_preflight_list"
  rm -f "$_preflight_list"
  _preflight_err=$(mktemp "${TMPDIR:-/tmp}/mullion-native-err.XXXXXX") || return 0
  # `--input-type=commonjs` so `require` works when the release's package.json
  # says `"type": "module"`. One process loads every addon.
  _preflight_status=0
  "$MULLION_NODE_BIN" --input-type=commonjs -e 'for (const file of process.argv.slice(1)) require(file);' -- "$@" 2>"$_preflight_err" || _preflight_status=$?
  if [ "$_preflight_status" -eq 0 ]; then
    rm -f "$_preflight_err"
    return 0
  fi
  _preflight_output=$(cat "$_preflight_err" 2>/dev/null || true)
  cat "$_preflight_err" >&2
  rm -f "$_preflight_err"
  return 1
}

# True when the preflight output is the ABI mismatch node reports for a
# `.node` file compiled for a different NODE_MODULE_VERSION.
preflight_is_abi_mismatch() {
  case "$_preflight_output" in
    *ERR_DLOPEN_FAILED* | *NODE_MODULE_VERSION*) return 0 ;;
    *) return 1 ;;
  esac
}

# Package names for `npm rebuild`, from the addon paths. `build/Release` sits
# directly under the package (or under `@scope/<name>`).
native_package_names() {
  find "$PWD/node_modules" -name '*.node' -path '*/build/Release/*' -type f 2>/dev/null |
    while IFS= read -r _node_file || [ -n "$_node_file" ]; do
      [ -n "$_node_file" ] || continue
      _pkg_dir=$(dirname "$_node_file")
      _pkg_dir=$(dirname "$_pkg_dir")
      _pkg_dir=$(dirname "$_pkg_dir")
      _parent=$(basename "$(dirname "$_pkg_dir")")
      _base=$(basename "$_pkg_dir")
      case "$_parent" in
        @*) printf '%s/%s\n' "$_parent" "$_base" ;;
        *) printf '%s\n' "$_base" ;;
      esac
    done | LC_ALL=C sort -u
}

# POSIX `timeout`. GNU coreutils' is not on macOS, and scripts/portable.sh is
# bash, which this `sh` script cannot source. Kills the command's children
# too, so a timed-out `npm rebuild` does not leave node-gyp running.
run_with_timeout() {
  _to_seconds=$1
  shift
  _to_marker=$(mktemp "${TMPDIR:-/tmp}/mullion-timeout.XXXXXX") || return 1
  "$@" &
  _to_pid=$!
  (
    _to_waited=0
    while [ "$_to_waited" -lt "$_to_seconds" ] && [ -e "$_to_marker" ]; do
      sleep 1
      _to_waited=$((_to_waited + 1))
    done
    if [ -e "$_to_marker" ] && kill -0 "$_to_pid" 2>/dev/null; then
      pkill -P "$_to_pid" 2>/dev/null || true
      kill -TERM "$_to_pid" 2>/dev/null || true
    fi
  ) >/dev/null 2>&1 &
  _to_watchdog=$!
  _to_status=0
  wait "$_to_pid" || _to_status=$?
  rm -f "$_to_marker" 2>/dev/null || true
  pkill -P "$_to_watchdog" 2>/dev/null || true
  kill "$_to_watchdog" 2>/dev/null || true
  wait "$_to_watchdog" 2>/dev/null || true
  return "$_to_status"
}

# Rebuild the discovered packages once for this release directory and this
# Node ABI. The marker is written BEFORE the rebuild, so a rebuild that is
# killed (or that fails) is not repeated on the next KeepAlive restart.
# Returns 0 when a rebuild was attempted, 1 when it was skipped.
rebuild_native_modules() {
  _rebuild_release=$(pwd -P) || return 1
  _rebuild_abi=$("$MULLION_NODE_BIN" -p "process.versions.modules" 2>/dev/null | tr -d '[:space:]') || _rebuild_abi=""
  if [ -z "${MULLION_HOME:-}" ]; then
    echo "mullion: native modules do not match this Node ABI, but MULLION_HOME is unset; not rebuilding" >&2
    return 1
  fi
  _rebuild_marker="$MULLION_HOME/native-module-rebuild"
  _rebuild_line=$(printf '%s\t%s' "$_rebuild_release" "$_rebuild_abi")
  if [ -f "$_rebuild_marker" ] && grep -F -x -q "$_rebuild_line" "$_rebuild_marker"; then
    echo "mullion: native module rebuild already attempted for this release and Node ABI; not retrying" >&2
    return 1
  fi
  if ! printf '%s\n' "$_rebuild_line" >>"$_rebuild_marker"; then
    echo "mullion: could not record a native-module rebuild attempt; not rebuilding" >&2
    return 1
  fi
  _rebuild_pkgs=$(mktemp "${TMPDIR:-/tmp}/mullion-native-pkgs.XXXXXX") || {
    echo "mullion: native module rebuild failed; starting the server anyway" >&2
    return 0
  }
  native_package_names >"$_rebuild_pkgs" || true
  set --
  while IFS= read -r _rebuild_pkg || [ -n "$_rebuild_pkg" ]; do
    [ -n "$_rebuild_pkg" ] || continue
    set -- "$@" "$_rebuild_pkg"
  done <"$_rebuild_pkgs"
  rm -f "$_rebuild_pkgs"
  if [ "$#" -eq 0 ]; then
    echo "mullion: native module rebuild failed; starting the server anyway" >&2
    return 0
  fi
  printf 'mullion: native modules were built for a different Node.js ABI; rebuilding: %s\n' "$*" >&2
  if run_with_timeout "$NATIVE_REBUILD_TIMEOUT_SECONDS" npm rebuild "$@"; then
    echo "mullion: native module rebuild succeeded" >&2
  else
    echo "mullion: native module rebuild failed; starting the server anyway" >&2
  fi
  return 0
}

if ! preflight_native_modules; then
  if preflight_is_abi_mismatch && rebuild_native_modules; then
    # The rebuild either fixed the addons or it did not. Either way the
    # server still starts below; this second load is what a healthy rebuild
    # proves, and its failure must not stop the exec.
    preflight_native_modules || true
  fi
fi

# `exec` replaces this shell with node, so launchd's job is node's process
# (and launchd tracks it as such). The relative `dist/server.js` resolves
# against the job's WorkingDirectory — the versioned-release layout's
# `current` symlink — exactly as the systemd unit's relative ExecStart
# resolves against its own WorkingDirectory.
exec "$MULLION_NODE_BIN" dist/server.js
