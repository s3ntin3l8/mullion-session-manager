#!/usr/bin/env bash
# Detached updater for the versioned-release prod layout (see deploy/README.md
# and .claude/plans/i-want-to-work-giggly-quail.md). Ships INSIDE every
# release tarball — src/routes/updates.ts always invokes the copy in its own
# release dir ($MULLION_HOME/current/scripts/self-update.sh), so update logic
# is versioned right along with the app it updates.
#
# Launched detached, the same way pty-manager.ts bootstraps a dtach master:
#   systemd-run --user --scope --collect -- scripts/self-update.sh ...
# This has to outlive the process that launches it (npm ci alone can take
# minutes, and the last step restarts that launching process's own systemd
# unit) — a plain child would die the moment its parent's request handler
# returns or the unit restarts.
#
# Usage: self-update.sh <version> <asset-url> <checksum-url> <mullion-home> <node-exec-path> [service-unit]
#   version         e.g. "0.1.5" (no leading "v")
#   asset-url       browser_download_url of the release's .tgz asset
#   checksum-url    browser_download_url of the release's sha256sum-format
#                   checksum file (see release-please.yml's build-tarball
#                   job) — verified against the downloaded tarball below
#                   before it's ever extracted (Hermes review, PR #54).
#   mullion-home    absolute path to the install root (parent of releases/,
#                   current, data/) — see deploy/install.sh
#   node-exec-path  absolute path to the node binary running the caller
#                   (toolNodePath()) — systemd --user units run with a
#                   minimal PATH (see deploy/mullion.service's ExecStart
#                   comment on nvm), so `npm`/`node` are not reliably on PATH
#                   here; we derive PATH from this instead of assuming
#                   either is found.
#   service-unit    optional: the systemd --user unit to restart in the last
#                   step. src/routes/updates.ts resolves this from its own
#                   /proc/self/cgroup (or MULLION_SERVICE_UNIT) before
#                   spawning this script — see src/services/systemd-unit.ts.
#                   Defaults below if omitted (e.g. a manual invocation), but
#                   the caller passing it is what lets this survive a host
#                   renaming its unit without editing this script.

set -euo pipefail

# Issue #1718 (roadmap 8.4) — this script runs on macOS too, where a stock
# Mac has neither GNU coreutils (sha256sum, timeout, stat -c, find -printf,
# sort -V, readlink -f) nor bash 4 (mapfile). The portable spellings live in
# scripts/portable.sh, which ships inside every release tarball alongside
# this script (see the build-tarball job in
# .github/workflows/release-please.yml), so it is always right here.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Where this script physically lives (junctions and symlinks resolved), taken
# NOW, before `current` moves: SCRIPT_DIR is reached through `current`, so once
# it is flipped SCRIPT_DIR points into the NEW release. This is the release the
# running updater belongs to.
RUNNING_SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
RUNNING_RELEASE="$(dirname "$RUNNING_SCRIPTS_DIR")"
# shellcheck source=scripts/portable.sh
. "$SCRIPT_DIR/portable.sh"

VERSION="${1:?version required}"
ASSET_URL="${2:?asset URL required}"
CHECKSUM_URL="${3:?checksum URL required}"
MULLION_HOME="${4:?MULLION_HOME required}"
NODE_EXEC_PATH="${5:?node exec path required}"

# Resolved by the caller (src/routes/updates.ts, via
# src/services/service-unit.ts) from this host's actual running unit, so a
# renamed unit still restarts correctly without editing this constant.
# Falls back to deploy/mullion.service's name for a manual invocation with
# no 6th arg.
#
# On macOS this is the LAUNCHD LABEL, not a systemd unit name (issue #1718):
# the same argument slot carries whichever the host's platform uses, and the
# restart step below branches on the platform.
UNIT_NAME="${6:-mullion.service}"

