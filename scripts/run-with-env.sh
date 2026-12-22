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
# 835 MB. This script execs into the job's program below (node, or the "Mullion
# Server.app" launcher, which does not handle logs), so nothing in front of the
# server can rotate for it: the server rotates its own log instead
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

# Before that exec, load every native addon this release ships, the same way
# the server does (`require` of the package). A stock macOS install has no
# `build/Release`: better-sqlite3 and node-pty ship N-API prebuilds, which a
# Node major upgrade does not invalidate. A source build left under
# `build/Release`, a binary for another architecture, or an addon that is not
# N-API can still fail dlopen. On `ERR_DLOPEN_FAILED` / `NODE_MODULE_VERSION`
# the script runs `npm rebuild` once for this release directory and this Node
# ABI (issue #4012). A rebuild that does not make the addons load is recorded
# and not repeated; delete `$MULLION_HOME/native-module-rebuild` to retry. A
# rebuild that fixes the load is forgotten, so a later regression tries again.
# The `.env` parsing above is untouched: it is still parsed, never sourced.
#
# The success path is one node process. A failure that is not an ABI mismatch,
# a rebuild that fails, and a rebuild that was already attempted all fall
# through to the same `exec` — this preflight must never be the reason a
# server does not start.

# How long `npm rebuild` may run before it is signalled. Tests shrink it via
# MULLION_NATIVE_REBUILD_TIMEOUT_SECONDS. Past the budget the process group is
# SIGTERMed and, if it ignores that, SIGKILLed — so the cap bounds startup
# even when npm leaves node-gyp running. A non-numeric value (or zero) makes
# the watchdog's `[ -lt ]` fail with "Illegal number", which skips the wait
# and kills the rebuild immediately; a stray `.env` line must not do that.
NATIVE_REBUILD_TIMEOUT_SECONDS=300
case "${MULLION_NATIVE_REBUILD_TIMEOUT_SECONDS:-}" in
  "") ;;
  *[!0-9]*)
    echo "mullion: MULLION_NATIVE_REBUILD_TIMEOUT_SECONDS is not a positive integer; using ${NATIVE_REBUILD_TIMEOUT_SECONDS}s" >&2
    ;;
  *)
    if [ "$MULLION_NATIVE_REBUILD_TIMEOUT_SECONDS" -gt 0 ] 2>/dev/null; then
      NATIVE_REBUILD_TIMEOUT_SECONDS=$MULLION_NATIVE_REBUILD_TIMEOUT_SECONDS
    else
      echo "mullion: MULLION_NATIVE_REBUILD_TIMEOUT_SECONDS is not a positive integer; using ${NATIVE_REBUILD_TIMEOUT_SECONDS}s" >&2
    fi
    ;;
esac
NATIVE_REBUILD_KILL_GRACE_SECONDS=2

# Package name for one `.node` path relative to its innermost node_modules,
# or nothing if the file is not an addon the server would load. Only a
# package's own `build/Release/*.node` or `prebuilds/**/*.node` counts — a
# fixture nested deeper (node-gyp's own tests are shaped like that) does not.
addon_package_name() {
  _old_ifs=$IFS
  set -f
  IFS=/
  # shellcheck disable=SC2086 # split on the slashes just set
  set -- $1
  IFS=$_old_ifs
  set +f
  if [ "$1" != "${1#@}" ]; then
    case "$3" in
      build) [ "$#" -eq 5 ] && [ "$4" = "Release" ] || return 1 ;;
      prebuilds) [ "$#" -eq 4 ] || [ "$#" -eq 5 ] || return 1 ;;
      *) return 1 ;;
    esac
    printf '%s/%s\n' "$1" "$2"
    return 0
  fi
  case "$2" in
    build) [ "$#" -eq 4 ] && [ "$3" = "Release" ] || return 1 ;;
    prebuilds) [ "$#" -eq 3 ] || [ "$#" -eq 4 ] || return 1 ;;
    *) return 1 ;;
  esac
  printf '%s\n' "$1"
}