# A lock older than this is treated as abandoned rather than "an update is
# genuinely running" — see acquire_lock below. Generous relative to a real
# update's actual runtime (well under 10 minutes end to end), but bounded so
# a SIGKILL/OOM/host reboot mid-update doesn't permanently brick every future
# "Update now" (Hermes review, PR #54).
#
# INVARIANT: this must stay larger than every timeout that can keep a live
# updater running, or clearing a "stale" lock could race a genuinely-alive
# one. Current worst case (issue #647 correction — the enumeration below
# used to omit two of these and left only a ~900s margin): curl's
# --max-time 300 for the tarball download, plus --max-time 60 for the
# checksum download, plus NPM_CI_TIMEOUT_SECONDS for `npm ci`, plus
# CHROMIUM_TIMEOUT_SECONDS for the Playwright Chromium install below —
# 300 + 60 + 1800 + 600 = 2760s — plus whatever untimed time `tar`,
# `sha256sum`, the two `node -e` smoke checks, `systemctl --user restart`,
# and the release prune actually take. If a future change raises
# one of these limits (or adds a new slow step) without re-deriving this
# sum and raising STALE_LOCK_SECONDS to stay comfortably above it, this
# guarantee breaks and two updaters could run concurrently.
STALE_LOCK_SECONDS=3600
# `npm ci` alone has taken over 7 minutes on a busy host (issue #4392).
NPM_CI_TIMEOUT_SECONDS=1800
CHROMIUM_TIMEOUT_SECONDS=600

# Declared and assigned separately (shellcheck SC2155) so a failure inside
# the command substitution can't be masked by `export`'s own exit status.
#
# posix_path: on Windows node's path arrives as C:/Program Files/nodejs/node.exe,
# and a C:/... entry in a colon-separated PATH splits at the drive letter.
NODE_EXEC_DIR="$(posix_path "$(dirname "$NODE_EXEC_PATH")")"
export PATH="$NODE_EXEC_DIR:$PATH"

RELEASES_DIR="$MULLION_HOME/releases"
RELEASE_DIR="$RELEASES_DIR/$VERSION"
CURRENT_LINK="$MULLION_HOME/current"
STATUS_FILE="$MULLION_HOME/.update-status.json"
LOCK_DIR="$MULLION_HOME/.update.lock"
TMP_DIR="$(mktemp -d)"
# When this run began, written into every status so the elapsed time can be
# worked out on this host (src/services/update-apply.ts's readStatus).
STARTED_AT="$(date +%s)"

cleanup() {
  # Both removals are best-effort: the temp dir may already be gone, and a
  # rm that refuses the path (a trash-style wrapper) must not turn a
  # successful update into a failed one.
  rm -rf "$TMP_DIR" 2>/dev/null || true
  # Only this run's own lock: an updater refused by it must leave it in place.
  if [ "$LOCK_HELD" = true ]; then
    rmdir "$LOCK_DIR" 2>/dev/null || true
  fi
}
LOCK_HELD=false
trap cleanup EXIT

# Atomic, portable cross-process lock — `mkdir` either succeeds once or
# fails, no flock/lockfile dependency needed. src/routes/updates.ts also
# checks the status file's phase/age before ever launching this script, but
# that check-then-spawn isn't atomic across two concurrent POST
# /api/updates/apply requests; this is the real guard against two updates
# racing each other. A lock that fails to acquire because it's simply stale
# (left behind by a process that never reached cleanup's rmdir) is cleared
# and retried once, rather than treated the same as a live, in-progress
# update.
acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    return 0
  fi
  local lock_age
  lock_age=$(($(date +%s) - $(file_mtime "$LOCK_DIR")))
  if [ "$lock_age" -gt "$STALE_LOCK_SECONDS" ]; then
    echo "clearing stale update lock (${lock_age}s old, threshold ${STALE_LOCK_SECONDS}s)" >&2
    rm -rf "$LOCK_DIR"
    mkdir "$LOCK_DIR" 2>/dev/null && return 0
  fi
  return 1
}

if ! acquire_lock; then
  echo "update already in progress ($LOCK_DIR exists)" >&2
  exit 1
fi
LOCK_HELD=true

write_status() {
  local phase="$1"
  local error_msg="${2:-}"
  # Minimal hand-built JSON (no jq dependency) — fields are either
  # controlled inputs (version is a validated semver-ish string from
  # GitHub's tag) or need only basic escaping (error messages). Newlines/
  # tabs are collapsed to spaces *before* backslash/quote escaping — every
  # fail() call site today passes a single-line literal, but a future one
  # that interpolates multi-line command output would otherwise emit
  # invalid JSON (Hermes review, PR #54).
  local escaped_error
  escaped_error=$(printf '%s' "$error_msg" | tr '\n\r\t' '   ' | sed 's/\\/\\\\/g; s/"/\\"/g')
  cat > "$STATUS_FILE" <<EOF
{
  "phase": "$phase",
  "version": "$VERSION",
  "updatedAt": $(date +%s),
  "startedAt": $STARTED_AT,
  "error": "$escaped_error"
}
EOF
}

fail() {
  local msg="$1"
  echo "self-update failed: $msg" >&2
  write_status "failed" "$msg"
  # An `installing`/`verifying` failure removes its partial release dir first
  # (remove_release_dir, which never removes the one `current` points at), and
  # no failure path moves `current` off a release, so the running app keeps
  # serving regardless.
  #
  # On macOS this job is a launchd job of its own, and it is about to exit
  # without reaching its own bootout at the end of the script: the label
  # would stay registered, and the next apply for the SAME version would be
  # refused by `launchctl bootstrap` (an already-loaded label). Boot it out
  # and drop its plist here, so a failed update leaves nothing behind and
  # the retry can start cleanly.
  if is_darwin; then
    rm -f "$MULLION_HOME/logs/com.mullion.update-$VERSION.plist" 2>/dev/null || true
    launchctl bootout "$(launchd_gui_domain)/com.mullion.update-$VERSION" 2>/dev/null || true
  fi
  exit 1
}

# Whether `current` resolves to DIR (issue #4430). `-ef` follows links and
# junctions, so a trailing slash or a symlinked install root does not hide a
# match; same_native_path covers the spellings Windows gives a junction's
# target.
is_current_release() {
  local dir="$1" target
  [ "$dir" -ef "$CURRENT_LINK" ] && return 0
  target="$(readlink_target "$CURRENT_LINK")" || return 1
  same_native_path "$dir" "$target"
}

# The only way this script removes $RELEASE_DIR. A release that was not there
# when the run began is this run's own partial install, even if a dangling
# `current` already named it: keeping that would make the next attempt take it
# for an installed release and never repair it.
remove_release_dir() {
  if [ "$RELEASE_EXISTED" = true ] && is_current_release "$RELEASE_DIR"; then
    echo "keeping $RELEASE_DIR: current points at it" >&2
    return 0
  fi
  rm -rf "$RELEASE_DIR"
}

verify_failed() {
  if [ "$REUSE_INSTALLED" = true ]; then
    fail "$1 — the installed release $RELEASE_DIR is damaged and was left in place"
  fi
  remove_release_dir
  fail "$1"
}

# --- Windows helpers (issue #2161, part of #1728) ---------------------------
#
# Runs one of deploy/windows/*.ps1 under Windows PowerShell. PSModulePath is
# dropped: one inherited from PowerShell 7 points Windows PowerShell 5.1 at
# modules it cannot load, and the ScheduledTasks module is one of them. The
# script is the NEW release's copy when it has one — its logic is the newest —
# and the copy in the release this updater is running from otherwise (its
# physical directory, RUNNING_SCRIPTS_DIR: SCRIPT_DIR would, after the flip,
# point into the new release).
windows_ps_script() {
  local name="$1"
  shift
  local script="$RELEASE_DIR/deploy/windows/$name"
  [ -f "$script" ] || script="$RUNNING_SCRIPTS_DIR/../deploy/windows/$name"
  [ -f "$script" ] || return 127
  env -u PSModulePath powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
    -File "$(cygpath -w "$script")" "$@"
}