# Package names for `npm rebuild` / `require`, one per line, sorted.
native_package_names() {
  _addon_list=$(mktemp "${TMPDIR:-/tmp}/mullion-native-list.XXXXXX") || return 0
  find "$PWD/node_modules" -name '*.node' -type f >"$_addon_list" 2>/dev/null || true
  while IFS= read -r _node_file || [ -n "$_node_file" ]; do
    [ -n "$_node_file" ] || continue
    _rel=$_node_file
    while :
    do
      case "$_rel" in
        */node_modules/*) _rel=${_rel#*/node_modules/} ;;
        *) break ;;
      esac
    done
    _name=$(addon_package_name "$_rel") || continue
    printf '%s\n' "$_name"
  done <"$_addon_list" | LC_ALL=C sort -u
  rm -f "$_addon_list"
}

# Load the discovered packages. Returns 0 when they load (or there is nothing
# to load). Returns 1 on any failure, with the child's stderr in
# `_preflight_output` and copied to this script's stderr.
preflight_native_modules() {
  _preflight_output=""
  if [ ! -d node_modules ]; then
    return 0
  fi
  _preflight_pkgs=$(mktemp "${TMPDIR:-/tmp}/mullion-native-pkgs.XXXXXX") || return 0
  native_package_names >"$_preflight_pkgs" || true
  if [ ! -s "$_preflight_pkgs" ]; then
    rm -f "$_preflight_pkgs"
    return 0
  fi
  # Positional parameters here belong to the function, not the script.
  set --
  while IFS= read -r _preflight_pkg || [ -n "$_preflight_pkg" ]; do
    [ -n "$_preflight_pkg" ] || continue
    set -- "$@" "$_preflight_pkg"
  done <"$_preflight_pkgs"
  rm -f "$_preflight_pkgs"
  _preflight_err=$(mktemp "${TMPDIR:-/tmp}/mullion-native-err.XXXXXX") || return 0
  # `--input-type=commonjs` so `require` works when the release's package.json
  # says `"type": "module"`. One process loads every package.
  _preflight_status=0
  "$MULLION_NODE_BIN" --input-type=commonjs -e 'for (const name of process.argv.slice(1)) require(name);' -- "$@" 2>"$_preflight_err" || _preflight_status=$?
  if [ "$_preflight_status" -eq 0 ]; then
    rm -f "$_preflight_err"
    return 0
  fi
  _preflight_output=$(cat "$_preflight_err" 2>/dev/null || true)
  cat "$_preflight_err" >&2
  rm -f "$_preflight_err"
  return 1
}

# True when the preflight output is the dlopen failure node reports for a
# `.node` file that cannot be mapped into this process.
preflight_is_abi_mismatch() {
  case "$_preflight_output" in
    *ERR_DLOPEN_FAILED* | *NODE_MODULE_VERSION*) return 0 ;;
    *) return 1 ;;
  esac
}

# Signal the rebuild's process group when it was started with setsid, else
# the process itself. Called from the watchdog subshell; the pid and the
# group flag are the parent's, copied at fork.
signal_rebuild() {
  if [ "${_to_group:-0}" = 1 ]; then
    kill -"$1" -"$_to_pid" 2>/dev/null || kill -"$1" "$_to_pid" 2>/dev/null || true
  else
    pkill -P "$_to_pid" 2>/dev/null || true
    kill -"$1" "$_to_pid" 2>/dev/null || true
  fi
}