# The restart. This process is the updater, spawned DETACHED by the server
# (src/services/update-apply.ts), so it is not in the scheduled task's process
# tree: re-registering the task stops the old run — the launcher and, with it,
# the server; the pty-host session masters are detached too and keep running —
# replaces the task definition, and starts it again, now on the new `current`.
# That is what deploy/windows/register-task.ps1 -Start does, so there is no
# separate restart script, and a release that changes the task definition
# takes effect on its own update.
#
# Only an existing task is restarted: re-registering from nothing would start a
# SECOND agent beside one the operator runs by hand, and the two would fight
# over the port.
windows_restart_task() {
  local task="$UNIT_NAME"
  case "$task" in
    "" | *[!A-Za-z0-9._-]*) fail "refusing to restart a scheduled task named '$task'" ;;
  esac
  if ! schtasks //Query //TN "$task" >/dev/null 2>&1; then
    fail "no scheduled task named $task is registered, so there is nothing to restart — the update is installed ($RELEASE_DIR is current); restart the agent by hand, or re-run the installer"
  fi
  windows_ps_script register-task.ps1 \
    -TaskName "$task" \
    -NodePath "$(cygpath -w "$NODE_EXEC_PATH")" \
    -LauncherPath "$(cygpath -w "$CURRENT_LINK/scripts/windows-launcher.mjs")" \
    -MullionHome "$(cygpath -w "$MULLION_HOME")" \
    -Start ||
    fail "could not re-register and start the scheduled task $task — the agent may be stopped: start it with 'schtasks /Run /TN $task', or re-run the installer ($RELEASE_DIR is current)"
}

# --- the macOS app wrapper (issues #3784, #4013) ---
#
# On macOS the job runs "Mullion Server.app" (scripts/macos-app-wrapper.sh), a
# fixed launcher that starts the real node. A node change does not affect the
# bundle, so there is nothing to refuse for one, and the update never touches
# the bundle: re-signing or rewriting it would silently drop the Full Disk
# Access the user granted. Only a bundle that cannot run stops the update here,
# before anything is downloaded: the restart below would bring the job back on
# a MULLION_NODE_BIN that cannot start, leaving the host without a server. An
# intact old-layout bundle (a copy of node) can run: it goes ahead, and the new
# release's `migrate` moves it to the launcher once `current` points there.
#
# Gated on the node this updater was handed sitting inside an .app (an install
# still in the old layout, whose server is a copy of node inside the bundle) or
# on the install recording an active wrapper. A check that cannot run never
# blocks an update.
if is_darwin && [ -x "$RUNNING_SCRIPTS_DIR/macos-app-wrapper.sh" ]; then
  WRAPPER_CHECK="$("$RUNNING_SCRIPTS_DIR/macos-app-wrapper.sh" check --json --home "$MULLION_HOME" 2>/dev/null || true)"
  case "$NODE_EXEC_PATH" in
    *.app/Contents/MacOS/*) WRAPPER_IN_USE=true ;;
    *) case "$WRAPPER_CHECK" in *'"state":"active"'*) WRAPPER_IN_USE=true ;; *) WRAPPER_IN_USE=false ;; esac ;;
  esac
  if [ "$WRAPPER_IN_USE" = true ] && [ -n "$WRAPPER_CHECK" ]; then
    # shellcheck disable=SC2016  # the backticks are literal: they quote a command in the message
    case "$WRAPPER_CHECK" in
      *'"oldLayout":true'*) ;;
      *'"exists":false'* | *'"signatureValid":false'*)
        # sed, not node: the node handed to us may be the one that is missing.
        WRAPPER_ROLE="$(sed -n 's/.*"role": *"\([a-z]*\)".*/\1/p' "$MULLION_HOME/install.json" 2>/dev/null | head -n 1 || true)"
        [ -n "$WRAPPER_ROLE" ] ||
          WRAPPER_ROLE="$(sed -n "s/^MULLION_ROLE=[\"']*\([a-z]*\).*/\1/p" "$MULLION_HOME/.env" 2>/dev/null | tail -n 1 || true)"
        fail "the Mullion Server wrapper is missing or its signature does not verify; re-run the installer (deploy/install.sh --role ${WRAPPER_ROLE:-primary} $MULLION_HOME), then grant Full Disk Access again"
        ;;
    esac
  fi
fi

# --- downloading ---
write_status "downloading"
TARBALL_NAME="mullion-$VERSION.tgz"
TARBALL="$TMP_DIR/$TARBALL_NAME"
CHECKSUM_FILE="$TMP_DIR/$TARBALL_NAME.sha256"
curl -fsSL --max-time 300 -o "$TARBALL" "$ASSET_URL" || fail "download failed from $ASSET_URL"
curl -fsSL --max-time 60 -o "$CHECKSUM_FILE" "$CHECKSUM_URL" ||
  fail "checksum download failed from $CHECKSUM_URL"
# sha256sum -c matches by the filename recorded *inside* the checksum file
# (written by release-please.yml's build-tarball job as
# "<hex>  mullion-<version>.tgz"), so both files must sit in the same
# directory under that exact name — hence cd into $TMP_DIR rather than
# passing absolute paths. A mismatch here means either a corrupted
# download or a tampered/substituted asset; either way, don't extract it.
verify_sha256 "$TMP_DIR" "$TARBALL_NAME.sha256" ||
  fail "checksum verification failed for $TARBALL_NAME"

# --- installing ---
# `current` can already point at this version: the link moves before the
# restart, so a failed restart leaves it moved. A retry then reuses that
# release — installing into it again would rewrite, and on failure delete, the
# release the next start runs from (issue #4430).
RELEASE_EXISTED=false
REUSE_INSTALLED=false
if [ -d "$RELEASE_DIR" ]; then
  RELEASE_EXISTED=true
  if is_current_release "$RELEASE_DIR"; then
    REUSE_INSTALLED=true
  fi
fi

install_release() {
  write_status "installing"
  mkdir -p "$RELEASE_DIR" || fail "could not create $RELEASE_DIR"
  tar -xzf "$TARBALL" -C "$RELEASE_DIR" || {
    remove_release_dir
    fail "could not extract release tarball"
  }
  (cd "$RELEASE_DIR" && run_with_timeout "$NPM_CI_TIMEOUT_SECONDS" npm ci --omit=dev) || {
    remove_release_dir
    fail "npm ci --omit=dev failed or timed out after ${NPM_CI_TIMEOUT_SECONDS}s in $RELEASE_DIR"
  }

  # Phase 3 (#179) — mirrors deploy/install.sh's own Chromium install step (see
  # its comment for why this isn't a package.json postinstall hook instead).
  # PLAYWRIGHT_BROWSERS_PATH must match install.sh's — both point outside any
  # release dir so the browser survives this exact symlink flip below, and a
  # host that already has it cached (unchanged version) makes this a fast
  # no-op rather than a re-download.
  (cd "$RELEASE_DIR" && PLAYWRIGHT_BROWSERS_PATH="$MULLION_HOME/browsers" \
    run_with_timeout "$CHROMIUM_TIMEOUT_SECONDS" npx playwright install chromium) || {
    remove_release_dir
    fail "playwright install chromium failed or timed out after ${CHROMIUM_TIMEOUT_SECONDS}s in $RELEASE_DIR"
  }
}

if [ "$REUSE_INSTALLED" = true ]; then
  echo "current already points at $RELEASE_DIR — reusing the installed release" >&2
else
  install_release
fi

# --- verifying ---
write_status "verifying"
if [ ! -f "$RELEASE_DIR/dist/server.js" ]; then
  verify_failed "dist/server.js missing from installed release"
fi
# On Windows the task runs <release>/scripts/windows-launcher.mjs: a release
# that predates the Windows install does not have it, and flipping `current` to
# one would leave a task that cannot start. Checked here, while `current` is
# still untouched.
if is_windows && [ ! -f "$RELEASE_DIR/scripts/windows-launcher.mjs" ]; then
  verify_failed "scripts/windows-launcher.mjs missing from installed release — it predates the Windows install"