# POSIX `timeout` that actually bounds the wait. GNU coreutils' is not on
# macOS, and scripts/portable.sh is bash, which this `sh` script cannot
# source. `perl -e setsid` (macOS and Linux both ship perl) makes the command
# a process-group leader, so the final SIGKILL reaches node-gyp too; a command
# that ignores SIGTERM does not keep `wait` blocked for the whole sleep.
run_with_timeout() {
  _to_seconds=$1
  shift
  _to_marker=$(mktemp "${TMPDIR:-/tmp}/mullion-timeout.XXXXXX") || return 1
  if command -v perl >/dev/null 2>&1; then
    perl -e 'use POSIX qw(setsid); setsid(); exec @ARGV or exit 127' -- "$@" &
    _to_group=1
  else
    "$@" &
    _to_group=0
  fi
  _to_pid=$!
  (
    _to_waited=0
    while [ "$_to_waited" -lt "$_to_seconds" ] && [ -e "$_to_marker" ]; do
      sleep 1
      _to_waited=$((_to_waited + 1))
    done
    if [ -e "$_to_marker" ] && kill -0 "$_to_pid" 2>/dev/null; then
      signal_rebuild TERM
      _to_grace=0
      while [ "$_to_grace" -lt "$NATIVE_REBUILD_KILL_GRACE_SECONDS" ] && kill -0 "$_to_pid" 2>/dev/null; do
        sleep 1
        _to_grace=$((_to_grace + 1))
      done
      if kill -0 "$_to_pid" 2>/dev/null; then
        signal_rebuild KILL
      fi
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

# Drop this release+ABI from the marker. A rebuild that made the addons load
# must not block a later regression of the same pair.
forget_rebuild_marker() {
  [ -n "${_rebuild_marker:-}" ] && [ -f "$_rebuild_marker" ] || return 0
  _rebuild_tmp=$(mktemp "${TMPDIR:-/tmp}/mullion-native-marker.XXXXXX") || return 0
  grep -F -x -v "$_rebuild_line" "$_rebuild_marker" >"$_rebuild_tmp" || true
  mv "$_rebuild_tmp" "$_rebuild_marker"
}

# Canonical path, following symlinks. macOS has no `readlink -f`. Used to
# check that the `node` npm will invoke is `$MULLION_NODE_BIN` even when that
# binary is named `mullion-server` and the PATH entry is a symlink to it.
# Sixteen hops is a cap, not an unfinished loop: a cycle or a longer chain
# returns 1 so the caller skips the rebuild instead of guessing which node
# it reached. A chain that long still execs — the kernel follows it — so
# without this the guard below cannot tell the two apart.
canonical_path() {
  _cp=$1
  _cp_n=0
  while [ -L "$_cp" ]; do
    _cp_n=$((_cp_n + 1))
    [ "$_cp_n" -le 16 ] || return 1
    _cp_target=$(readlink "$_cp") || return 1
    case "$_cp_target" in
      /*) _cp=$_cp_target ;;
      *) _cp=$(dirname "$_cp")/$_cp_target ;;
    esac
  done
  _cp_dir=$(cd "$(dirname "$_cp")" && pwd -P) || return 1
  printf '%s/%s\n' "$_cp_dir" "$(basename "$_cp")"
}

# Rebuild the discovered packages once for this release directory and this
# Node ABI. The marker line is written BEFORE `npm rebuild`, so a rebuild
# that is killed is not repeated on the next KeepAlive restart. Returns 0
# when a rebuild was attempted, 1 when it was skipped. The caller drops the
# line again if the second preflight loads.
rebuild_native_modules() {
  _rebuild_release=$(pwd -P) || return 1
  _rebuild_abi=$("$MULLION_NODE_BIN" -p "process.versions.modules" 2>/dev/null | tr -d '[:space:]') || _rebuild_abi=""
  if [ -z "${MULLION_HOME:-}" ]; then
    echo "mullion: native modules failed to load for this Node, but MULLION_HOME is unset; not rebuilding" >&2
    return 1
  fi
  _rebuild_marker="$MULLION_HOME/native-module-rebuild"
  _rebuild_line=$(printf '%s\t%s' "$_rebuild_release" "$_rebuild_abi")
  if [ -f "$_rebuild_marker" ] && grep -F -x -q "$_rebuild_line" "$_rebuild_marker"; then
    echo "mullion: native module rebuild already attempted for this release and Node ABI; not retrying (delete $_rebuild_marker to retry)" >&2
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
  printf 'mullion: native modules failed to load for this Node; rebuilding: %s\n' "$*" >&2
  # npm's shebang is `#!/usr/bin/env node`, and node-gyp's scripts are too, so
  # the node that compiles is whatever `node` is first on PATH — not
  # `$MULLION_NODE_BIN` unless that file is itself named `node`. The default
  # install's binary is `Mullion Server.app/Contents/MacOS/mullion-server`
  # (install.sh), the launcher that starts $MULLION_REAL_NODE; that directory
  # has no `node` and no `npm`, and prepending it leaves the rebuild on
  # whichever node is first on PATH. A directory containing `node` as a
  # symlink to `$MULLION_NODE_BIN` is what actually selects the launcher, and
  # through it the node the server runs. When `npm` sits beside
  # that binary (the non-wrapper install), it is linked in too, so an npm
  # earlier on PATH is not the one that builds. The prefix is removed before
  # the server starts, and the directory with it.
  _rebuild_saved_path=$PATH
  _rebuild_node_dir=$(mktemp -d "${TMPDIR:-/tmp}/mullion-node-path.XXXXXX") || {
    echo "mullion: could not prepare a node for npm; not rebuilding (delete $_rebuild_marker to retry)" >&2
    return 1
  }
  if ! ln -s "$MULLION_NODE_BIN" "$_rebuild_node_dir/node"; then
    rm -rf "$_rebuild_node_dir"
    echo "mullion: could not put $MULLION_NODE_BIN on PATH for npm; not rebuilding. Run scripts/macos-app-wrapper.sh build, then delete $_rebuild_marker to retry." >&2
    return 1
  fi
  if [ -x "$(dirname "$MULLION_NODE_BIN")/npm" ]; then
    ln -s "$(dirname "$MULLION_NODE_BIN")/npm" "$_rebuild_node_dir/npm" || true
  fi
  PATH="$_rebuild_node_dir:$PATH"
  export PATH
  _rebuild_want=$(canonical_path "$MULLION_NODE_BIN") || _rebuild_want=""
  _rebuild_seen=$(command -v node) || _rebuild_seen=""
  _rebuild_seen_c=""
  if [ -n "$_rebuild_seen" ]; then
    _rebuild_seen_c=$(canonical_path "$_rebuild_seen") || _rebuild_seen_c=""
  fi
  if [ -z "$_rebuild_want" ] || [ "$_rebuild_seen_c" != "$_rebuild_want" ]; then
    PATH=$_rebuild_saved_path
    export PATH
    rm -rf "$_rebuild_node_dir"
    echo "mullion: npm would not run under $MULLION_NODE_BIN; not rebuilding. Run scripts/macos-app-wrapper.sh build, then delete $_rebuild_marker to retry." >&2
    return 1
  fi
  run_with_timeout "$NATIVE_REBUILD_TIMEOUT_SECONDS" npm rebuild "$@" || true
  PATH=$_rebuild_saved_path
  export PATH
  rm -rf "$_rebuild_node_dir"
  return 0
}

if ! preflight_native_modules; then
  if preflight_is_abi_mismatch && rebuild_native_modules; then
    # The marker already records the attempt. A second load that works drops
    # it, so the pair is not blocklisted after a heal; a second load that
    # still fails keeps it, which is what stops the KeepAlive loop.
    if preflight_native_modules; then
      forget_rebuild_marker
      echo "mullion: native module rebuild succeeded" >&2
    else
      echo "mullion: the rebuild did not fix the addons; not retrying for this release and Node ABI (delete $_rebuild_marker to retry)" >&2
    fi
  fi
fi

# `exec` replaces this shell, so launchd's job is the program named here (and
# launchd tracks it as such): node itself, or in the default macOS wrapper
# install the "Mullion Server.app" launcher, which runs node as its child,
# forwards signals to it and exits with its status. The relative `dist/server.js` resolves
# against the job's WorkingDirectory — the versioned-release layout's
# `current` symlink — exactly as the systemd unit's relative ExecStart
# resolves against its own WorkingDirectory.
exec "$MULLION_NODE_BIN" dist/server.js