fi
# Native modules: node-pty is compiled by npm ci above against *this host's*
# Node ABI; better-sqlite3 loads the N-API prebuild it ships (package.json's
# allowScripts denies its install script, #2066). Confirm both actually load
# before this release is ever pointed at by `current`. better-sqlite3 resolves
# its binding lazily, in the Database constructor, so a bare require() would
# not load it — open an in-memory DB. Run with cwd=$RELEASE_DIR so require()
# resolves this release's own node_modules, not $MULLION_HOME's.
(cd "$RELEASE_DIR" && "$NODE_EXEC_PATH" -e "new (require('better-sqlite3'))(':memory:').close(); require('node-pty');") || {
  verify_failed "native module smoke check failed (better-sqlite3/node-pty didn't load)"
}
# Loads the actual app module graph (buildApp's own import chain) under real
# Node ESM, not just the two native addons above — same rationale as that
# check: CI's build:smoke-test (package.json) already runs this against the
# build's own Node, but only this run, against $NODE_EXEC_PATH on the actual
# deploy target, guards a host running a different Node than CI (0.2.23's
# web-push regression — a bad named import from a CJS dependency — is the
# motivating case). dist/app.js is the buildApp factory module, not
# dist/server.js — it has no import-time side effects (no listen, no DB
# open) and resolves cleanly on a healthy release.
(cd "$RELEASE_DIR" && "$NODE_EXEC_PATH" --input-type=module -e "await import('./dist/app.js');") || {
  verify_failed "app module graph failed to load under Node ESM"
}

# --- restarting ---
write_status "restarting"
# Atomic symlink flip: build the new link next to the old one, then rename
# over it — readers (including a systemd unit mid-restart) never observe a
# missing/half-written `current`.
#
# On Windows the "symlink" is a directory junction (scripts/portable.sh) — a
# real symlink needs Developer Mode or administrator rights — and there is no
# atomic replace over it, so `current` is absent for the instant between
# removing the old link and moving the new one into place. The running server
# resolves its own files from its real release directory, not through
# `current`, so it does not notice.
remove_dir_link "$MULLION_HOME/current.tmp"
make_dir_link "$RELEASE_DIR" "$MULLION_HOME/current.tmp"
replace_symlink "$MULLION_HOME/current.tmp" "$CURRENT_LINK" ||
  fail "could not move current to the new release — it is unchanged"
# Phase 4 (#134, PR7) — (re)links ~/.local/bin/mullion here too, not just in
# install.sh: every host already provisioned before this CLI existed ran
# install.sh long before this step existed and only ever updates via THIS
# script (deploy/README.md — routine updates never re-run install.sh), so
# install.sh's own one-time link would otherwise never reach them. Guarded
# on the target actually existing, same reasoning as install.sh's identical
# check: a release built before `make build` started copying src/cli into
# dist/cli would otherwise get a dangling symlink here (code review, PR
# #403). Points at $CURRENT_LINK, not $RELEASE_DIR, so this same check
# never needs to run again on a future update once the target exists.
if [ -f "$CURRENT_LINK/dist/cli/mullion.mjs" ]; then
  if is_windows; then
    # ~/bin, where Git Bash's login shell looks, and a launcher script rather
    # than a symlink — the same as deploy/install.sh writes (issue #2160).
    mkdir -p ~/bin
    write_windows_cli_launcher "$NODE_EXEC_PATH" "$MULLION_HOME" ~/bin/mullion
  else
    mkdir -p ~/.local/bin
    rm -f ~/.local/bin/mullion
    ln -s "$CURRENT_LINK/dist/cli/mullion.mjs" ~/.local/bin/mullion
  fi
fi
# install.json (issue #2194): how the desktop tray and `mullion-host` find this
# install. Its version follows the release `current` now points at; an install
# set up before every platform got the file gets one here. Best-effort and
# atomic (temp file + rename): a reader never sees half of it, and a failure
# here must not fail an update that has already switched releases.
MULLION_JSON_HOME="$MULLION_HOME" MULLION_JSON_VERSION="$VERSION" MULLION_JSON_SERVICE="$UNIT_NAME" \
  MULLION_JSON_NODE="$NODE_EXEC_PATH" "$NODE_EXEC_PATH" -e '
    const fs = require("fs");
    const e = process.env;
    const home = e.MULLION_JSON_HOME;
    const file = home + "/install.json";
    let info = null;
    try { info = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
    if (!info || typeof info !== "object") {
      let role = "primary";
      try {
        const env = require("util").parseEnv(fs.readFileSync(home + "/.env", "utf8"));
        if (env.MULLION_ROLE === "agent") role = "agent";
      } catch {}
      info = {
        role,
        home,
        envFile: home + "/.env",
        logFile: home + "/logs/mullion.log",
        service: e.MULLION_JSON_SERVICE,
        node: e.MULLION_JSON_NODE,
        hostCli: [e.MULLION_JSON_NODE, home + "/current/dist/cli/host.mjs"],
      };
    }
    info.version = e.MULLION_JSON_VERSION;
    // A file from before every platform had one (Windows only, without these
    // two) gains them here, since routine updates never re-run install.sh.
    if (!info.service) info.service = info.taskName || e.MULLION_JSON_SERVICE;
    if (!Array.isArray(info.hostCli)) {
      info.hostCli = [info.node || e.MULLION_JSON_NODE, home + "/current/dist/cli/host.mjs"];
    }
    fs.writeFileSync(file + ".tmp", JSON.stringify(info, null, 2) + "\n");
    fs.renameSync(file + ".tmp", file);
  ' || echo "WARNING: could not update $MULLION_HOME/install.json" >&2

# Sessions survive: dtach masters run in their own transient systemd --user
# scopes (pty-manager.ts's bootstrapMaster), outside this unit's cgroup, so
# KillMode=control-group only stops the app process itself. The DB migrates
# forward automatically on the new process's startup (ensureDb()).
#
# On macOS the same property comes from the launchd job's AbandonProcessGroup
# key (see deploy/launchd/*.plist): launchd otherwise SIGTERMs every child of
# the job, which would take the dtach masters — and every live session —
# down with it.
if is_darwin; then
  # An update does not rewrite the launchd plist (the `current` symlink is what
  # moves), so kickstart is enough — except for an old-layout app wrapper,
  # which the NEW release's `migrate` moves to the launcher here (a no-op for
  # every other install). A rewritten plist is only read by bootout then
  # bootstrap. Neither touches this job, which has its own label.
  JOB_PLIST="$HOME/Library/LaunchAgents/$UNIT_NAME.plist"
  JOB_MIGRATED=false
  if [ -f "$RELEASE_DIR/scripts/macos-app-wrapper.sh" ] && [ -f "$JOB_PLIST" ]; then
    if MIGRATION="$(bash "$RELEASE_DIR/scripts/macos-app-wrapper.sh" migrate --json \
      --home "$MULLION_HOME" --plist "$JOB_PLIST")"; then
      case "$MIGRATION" in *'"migrated":true'*) JOB_MIGRATED=true ;; esac
    else
      echo "WARNING: could not move the Mullion Server wrapper to the launcher; the job keeps running the old one. Re-run deploy/install.sh to fix it." >&2
    fi
  fi
  #
  # The bootout of this job's OWN label happens at the very END of the
  # script, not here: booting this job out kills this very process, so
  # anything after it (the release prune, the final status write) would
  # never run — the UI would poll "restarting" forever and the next
  # "Update now" would be refused as in-progress.
  if [ "$JOB_MIGRATED" = true ]; then
    launchctl bootout "$(launchd_gui_domain)/$UNIT_NAME" 2>/dev/null || true
    # bootstrap is refused while the label is still registered (#1924). Tried
    # even if the wait ran out: giving up would leave the job unloaded.
    launchd_wait_label_gone "$(launchd_gui_domain)/$UNIT_NAME" 100 || true
    launchctl bootstrap "$(launchd_gui_domain)" "$JOB_PLIST" ||
      fail "launchctl bootstrap $JOB_PLIST failed — the update is installed but the job is not loaded: run 'launchctl bootstrap $(launchd_gui_domain) $JOB_PLIST'"
  else
    launchctl kickstart -k "$(launchd_gui_domain)/$UNIT_NAME" ||
      fail "launchctl kickstart -k $(launchd_gui_domain)/$UNIT_NAME failed"
  fi
elif is_windows; then
  windows_restart_task
else
  # Reload the systemd user manager in case the unit on disk was updated or marked dirty.
  systemctl --user daemon-reload 2>/dev/null || true
  systemctl --user restart "$UNIT_NAME" || fail "systemctl --user restart $UNIT_NAME failed"
fi

# --- prune old releases, keep the 3 most recent (by version) ---
# Protect whatever `current` resolves to regardless of sort position, on
# top of the newest-3 rule, so an out-of-order manual rollback never gets
# pruned out from under itself.
KEEP_DIR="$(readlink_target "$CURRENT_LINK" || echo "$CURRENT_LINK")"
# Compared against the candidates below as the same kind of path: on Windows
# `readlink` on a junction answers /d/.../releases/1.2.3 while the candidates
# are D:/.../releases/1.2.3, and a mismatch would silently stop `current` being
# protected. (native_path is the identity elsewhere.)
KEEP_DIR="$(native_path "$KEEP_DIR")"
# Oldest first (the order the prune below expects). `find -printf` and
# `sort -V` are GNU-only, and `mapfile` is bash 4 — the portable spellings
# are dir_names/sort_versions (GNU-free) and a plain read loop (bash 3.2-safe).
ALL_RELEASES="$(dir_names "$RELEASES_DIR" | sort_versions)"
KEEP_COUNT=3
# Windows: the releases a running process still uses (a session's pty-host
# master stays in the release it was started in, across updates). Deleting one
# there removes whatever the OS has not locked and leaves a half-deleted
# release under a live session, so those are skipped — they still count
# toward the three kept, so more than three can remain while old sessions
# live. If the list cannot be had, nothing is pruned: leaving old releases is
# safe, deleting a used one is not.
IN_USE_RELEASES=""
SKIP_PRUNE=false
if is_windows; then
  if IN_USE_RELEASES="$(windows_ps_script releases-in-use.ps1 -ReleasesDir "$(cygpath -w "$RELEASES_DIR")" | tr -d '\r')"; then
    :
  else
    echo "warning: could not tell which releases are in use — not pruning old releases" >&2
    SKIP_PRUNE=true
  fi
fi
TOTAL="$(printf '%s\n' "$ALL_RELEASES" | grep -c . || true)"
if [ "$SKIP_PRUNE" = false ] && [ "$TOTAL" -gt "$KEEP_COUNT" ]; then
  PRUNE_UPTO=$((TOTAL - KEEP_COUNT))
  INDEX=0
  while IFS= read -r release_name; do
    [ -n "$release_name" ] || continue
    if [ "$INDEX" -ge "$PRUNE_UPTO" ]; then
      break
    fi
    candidate="$RELEASES_DIR/$release_name"
    # Never what `current` points at, and on Windows never the release this
    # updater is itself running from either (deleting a script under a running
    # bash is not something to try). Compared case-insensitively there.
    if ! same_native_path "$candidate" "$KEEP_DIR" &&
      ! { is_windows && same_native_path "$candidate" "$RUNNING_RELEASE"; }; then
      if printf '%s\n' "$IN_USE_RELEASES" | grep -qxF "$release_name"; then
        echo "keeping release $release_name: a running process still uses it" >&2
      elif is_windows; then
        # A file Windows has locked cannot be deleted; that must not turn a
        # finished update into a failed one. The rest is retried by the next.
        rm -rf "$candidate" ||
          echo "warning: could not remove release $release_name completely (a file is locked?) — leaving it for the next update" >&2
      else
        rm -rf "$candidate"
      fi
    fi
    INDEX=$((INDEX + 1))
  done <<EOF
$ALL_RELEASES
EOF
fi

write_status "done"

# --- the one-shot launchd job cleans up after itself (macOS) ---
if is_darwin; then
  # LAST statement on purpose: `launchctl bootout` kills this very process
  # (this job is the one src/routes/updates.ts bootstrapped), so nothing may
  # follow it. The plist goes first — the bootout is what stops the job, and
  # removing the file is what stops it from being loaded again at login.
  # `|| true`: the plist may not exist (a manual invocation, or an rm that
  # refuses the path), and neither is a reason to fail an update that has
  # already succeeded.
  rm -f "$MULLION_HOME/logs/com.mullion.update-$VERSION.plist" 2>/dev/null || true
  launchctl bootout "$(launchd_gui_domain)/com.mullion.update-$VERSION" 2>/dev/null || true
fi
