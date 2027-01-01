#!/usr/bin/env bash
# First-time bootstrap for the versioned-release deploy layout (see
# deploy/README.md). Never run by this repo's CI to actually provision
# anything — this is a one-shot "set up a fresh prod install" script, run by
# hand once per host (or by an Ansible role — see deploy/README.md's
# "Automating agent deploys" section). CI does exercise this script's own
# logic under test/scripts/install.test.ts (issue #1469), sandboxed with a
# temp $HOME and stubbed systemd/network — see that file and docs/ci-cd.md.
# Also not idempotent in every regard. Applying an update afterwards is the
# in-app Settings -> Server info "Update now" button
# (POST /api/updates/apply), which uses scripts/self-update.sh instead.
#
# Runs from a checkout of this repo OR from inside a release tarball — it
# reads deploy/mullion.service / deploy/mullion-agent.service (and, on
# macOS, deploy/launchd/*.plist) as templates, relative to this script's own
# location, and it sources ../scripts/portable.sh the same way. Both
# relative paths hold in a checkout AND in the release tarball, because the
# tarball ships deploy/ beside scripts/ (see
# scripts/assemble-release-tarball.sh). A fresh prod host therefore needs
# NEITHER a build toolchain NOR a clone: deploy/mullion-install.sh fetches
# the published release, verifies its checksum, and runs the copy of this
# script that is inside it. The app itself is always installed from the
# CI-built release tarball, never built from a checkout.
#
# Usage: deploy/install.sh [--role primary|agent] <mullion-home> [owner/repo]
#   --role        primary (default) or agent — see deploy/README.md's env
#                 contract table for what each role's .env needs. Installs
#                 mullion.service for primary, mullion-agent.service for
#                 agent (issue #245 / roadmap 7.1 and 7.7).
#   --no-systemd  skip installing/reloading the systemd --user service unit
#                 (useful for sandboxes, tests, containers, or when systemd
#                 is managed externally). Can also be enabled via
#                 MULLION_SKIP_SYSTEMD (1, true, yes or on — any case,
#                 trimmed). An unrecognised value warns and still installs.
#   mullion-home  absolute (or relative, resolved to absolute) path to the
#                 install root — parent of releases/, current, data/, .env.
#                 e.g. ~/opt/mullion
#   owner/repo    defaults to MULLION_UPDATE_REPO's own default
#                 (s3ntin3l8/mullion-session-manager) — override only for a
#                 fork publishing releases elsewhere.
#
# On Windows (issue #2160, part of #1728) run it from Git for Windows' bash —
# deploy/mullion-install.sh fetches and runs it, as elsewhere. The job is a
# per-user scheduled task started at logon (deploy/windows/register-task.ps1),
# the role must be `agent`, and no elevation is needed (see deploy/README.md
# for the account types that was checked with). Pass the
# install root as a Windows-style path, e.g. ~/AppData/Local/Mullion. See
# deploy/README.md's Windows section.

set -euo pipefail

# Issue #1718 (roadmap 8.4) — the installer runs on macOS too, where the job
# is a launchd agent instead of a systemd --user unit, and where a stock Mac
# has neither GNU coreutils nor bash 4. The portable spellings of the handful
# of GNU-isms this script used live in scripts/portable.sh, which is sourced
# here (and shipped inside every release tarball for the updater's own use).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../scripts/portable.sh
. "$SCRIPT_DIR/../scripts/portable.sh"

# trim_value VALUE — VALUE without its surrounding whitespace.
#
# Hermes review, PR #529 (fifth round): src/app.ts checks `.trim() !== ""`,
# not just non-empty — a whitespace-only value (e.g. a stray space from a
# templating bug) would pass a plain `[ -n ]` check but still fail app.ts's
# own check at boot. Hoisted above the role branches below (was previously
# defined only inside the agent branch) — issue #1458 needs the same check
# for the primary branch's own auth-completeness warning.
trim_value() {
  local v="${1:-}"
  while [[ "$v" == [[:space:]]* ]]; do v="${v#[[:space:]]}"; done
  while [[ "$v" == *[[:space:]] ]]; do v="${v%[[:space:]]}"; done
  printf '%s' "$v"
}

# is_blank VALUE — true when VALUE is empty or only whitespace (the check
# src/app.ts's own `.trim() !== ""` makes).
is_blank() {
  [ -z "$(trim_value "${1:-}")" ]
}

# truthy_flag FLAG VALUE [CONSEQUENCE] — true when VALUE is a recognised
# truthy spelling of FLAG, false when it is a recognised "off" spelling (or
# is unset). An unrecognised value warns and counts as off.
#
# The caller is not always a shell: Ansible/Jinja renders a YAML boolean as
# `True` (not `true`), an operator may write `TRUE`, `yes` or `on`, and a
# templating bug can leave a stray space around the value. Before this
# helper each of these flags compared ONE exact string, so every other
# spelling silently took the "off" branch — a role that templated
# `mullion_pairing_force: true` looked like it had worked while the flag
# stayed off, and a role that templated `mullion_pairing_code_stdin: true`
# never read the code it piped in.
truthy_flag() {
  local flag="${1:-}" raw="${2:-}" consequence="${3:-}" value
  # Trim the surrounding whitespace (a stray space from a templating bug
  # must not decide the flag), then fold the case so `True` and `TRUE` mean
  # what `true` means.
  value="$(printf '%s' "$(trim_value "$raw")" | tr '[:upper:]' '[:lower:]')"
  case "$value" in
    # Truthy: the spellings Ansible/Jinja and YAML 1.1 accept for a boolean
    # true (a YAML `true` reaches a shell as "True", not "true").
    1 | true | yes | on) return 0 ;;
    # An explicit "off" (and the unset default) — recognised, so it is not
    # worth a warning.
    "" | 0 | false | no | off) return 1 ;;
  esac
  # Unrecognised: say so instead of silently ignoring what the caller
  # asked for.
  if [ -n "$consequence" ]; then
    echo "WARNING: $flag='$raw' is not a recognised value (use 1, true, yes or on) — it is treated as off, so $consequence." >&2
  else
    echo "WARNING: $flag='$raw' is not a recognised value (use 1, true, yes or on) — it is treated as off." >&2
  fi
  return 1
}

usage() {
  echo "usage: deploy/install.sh [--role primary|agent] [--no-systemd] <mullion-home> [owner/repo]" >&2
}

ROLE="primary"
# The flag keeps its name for compatibility (and so does the env var), but
# what it skips is now "the service": the systemd --user unit on Linux, the
# launchd agent job on macOS (issue #1718).
SKIP_SERVICE=false
# Issue #3505 — the same truthy rules as the other install flags. The helper
# is defined above this read: it used to live further down, so only the exact
# strings "1" and "true" were recognised and a YAML `True` still installed.
if truthy_flag MULLION_SKIP_SYSTEMD "${MULLION_SKIP_SYSTEMD:-}" "the systemd unit is still installed"; then
  SKIP_SERVICE=true
fi
POSITIONAL=()
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help)
      # Hermes review, PR #529: -h (single dash) doesn't match the --*
      # unknown-flag case below, so without this it fell into the
      # positional bucket and became the install-root path instead of
      # printing usage — a confusing failure far from what was asked for.
      usage
      exit 0
      ;;
    --role)
      # Hermes review, PR #529: ${2:?...} when --role is the LAST argument
      # surfaces as a raw "bash: 2: --role requires a value..." unbound-
      # variable message instead of a clean error — ${2:-} leaves ROLE
      # empty in that case instead, which the existing "must be 'primary'
      # or 'agent'" validation below already reports cleanly. `shift`
      # (not `shift 2`) when $2 was never actually there avoids a shift
      # count out of range error too.
      ROLE="${2:-}"
      shift
      [ $# -gt 0 ] && shift
      ;;
    --role=*)
      ROLE="${1#--role=}"
      shift
      ;;
    --no-systemd)
      SKIP_SERVICE=true
      shift
      ;;
    --*)
      # Hermes review, PR #529: an unrecognized --flag (e.g. a typo'd
      # --roll) previously fell into the positional bucket below and got
      # silently treated as the install-root path — a confusing failure
      # mode far from the actual typo. Fail fast instead.
      echo "Unknown flag: $1" >&2
      exit 1
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done
set -- "${POSITIONAL[@]+"${POSITIONAL[@]}"}"

if [ "$ROLE" != "primary" ] && [ "$ROLE" != "agent" ]; then
  echo "--role must be 'primary' or 'agent' (got: $ROLE)" >&2
  exit 1
fi

MULLION_HOME_INPUT="${1:?usage: deploy/install.sh [--role primary|agent] [--no-systemd] <mullion-home> [owner/repo]}"
REPO="${2:-s3ntin3l8/mullion-session-manager}"
echo "==> Role: $ROLE"

# The platform decides which job type this host gets: a launchd agent plist
# on macOS, a systemd --user unit on Linux (issue #1718), a per-user scheduled
# task on Windows (issue #2160) — where this script runs in Git for Windows'
# bash, which Mullion needs there anyway (sessions run in it).
PLATFORM="$(uname -s)"
if [ "$PLATFORM" = "Darwin" ]; then
  PLATFORM_KIND="launchd"
elif is_windows; then
  PLATFORM_KIND="windows"
else
  PLATFORM_KIND="systemd"
fi
echo "==> Platform: $PLATFORM ($PLATFORM_KIND)"

# A Windows host is an AGENT host so far (#1728): the database, the frontend
# and the gateway story have never been run there. Refused up front, before
# anything is downloaded or written.
if [ "$PLATFORM_KIND" = "windows" ] && [ "$ROLE" != "agent" ]; then
  echo "--role $ROLE is not supported on Windows yet — a Windows host runs as an agent (--role agent)." >&2
  echo "See deploy/README.md's Windows section and https://github.com/$REPO/issues/1728." >&2
  exit 1
fi

echo "==> Checking host prerequisites"
missing=()
# `timeout` and `sha256sum` used to be listed here; both are GNU coreutils and
# neither exists on a stock macOS — the portable spellings now live in
# scripts/portable.sh (a watchdog and `shasum`), so they are no longer
# prerequisites at all.
#
# `dtach` is not one on Windows: a session's persistence there comes from the
# detached pty-host master (src/pty-host/), not from dtach. `cygpath` ships
# with Git Bash and is how the paths handed to Windows programs are written.
if [ "$PLATFORM_KIND" = "windows" ]; then
  REQUIRED_BINS=(node npm curl tar cygpath)
else
  REQUIRED_BINS=(node npm dtach curl tar)
fi
for bin in "${REQUIRED_BINS[@]}"; do
  command -v "$bin" >/dev/null 2>&1 || missing+=("$bin")
done
if [ "$SKIP_SERVICE" = false ]; then
  if [ "$PLATFORM_KIND" = "launchd" ]; then
    command -v launchctl >/dev/null 2>&1 || missing+=("launchctl")
  elif [ "$PLATFORM_KIND" = "windows" ]; then
    # Windows PowerShell registers the scheduled task (deploy/windows/register-task.ps1).
    command -v powershell.exe >/dev/null 2>&1 || missing+=("powershell.exe")
  else
    for bin in systemd-run systemctl; do
      command -v "$bin" >/dev/null 2>&1 || missing+=("$bin")
    done
  fi
fi
if [ "${#missing[@]}" -gt 0 ]; then
  echo "Missing required host binaries: ${missing[*]}" >&2
  if [ "$PLATFORM_KIND" = "launchd" ]; then
    echo "See deploy/README.md's prerequisites (Node 26, dtach, launchctl, and —" >&2
    echo "for the native-module compile step below — python3/make/g++)." >&2
  elif [ "$PLATFORM_KIND" = "windows" ]; then
    echo "See deploy/README.md's Windows section: Node 26 and Git for Windows," >&2
    echo "run from Git Bash. No C++ build tools are needed." >&2
  else
    echo "See deploy/README.md's prerequisites (Node 26, dtach, a systemd --user" >&2
    echo "session, and — for the native-module compile step below — python3/make/g++)." >&2
  fi
  exit 1
fi

# `bwrap` (bubblewrap) is OPTIONAL, not required — issue #1081. When
# present (and actually usable; scaffold-generate.ts's own runtime probe is
# what decides that, not this check) it lets `/setup/generate`'s agent turn
# run inside a real process-level sandbox instead of relying solely on the
# structural PR-pipeline guarantee. Absent, generation degrades gracefully
# to that structural-only guarantee, with a warning logged at generation
# time — so this is a heads-up, not a hard prerequisite failure.
if ! command -v bwrap >/dev/null 2>&1; then
  echo "NOTE: 'bwrap' (bubblewrap) not found — optional; see deploy/README.md's" >&2
  echo "Host prerequisites section. Without it, scaffold-generate's agent turn" >&2
  echo "runs without process-level sandboxing (structural guarantee only)." >&2
fi

NODE_PATH="$(command -v node)"
echo "    node: $NODE_PATH ($("$NODE_PATH" --version))"

# package.json's engines.node is >=26 and nothing else enforces it before
# `npm ci` fails obscurely (or a native module is built for the wrong ABI).
# Checked on Windows, where a Node is easy to have installed long ago and
# forgotten; the bootstrap (deploy/windows/mullion-install.ps1) supplies a
# private one when none is good enough.
if [ "$PLATFORM_KIND" = "windows" ]; then
  NODE_MAJOR="$("$NODE_PATH" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "${NODE_MAJOR:-0}" -lt 26 ] 2>/dev/null; then
    echo "Mullion needs Node 26 or newer, but $NODE_PATH is $("$NODE_PATH" --version)." >&2
    echo "Install Node 26+ (https://nodejs.org/), or use deploy/windows/mullion-install.ps1," >&2
    echo "which downloads a private copy for Mullion; then run this again." >&2
    exit 1
  fi
fi

# The limit for `npm ci` and for the Chromium install here. self-update.sh
# gives its `npm ci` longer, since it runs on a host that is already busy.
NPM_CI_TIMEOUT_SECONDS=600

# Issue #3577 — the agent-side enrollment-token bootstrap is gone. An old
# Ansible role (or a caller) that still sets either variable must not break a
# converge: the run carries on, writes no token, and prints ONE notice. The
# value itself is never echoed, and never written to .env or a process
# argument.
if [ "$ROLE" = "agent" ] && { [ -n "${MULLION_AGENT_ENROLLMENT_TOKEN:-}" ] || [ -n "${MULLION_AGENT_ENROLLMENT_TOKEN_STDIN:-}" ]; }; then
  echo "NOTICE: MULLION_AGENT_ENROLLMENT_TOKEN/MULLION_AGENT_ENROLLMENT_TOKEN_STDIN are ignored — the agent-side enrollment-token bootstrap has been removed. Pair this host with a one-time pairing code instead (MULLION_AGENT_PAIRING_CODE_STDIN=1); see deploy/README.md, \"Automating agent deploys\"." >&2
fi

# Issue #2703 / #3437 — the one-time pairing code from stdin, for a caller that
# must not put it in an environment (a `ssh host install.sh` pipeline, a CI
# secret store): MULLION_AGENT_PAIRING_CODE_STDIN=1 reads the FIRST LINE of
# stdin. It never appears in a process argument. Agent role only, so a primary
# install never consumes stdin it was not asked to.
#
# Issue #3498 — the *_STDIN flag is read through truthy_flag, not through an
# exact `= "1"` comparison: a role that templates a YAML boolean
# (`mullion_pairing_code_stdin: true`) delivers "True", and the exact
# comparison then read NOTHING — the piped pairing code was never taken, so
# the install fell through to the "no machine identity" warning and
# left an agent that crash-loops.
STDIN_PAIRING_CODE=false
if [ "$ROLE" = "agent" ]; then
  if truthy_flag MULLION_AGENT_PAIRING_CODE_STDIN "${MULLION_AGENT_PAIRING_CODE_STDIN:-}" "the pairing code is not read from stdin"; then
    STDIN_PAIRING_CODE=true
  fi
fi
if [ "$STDIN_PAIRING_CODE" = true ]; then
  stdin_code=""
  IFS= read -r stdin_code || true
  stdin_code="${stdin_code%$'\r'}"
  if [ -z "${stdin_code//[[:space:]]/}" ]; then
    echo "MULLION_AGENT_PAIRING_CODE_STDIN was set but stdin carried no pairing code on its first line." >&2
    exit 1
  fi
  # Issue #3499 — the code reaches the redeem step through the pipe it already
  # uses, so it must NOT be exported: an exported variable sits in the redeem
  # child's environment (and in every other command's environment) until the
  # `unset` far below, which is exactly what the docs promise it does not do.
  # `unset` first: a caller may have exported MULLION_AGENT_PAIRING_CODE
  # itself, and a re-assignment would keep that export attribute.
  unset MULLION_AGENT_PAIRING_CODE
  MULLION_AGENT_PAIRING_CODE="$stdin_code"
  unset stdin_code
fi

mkdir -p "$MULLION_HOME_INPUT"
MULLION_HOME="$(cd "$MULLION_HOME_INPUT" && pwd)"
# On Windows Git Bash's `pwd` is an MSYS path (/c/Users/me/Mullion), which
# Node reads as a path on the CURRENT drive. Everything written to the .env,
# the task and install.json must be a path Node and Windows understand, and
# the mixed form (C:/Users/me/Mullion) is also one Git Bash itself accepts —
# so it is the form used throughout. A no-op elsewhere.
MULLION_HOME="$(native_path "$MULLION_HOME")"
echo "==> Installing into $MULLION_HOME"

# Issue #2703 — fingerprint of the .env as found, so a running unit is
# restarted below when this run changed it (`enable --now` does nothing for a
# unit that is already running, and an agent only reads its .env at start).
ENV_SUM_BEFORE="$(cksum <"$MULLION_HOME/.env" 2>/dev/null || echo none)"
if [ -f "$MULLION_HOME/.env" ]; then
  # Hermes review, PR #529: an existing .env from a prior run at a
  # different --role must not be silently kept while THIS run installs the
  # other role's systemd unit — that leaves a host booting as primary (per
  # its own .env) with the agent unit enabled, or vice versa, with no error
  # at all. grep, not `source`ing the file: .env may contain values with
  # shell-special characters that aren't safe to eval. Defaults to
  # "primary" when the line is absent entirely (a legacy/hand-written .env
  # that never set MULLION_ROLE at all) — src/plugins/env.ts's own schema
  # default is "primary", so an empty grep result means primary just as
  # much as an explicit line would; skipping the check in that case (as an
  # earlier version of this fix did) would leave the exact gap it exists
  # to close.
  #
  # Independent review, PR #529: strip a trailing \r (a .env templated on
  # or transferred from Windows), surrounding quotes, and whitespace — a
  # hand-authored `MULLION_ROLE="agent"` (this section's own docs invite
  # operators to hand-template .env themselves) would otherwise never
  # string-equal the validated $ROLE and trip a false-positive refusal.
  # NOT handled, deliberately: spaces around the `=` itself
  # (`MULLION_ROLE = agent`) — that's not valid dotenv syntax and the grep
  # below won't match the line at all, so it's treated the same as the
  # line being absent (defaults to "primary" just below).
  #
  # Checked here, immediately after resolving $MULLION_HOME — deliberately
  # BEFORE the release download/npm ci/Playwright install/symlink-flip
  # below, so a mismatch is caught before any of that runs, not after
  # (Hermes review, PR #529: catching it after those steps means a refused
  # run still wasted minutes and already mutated the host).
  EXISTING_ROLE="$(grep -E '^MULLION_ROLE=' "$MULLION_HOME/.env" | tail -1 | cut -d= -f2- || true)"
  EXISTING_ROLE="${EXISTING_ROLE%$'\r'}"
  # Hermes review, PR #529 (fifth round): a sed BRE-anchor escaping bug in
  # an earlier version of this trim made the trailing-quote strip a no-op
  # for some sed dialects. Pure bash parameter expansion instead — no
  # regex, no dialect ambiguity, and it's simpler than the sed pipeline it
  # replaces. Strips at most one layer of whitespace, then at most one
  # matching quote character, from each end.
  while [[ "$EXISTING_ROLE" == [[:space:]]* ]]; do EXISTING_ROLE="${EXISTING_ROLE#[[:space:]]}"; done
  while [[ "$EXISTING_ROLE" == *[[:space:]] ]]; do EXISTING_ROLE="${EXISTING_ROLE%[[:space:]]}"; done
  case "$EXISTING_ROLE" in
    \"*) EXISTING_ROLE="${EXISTING_ROLE#\"}" ;;
    \'*) EXISTING_ROLE="${EXISTING_ROLE#\'}" ;;
  esac
  case "$EXISTING_ROLE" in
    *\") EXISTING_ROLE="${EXISTING_ROLE%\"}" ;;
    *\') EXISTING_ROLE="${EXISTING_ROLE%\'}" ;;
  esac
  EXISTING_ROLE="${EXISTING_ROLE:-primary}"
  if [ "$EXISTING_ROLE" != "$ROLE" ]; then
    echo "$MULLION_HOME/.env already has MULLION_ROLE=$EXISTING_ROLE, but --role $ROLE was requested." >&2
    echo "Refusing to install the $ROLE service over a $EXISTING_ROLE .env — fix one or the other first." >&2
    exit 1
  fi
fi

mkdir -p "$MULLION_HOME/releases" "$MULLION_HOME/data/sessions" "$MULLION_HOME/data/browsers" "$MULLION_HOME/browsers"
# Owner-only, on a rerun too: the database and the session tokens live here.
if [ "$PLATFORM_KIND" != "windows" ]; then
  chmod 700 "$MULLION_HOME/data" "$MULLION_HOME/data/sessions"
fi

if [ -n "${MULLION_INSTALL_TAG:-}" ]; then
  # A pinned release (the Windows bootstrap's -Version, deploy/windows/
  # mullion-install.ps1), optionally from a release-shaped directory instead of
  # GitHub (MULLION_INSTALL_BASE_URL: <tarball> and <tarball>.sha256 under it;
  # curl accepts a file:// URL) — which is how a release is installed before it
  # is published, or in a test. The checksum is verified below exactly as for
  # a looked-up one.
  VERSION="${MULLION_INSTALL_TAG#v}"
  _release_base="${MULLION_INSTALL_BASE_URL:-https://github.com/$REPO/releases/download/$MULLION_INSTALL_TAG}"
  ASSET_URL="${_release_base%/}/mullion-$VERSION.tgz"
  CHECKSUM_URL="$ASSET_URL.sha256"
  echo "==> Installing the pinned release $VERSION of $REPO"
else
  echo "==> Looking up the latest release of $REPO"
  RELEASE_JSON="$(curl -fsSL -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$REPO/releases/latest")"
  VERSION="$(printf '%s' "$RELEASE_JSON" | "$NODE_PATH" -e \
    'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write((d.tag_name||"").replace(/^v/,""))')"
  ASSET_URL="$(printf '%s' "$RELEASE_JSON" | "$NODE_PATH" -e \
    'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));const a=(d.assets||[]).find(x=>x.name.endsWith(".tgz"));process.stdout.write(a?a.browser_download_url:"")')"
  CHECKSUM_URL="$(printf '%s' "$RELEASE_JSON" | "$NODE_PATH" -e \
    'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));const a=(d.assets||[]).find(x=>x.name.endsWith(".sha256"));process.stdout.write(a?a.browser_download_url:"")')"
  if [ -z "$VERSION" ] || [ -z "$ASSET_URL" ] || [ -z "$CHECKSUM_URL" ]; then
    echo "Could not find a .tgz release asset (and its .sha256 checksum) for $REPO's latest release." >&2
    echo "Has the release-please.yml build-tarball job run yet?" >&2
    exit 1
  fi
  echo "    latest release: $VERSION"
fi

RELEASES_DIR="$MULLION_HOME/releases"
RELEASE_DIR="$RELEASES_DIR/$VERSION"
# Hidden names, so release listing and pruning ignore them. Remove the ones an
# earlier run could not (killed, or files still locked).
rm -rf "$RELEASES_DIR"/.staging-* "$RELEASES_DIR"/.replaced-* ||
  echo "WARNING: could not remove leftovers of an earlier run in $RELEASES_DIR" >&2

# Phase 3 (#179): `playwright` is a runtime dependency (see package.json),
# but `npm ci` alone never downloads its Chromium binary — that only
# happens via this explicit `playwright install` call. Deliberately NOT a
# package.json postinstall hook: that would re-run (and re-download) on
# every `npm ci` anywhere, including this repo's own CI. Installed
# unconditionally at install/update time (matching issue #179's own
# requirement) regardless of whether BROWSER_ENABLED is ever turned on —
# the feature itself stays off by default (src/plugins/env.ts), so this is
# purely a one-time disk/bandwidth cost, not a running-process cost.
# PLAYWRIGHT_BROWSERS_PATH is set to an absolute path OUTSIDE $RELEASE_DIR
# (see the data/ layout note above) so the downloaded browser survives the
# next update's `current` symlink flip instead of being orphaned with this
# release.
install_chromium() {
  ( cd "$1" \
    && PATH="$(dirname "$NODE_PATH"):$PATH" \
       PLAYWRIGHT_BROWSERS_PATH="$MULLION_HOME/browsers" \
       run_with_timeout "$NPM_CI_TIMEOUT_SECONDS" npx playwright install chromium )
}

# A directory alone does not mean an installed release: an earlier run may have
# failed halfway (issue #4447).
if [ -d "$RELEASE_DIR" ] && PROBLEM="$(release_problem "$NODE_PATH" "$RELEASE_DIR")"; then
  echo "    $RELEASE_DIR already exists, reusing it"
else
  if [ -d "$RELEASE_DIR" ]; then
    echo "    $RELEASE_DIR is not usable ($PROBLEM), installing it again"
  fi
  echo "==> Downloading and installing $VERSION"
  TMP_DIR="$(mktemp -d)"
  STAGING_DIR="$RELEASES_DIR/.staging-$VERSION.$$"
  trap 'rm -rf "$TMP_DIR" "$STAGING_DIR"' EXIT
  TARBALL_NAME="mullion-$VERSION.tgz"
  curl -fsSL -o "$TMP_DIR/$TARBALL_NAME" "$ASSET_URL"
  curl -fsSL -o "$TMP_DIR/$TARBALL_NAME.sha256" "$CHECKSUM_URL"
  # Same verification self-update.sh performs before every later update —
  # see its own comment on why both files must share $TMP_DIR (Hermes
  # review, PR #54).
  verify_sha256 "$TMP_DIR" "$TARBALL_NAME.sha256" ||
    { echo "checksum verification failed for $TARBALL_NAME" >&2; exit 1; }
  mkdir "$STAGING_DIR"
  tar -xzf "$TMP_DIR/$TARBALL_NAME" -C "$STAGING_DIR"
  # Same PATH fix self-update.sh applies — a bare `npm ci` needs `npm`
  # resolvable, which isn't guaranteed by every shell this script might run
  # under (though usually fine interactively, unlike the systemd unit).
  ( cd "$STAGING_DIR" \
    && PATH="$(dirname "$NODE_PATH"):$PATH" \
       run_with_timeout "$NPM_CI_TIMEOUT_SECONDS" npm ci --omit=dev )
  echo "==> Installing Playwright's Chromium browser"
  install_chromium "$STAGING_DIR"
  PROBLEM="$(release_problem "$NODE_PATH" "$STAGING_DIR")" ||
    { echo "the new release failed verification: $PROBLEM" >&2; exit 1; }
  # node-gyp's build files are the only ones that record the staging path; only
  # a rebuild reads them, and it regenerates them.
  rm -f "$STAGING_DIR"/node_modules/node-pty/build/Makefile \
    "$STAGING_DIR"/node_modules/node-pty/build/config.gypi
  # An unusable release is moved aside, never deleted first: `current` may point
  # at it, with a service running from it.
  REPLACED_DIR="$RELEASES_DIR/.replaced-$VERSION.$$"
  if [ -d "$RELEASE_DIR" ]; then
    mv "$RELEASE_DIR" "$REPLACED_DIR" ||
      { echo "could not replace $RELEASE_DIR — stop the Mullion service and run this again" >&2; exit 1; }
  fi
  if ! mv "$STAGING_DIR" "$RELEASE_DIR"; then
    [ ! -d "$REPLACED_DIR" ] || mv "$REPLACED_DIR" "$RELEASE_DIR"
    exit 1
  fi
  rm -rf "$REPLACED_DIR" ||
    echo "WARNING: could not remove $REPLACED_DIR — the next run tries again" >&2
  # Playwright records which package installed a browser and later deletes the
  # ones nothing records, so register the final path too (cached: no download).
  install_chromium "$RELEASE_DIR" ||
    echo "WARNING: could not register Chromium for $RELEASE_DIR" >&2
fi

echo "==> Pointing current -> $VERSION"
# `ln -sfn`/`mv -T` are GNU spellings; BSD ln has no -n and BSD mv has no -T
# (and plain mv would move the temp link INTO the directory `current` points
# at). The helper replaces the symlink itself on both platforms. On Windows
# the "symlink" is a directory junction (scripts/portable.sh), which needs no
# Developer Mode or administrator rights.
remove_dir_link "$MULLION_HOME/current.tmp"
make_dir_link "$RELEASE_DIR" "$MULLION_HOME/current.tmp"
replace_symlink "$MULLION_HOME/current.tmp" "$MULLION_HOME/current"

# Phase 4 (#134, PR7) — points at $MULLION_HOME/current (the symlink just
# flipped above), not its realpath, so a later release flip (including
# every scripts/self-update.sh run — see that script's matching step)
# never needs this symlink itself touched again. Guarded on the target
# actually existing: the release this host is installing might predate
# `make build` copying src/cli into dist/cli at all (e.g. installing
# during the window between this shipping and the next release-please
# tag) — an unconditional `ln -sfn` would happily create a dangling
# symlink in that case (code review, PR #403).
MULLION_CLI_LINKED=false
# Where the CLI goes, relative to $HOME. ~/.local/bin is on a Linux or Mac
# user's PATH by their distro's / shell's profile, but NOT on Git Bash's:
# its /etc/profile.d/env.sh puts ~/bin there, and that is what a session's
# login shell (`bash -lc`) sees (issue #2160). A Windows machine that happens
# to have ~/.local/bin on its Windows PATH for other tools would hide the
# difference — which is how it was nearly missed.
if [ "$PLATFORM_KIND" = "windows" ]; then
  CLI_BIN_DIR="bin"
else
  CLI_BIN_DIR=".local/bin"
fi
if [ -f "$MULLION_HOME/current/dist/cli/mullion.mjs" ]; then
  echo "==> Linking mullion CLI to ~/$CLI_BIN_DIR/mullion"
  mkdir -p ~/"$CLI_BIN_DIR"
  rm -f ~/"$CLI_BIN_DIR"/mullion 2>/dev/null || true
  if [ "$PLATFORM_KIND" = "windows" ]; then
    # A launcher script that follows `current` instead of a symlink (which
    # Git Bash would make a copy of) — see write_windows_cli_launcher in
    # scripts/portable.sh. It is what a Git Bash session, where the agents
    # run `mullion`, finds on PATH.
    write_windows_cli_launcher "$NODE_PATH" "$MULLION_HOME" ~/"$CLI_BIN_DIR"/mullion
  else
    ln -s "$MULLION_HOME/current/dist/cli/mullion.mjs" ~/"$CLI_BIN_DIR"/mullion
  fi
  MULLION_CLI_LINKED=true
else
  echo "==> mullion CLI not present in this release (dist/cli/mullion.mjs missing) — skipping ~/$CLI_BIN_DIR/mullion link"
fi

# is_blank and trim_value live above, next to truthy_flag (issue #3498
# moved them up there so one trim serves all three).

# env_value KEY — the last value of KEY in $MULLION_HOME/.env (empty when absent).
env_value() {
  grep -E "^$1=" "$MULLION_HOME/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r' |
    sed -E -e '/^"/{s/^"([^"]*)".*/\1/;b' -e '}' -e "/^'/{s/^'([^']*)'.*/\\1/;b" -e '}' -e 's/[[:space:]]+#.*$//' || true
}

# set_env_value KEY VALUE — replace KEY's line in $MULLION_HOME/.env, or append
# it. The file is rewritten through a 0600 temp file in the same directory, so
# it is never readable by others, even briefly.
set_env_value() {
  local key="$1" val="$2" f="$MULLION_HOME/.env" tmp kept rc=0
  # grep exits 1 when nothing is left (fine) and 2 when it cannot read the
  # file; replacing the .env then would drop every line it holds.
  kept="$(grep -v "^${key}=" "$f")" || rc=$?
  if [ "$rc" -gt 1 ]; then
    echo "error: could not read $f to set $key" >&2
    return 1
  fi
  tmp="$(umask 077 && mktemp "$f.XXXXXX")"
  { [ -z "$kept" ] || printf '%s\n' "$kept"; printf '%s=%s\n' "$key" "$val"; } >"$tmp"
  mv -f "$tmp" "$f"
}

PAIR_SESSIONS_DIR=""
if [ "$ROLE" = "agent" ]; then
  if [ -f "$MULLION_HOME/.env" ]; then
    PAIR_SESSIONS_DIR="$(env_value SESSIONS_DIR)"
    if is_blank "$PAIR_SESSIONS_DIR"; then
      PAIR_SESSIONS_DIR="./data/sessions"
    fi
  else
    PAIR_SESSIONS_DIR="$MULLION_HOME/data/sessions"
  fi
fi

# pair_identity_file SESSIONS_DIR — the machine-identity file a pairing
# redeem would write. A relative SESSIONS_DIR resolves against
# $MULLION_HOME/current (the redeem branch cds there), exactly like the
# redeem itself does — never against the installer's own working directory.
pair_identity_file() {
  case "$1" in
    /* | [A-Za-z]:/* | [A-Za-z]:\\*) printf '%s\n' "$1/agent-identity.json" ;;
    *) printf '%s\n' "$MULLION_HOME/current/$1/agent-identity.json" ;;
  esac
}

# identity_file_is_usable FILE — true when FILE is a machine identity the
# agent itself would accept: parseable JSON with a non-empty string hostId
# and a non-empty string machineCredential. This is the same shape check as
# loadAgentIdentity (src/services/agent-identity.ts), which treats anything
# else as "no identity" — so a truncated, hand-mangled or otherwise malformed
# file counts as NO identity here too, and a supplied pairing code is
# redeemed as usual (the redeem overwrites the broken file).
identity_file_is_usable() {
  local file="$1"
  [ -f "$file" ] || return 1
  "$NODE_PATH" -e '
    const fs = require("fs");
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    } catch {
      process.exit(1);
    }
    if (!parsed || typeof parsed !== "object") process.exit(1);
    if (typeof parsed.hostId !== "string" || !parsed.hostId) process.exit(1);
    if (typeof parsed.machineCredential !== "string" || !parsed.machineCredential) process.exit(1);
  ' "$file" >/dev/null 2>&1
}

PAIRED_THIS_RUN=false
if [ "$ROLE" = "agent" ] && ! is_blank "${MULLION_AGENT_PAIRING_CODE:-}"; then
  # Issue #3498 — a rerun of install.sh must NOT redeem a pairing code for a
  # host that is already paired. A pairing code is one-time: a second
  # converge would redeem a spent code (HTTP 401) and fail the play on every
  # run after the first, and a freshly minted code per run would replace the
  # agent's identity and create a new host row every time. So an existing,
  # usable identity means "already paired": the supplied code is ignored and
  # the identity file is left byte- and mtime-identical.
  #
  # MULLION_AGENT_PAIRING_FORCE=1 is the explicit opt-out — re-pair on
  # purpose (what "Bring a revoked agent back" in deploy/README.md relies
  # on): the code is redeemed and the identity overwritten, as before.
  #
  # The value is NORMALISED before it is read (truthy_flag), because the
  # caller is not always a shell: Ansible/Jinja renders a YAML boolean as
  # `True` (not `true`), and an operator may write `TRUE` or `yes`. Only the
  # exact strings `1`/`true` used to count, so every other spelling took the
  # skip branch below — the "Bring a revoked agent back" recipe looked like
  # it had worked while the agent stayed revoked. An unrecognised value warns
  # instead of being silently ignored — and it warns even when this run has
  # no identity to protect: the same typo would silently skip the re-pair on
  # the NEXT run, when the host IS paired — which is exactly the
  # revoked-agent case this flag exists for.
  PAIRING_FORCE=false
  PAIRING_FORCE_RAW="${MULLION_AGENT_PAIRING_FORCE:-}"
  if truthy_flag MULLION_AGENT_PAIRING_FORCE "$PAIRING_FORCE_RAW" "a supplied pairing code is ignored for an already-paired host"; then
    PAIRING_FORCE=true
  fi
  PAIR_IDENTITY_FILE="$(pair_identity_file "$PAIR_SESSIONS_DIR")"
  if [ "$PAIRING_FORCE" = false ] && identity_file_is_usable "$PAIR_IDENTITY_FILE"; then
    echo "==> Already paired ($PAIR_IDENTITY_FILE exists), so the supplied pairing code is ignored — set MULLION_AGENT_PAIRING_FORCE=1 to re-pair on purpose."
    unset MULLION_AGENT_PAIRING_CODE
  else
    PAIR_PRIMARY_URL="${MULLION_AGENT_PRIMARY_URL:-}"
    if is_blank "$PAIR_PRIMARY_URL" && [ -f "$MULLION_HOME/.env" ]; then
      PAIR_PRIMARY_URL="$(env_value MULLION_PRIMARY_URL)"
    fi
    if is_blank "$PAIR_PRIMARY_URL"; then
      echo "error: MULLION_AGENT_PAIRING_CODE requires MULLION_AGENT_PRIMARY_URL (or MULLION_PRIMARY_URL in $MULLION_HOME/.env) to be set." >&2
      exit 1
    fi
    # Issue #2194 — the pairing step is `mullion-host pair`, the same command
    # the desktop tray runs, so there is one implementation of it. A release
    # from before that command still ships dist/agent-pair.js.
    PAIR_CLI="$MULLION_HOME/current/dist/cli/host.mjs"
    PAIR_SCRIPT="$MULLION_HOME/current/dist/agent-pair.js"
    if [ ! -f "$PAIR_CLI" ] && [ ! -f "$PAIR_SCRIPT" ]; then
      echo "error: pairing helper not found at $PAIR_CLI — upgrade to a release that supports pairing codes." >&2
      exit 1
    fi
    echo "==> Redeeming pairing code with primary"
    case "$PAIR_SESSIONS_DIR" in
      /* | [A-Za-z]:/* | [A-Za-z]:\\*) ;;
      *)
        echo "WARNING: SESSIONS_DIR ($PAIR_SESSIONS_DIR) is relative, so the paired agent-identity.json will be written inside $MULLION_HOME/current and orphaned on the next release upgrade. Set SESSIONS_DIR to an absolute path outside the release directory (for example $MULLION_HOME/data/sessions) in $MULLION_HOME/.env." >&2
        ;;
    esac
    # --force: the already-paired decision was made above (with this script's
    # own MULLION_AGENT_PAIRING_FORCE semantics). --no-restart: the service is
    # (re)started further down, once its definition is written.
    if [ -f "$PAIR_CLI" ]; then
      PAIR_ARGS=("$PAIR_CLI" pair "$PAIR_PRIMARY_URL" --home "$MULLION_HOME" --force --no-restart)
    else
      PAIR_ARGS=("$PAIR_SCRIPT" --primary-url "$PAIR_PRIMARY_URL" --sessions-dir "$PAIR_SESSIONS_DIR")
    fi
    if [ -n "${MULLION_AGENT_NAME:-}" ]; then
      PAIR_ARGS+=(--name "$MULLION_AGENT_NAME")
    fi
    if [ -n "${MULLION_AGENT_ADVERTISE_URL:-}" ]; then
      PAIR_ARGS+=(--advertise-url "$MULLION_AGENT_ADVERTISE_URL")
    fi
    # Issue #3854 — a failed redeem (code invalid, expired, rate-limited, primary
    # unreachable) exits 6 behind an "error: pairing failed: <reason>" line, so
    # the bootstraps (mullion-install.sh --json, mullion-install.ps1) can tell it
    # from any other installer failure. They key on the line AND the status: a
    # bare 6 alone could be a leaked curl status ("couldn't resolve host").
    # The helper's messages never carry the code. PAIR_ARGS starts with the
    # helper itself (mullion-host, or agent-pair.js on an older release); both
    # end a failure with the bare reason as their last unindented stderr line.
    PAIR_ERR="$(mktemp)"
    if ! printf '%s\n' "$MULLION_AGENT_PAIRING_CODE" | ( cd "$MULLION_HOME/current" && "$NODE_PATH" "${PAIR_ARGS[@]}" ) 2>"$PAIR_ERR"; then
      # The last line that is not indented: the helper's own error message,
      # never a stack frame ("    at ...") of an unexpected crash.
      PAIR_REASON="$(grep -v '^[[:space:]]' "$PAIR_ERR" | sed '/^$/d' | tail -n 1 || true)"
      cat "$PAIR_ERR" >&2
      rm -f "$PAIR_ERR"
      unset MULLION_AGENT_PAIRING_CODE
      echo "error: pairing failed: ${PAIR_REASON:-the pairing helper exited with an error}" >&2
      exit 6
    fi
    cat "$PAIR_ERR" >&2
    rm -f "$PAIR_ERR"
    PAIRED_THIS_RUN=true
    unset MULLION_AGENT_PAIRING_CODE
  fi
fi

if [ -f "$MULLION_HOME/.env" ]; then
  # Role-mismatch already checked and enforced right after $MULLION_HOME
  # was resolved, above — before any expensive/mutating step ran.
  echo "==> $MULLION_HOME/.env already exists, keeping its existing settings"
  if [ "$ROLE" = "agent" ]; then
    # The one exception: values the caller passed on THIS run for what an
    # install is asked to fix up (the Windows bootstrap's -BindHost/-Port), so
    # re-running the installer with them is not a silent no-op.
    if [ -n "${MULLION_AGENT_HOST:-}" ]; then set_env_value HOST "$MULLION_AGENT_HOST"; echo "==> set HOST in $MULLION_HOME/.env"; fi
    if [ -n "${MULLION_AGENT_PORT:-}" ]; then set_env_value PORT "$MULLION_AGENT_PORT"; echo "==> set PORT in $MULLION_HOME/.env"; fi
    # Issue #3618 — a legacy agent whose .env holds only the removed static
    # token no longer boots (src/app.ts needs a paired identity). A rerun is
    # the documented upgrade path, so say so here instead of restarting a unit
    # that silently crash-loops.
    if ! is_blank "$(env_value MULLION_AGENT_TOKEN)" &&
      ! identity_file_is_usable "$(pair_identity_file "$PAIR_SESSIONS_DIR")"; then
      echo "WARNING: this agent has no machine identity — its .env still holds MULLION_AGENT_TOKEN, which is no longer read (issue #3618). It will fail to boot (src/app.ts's fail-closed check) and crash-loop under systemd until it is paired. Pass a pairing code (MULLION_AGENT_PAIRING_CODE_STDIN=1) when running this script." >&2
    fi
  fi
  # Hermes review, PR #529: content untouched, but permissions still
  # tightened — a legacy .env written at the ambient umask (644), or one
  # an operator hand-templated per this section's own docs, can hold
  # secrets just as much as a freshly-generated one.
  chmod 600 "$MULLION_HOME/.env"
elif [ "$ROLE" = "primary" ]; then
  echo "==> Writing $MULLION_HOME/.env (primary)"
  # Only the absolute-path overrides the versioned-release layout requires
  # (see deploy/README.md's "cwd-relative path" warning) plus the two
  # role/home settings — everything else keeps its src/plugins/env.ts
  # schema default. Not copied from .env.example: a fresh prod host installs
  # from the release tarball, not a full source checkout, so .env.example
  # may not even be present here.
  # Independent review, PR #529: umask 077 in a subshell (rather than
  # writing first and chmod 600-ing after) closes the brief window where
  # the freshly-created file would otherwise sit at the process's ambient
  # umask (typically 644) before its permissions were tightened.
  # Encrypts the stored credentials. Never printed, and only ever written into
  # a new .env.
  db_key="$("$NODE_PATH" -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64url"))')"
  ( umask 077 && cat > "$MULLION_HOME/.env" <<EOF
# Generated by deploy/install.sh. See .env.example in the source repo for
# the full list of tunables — only the settings this layout requires are
# set here; everything else uses its schema default.
DATABASE_URL=file:$MULLION_HOME/data/app.db
SESSIONS_DIR=$MULLION_HOME/data/sessions
MULLION_HOME=$MULLION_HOME
MULLION_ROLE=primary
# Encrypts the credentials stored in the database. Keep a copy: without this
# key they cannot be read again.
DB_ENCRYPTION_KEY=$db_key
# Phase 3 (#179) — the browser stays off until you turn it on in
# Settings → Browser; these two paths are pre-configured either way so turning it on
# later needs no reinstall. See deploy/README.md's Playwright prerequisites.
PLAYWRIGHT_BROWSERS_PATH=$MULLION_HOME/browsers
BROWSER_DATA_DIR=$MULLION_HOME/data/browsers

# Issue #603 / #1458 — src/app.ts refuses to boot a primary with none of
# MULLION_TRUST_GATEWAY/MULLION_AUTH_TOKEN/MULLION_OIDC_* configured. Pick
# ONE. See deploy/README.md's reverse-proxy gateway section / docs/auth.md.
EOF
  )
  # Issue #1458 — mirrors the agent branch's own MULLION_AGENT_* passthrough
  # below: set MULLION_INSTALL_TRUST_GATEWAY, or BOTH
  # MULLION_INSTALL_AUTH_TOKEN and MULLION_INSTALL_SESSION_SECRET, before
  # running this script (e.g. from an Ansible role) to configure auth
  # non-interactively instead of hitting the WARNING further down. Both
  # secrets go through printf, not the interpolated heredoc above, for the
  # same shell-injection reason the agent branch's MULLION_AGENT_* values do
  # (Hermes review, PR #529, fifth round) — a caller-supplied value
  # containing `$`/`` ` ``/`\` must never be shell-expanded at write time.
  # OIDC isn't offered here: all four MULLION_OIDC_* keys are required
  # together (oidc.ts's isOidcEnabled) and typically need a real, already-
  # provisioned client — better configured by hand or via Settings after
  # first boot than half-wired through install-time flags.
  # Issue #3498 — MULLION_INSTALL_TRUST_GATEWAY is read through truthy_flag
  # like the agent-side flags: a YAML boolean templated by Ansible/Jinja
  # arrives as "True", and the exact `= "true"` comparison this replaces
  # silently left the primary without a trust gateway — it then refused to
  # boot (src/app.ts's #603 fail-closed check) and crash-looped under
  # systemd, while the role looked like it had worked.
  INSTALL_TRUST_GATEWAY=false
  if truthy_flag MULLION_INSTALL_TRUST_GATEWAY "${MULLION_INSTALL_TRUST_GATEWAY:-}" "the generated .env gets no MULLION_TRUST_GATEWAY line, so the primary refuses to boot until an auth path is configured"; then
    INSTALL_TRUST_GATEWAY=true
  fi
  if [ "$INSTALL_TRUST_GATEWAY" = true ]; then
    # Hermes review — TRUST_GATEWAY wins outright when both paths are set
    # (README already says "Set ONE"); this NOTICE is the runtime backstop
    # for a misconfigured Ansible role that sets both without noticing.
    if ! is_blank "${MULLION_INSTALL_AUTH_TOKEN:-}" || ! is_blank "${MULLION_INSTALL_SESSION_SECRET:-}"; then
      echo "NOTICE: MULLION_INSTALL_AUTH_TOKEN/MULLION_INSTALL_SESSION_SECRET are set but ignored — MULLION_INSTALL_TRUST_GATEWAY=true already configures this primary's auth. Unset MULLION_INSTALL_TRUST_GATEWAY if you meant to use the token pair instead." >&2
    fi
    printf 'MULLION_TRUST_GATEWAY=true\n' >>"$MULLION_HOME/.env"
  elif ! is_blank "${MULLION_INSTALL_AUTH_TOKEN:-}" && ! is_blank "${MULLION_INSTALL_SESSION_SECRET:-}"; then
    # Hermes review (two rounds) — src/app.ts:130-138 refuses to boot with
    # MULLION_AUTH_TOKEN set and MULLION_SESSION_SECRET blank (nothing to
    # sign a session cookie with). Requiring BOTH here, not just writing
    # AUTH_TOKEN and letting SESSION_SECRET default to blank, means the
    # WARNING below is the only way this branch ever produces a half-
    # configured .env — an Ansible role that ships AUTH_TOKEN without
    # SESSION_SECRET gets neither line written (falls through to the
    # WARNING) instead of a silently-still-crash-looping "partial success".
    printf 'MULLION_AUTH_TOKEN=%s\n' "$MULLION_INSTALL_AUTH_TOKEN" >>"$MULLION_HOME/.env"
    printf 'MULLION_SESSION_SECRET=%s\n' "$MULLION_INSTALL_SESSION_SECRET" >>"$MULLION_HOME/.env"
  fi
  chmod 600 "$MULLION_HOME/.env"
  # Issue #1458 — mirrors app.ts's ACTUAL boot condition (same "must mirror
  # the real check, not just 'is anything set'" lesson as the agent
  # branch's own HAS_PAIRING_IDENTITY check above, Hermes
  # review PR #529 fourth round): AUTH_TOKEN with no SESSION_SECRET is
  # still a fail-closed boot, not a configured one, so it must not silently
  # suppress this warning. Without one of the two complete paths above (or
  # a subsequent hand edit), this primary crash-loops under systemd
  # (`enable --now` below starts a unit that immediately fails, every ~2s,
  # per src/app.ts's #603/#19 boot guards) instead of install.sh itself
  # catching it up front — same "warn here so journald spam isn't the
  # first sign something's missing" posture as the agent branch's own
  # credential-completeness warning. Only fires on a FRESH .env — the
  # existing-.env branch above leaves a pre-existing file untouched with no
  # warning at all, so re-running install.sh with these vars set against an
  # already-installed host does nothing; edit that file by hand instead.
  if [ "$INSTALL_TRUST_GATEWAY" = false ] &&
    { is_blank "${MULLION_INSTALL_AUTH_TOKEN:-}" || is_blank "${MULLION_INSTALL_SESSION_SECRET:-}"; }; then
    echo "WARNING: this primary has no auth configured in the generated .env — neither MULLION_TRUST_GATEWAY=true (if a reverse-proxy gateway like Traefik+Authentik already authenticates every request, see deploy/README.md) nor both MULLION_AUTH_TOKEN and MULLION_SESSION_SECRET (a shared secret pair, issues #19/#30 — required TOGETHER, one without the other still refuses to boot) nor MULLION_OIDC_* (all four required together — see docs/auth.md) is set. It will fail to boot at all (src/app.ts's #603 fail-closed check) and crash-loop under systemd until one full path is configured. Set MULLION_INSTALL_TRUST_GATEWAY=true, or both MULLION_INSTALL_AUTH_TOKEN and MULLION_INSTALL_SESSION_SECRET, before running this script, or edit \$MULLION_HOME/.env by hand." >&2
  fi
else
  echo "==> Writing $MULLION_HOME/.env (agent)"
  # Issue #245 / roadmap 7.1 + 7.7 — deliberately NO DATABASE_URL,
  # DB_ENCRYPTION_KEY, or FRONTEND_DIST: an agent is DB-less and serves no
  # frontend (src/app.ts's agent branch never registers dbPlugin/
  # staticPlugin). The MULLION_AGENT_*/MULLION_PRIMARY_URL values below are
  # read from this script's own environment if the caller (e.g. an Ansible
  # task) already exported them, so a fully automated deploy needs no manual
  # edit of this file at all — see deploy/README.md's "Automating agent
  # deploys" section. Left blank (with the schema's own empty-string default)
  # otherwise, for an operator to fill in by hand; src/app.ts refuses to boot
  # with neither auth path configured, so an incomplete file fails loudly on
  # first start rather than silently. The enrolling credential itself is never
  # written here: a pairing code is redeemed once into agent-identity.json
  # (issue #3437).
  # Independent review, PR #529: same umask-077-in-a-subshell reasoning as
  # the primary branch above — this file can hold secrets, so it must never
  # exist at the ambient umask even momentarily.
  #
  # Hermes review, PR #529 (fifth round): an earlier version of this
  # interpolated every MULLION_AGENT_* value directly inside an unquoted
  # <<EOF heredoc — a caller-supplied value (from Ansible/ansible-vault,
  # not this script's own control) containing `$`, `` ` ``, or `\` would
  # be shell-expanded (or, for `$(...)`/backticks, EXECUTED) at write
  # time, silently corrupting the credential into the exact crash-loop
  # the warnings below try to pre-empt — or worse. Split: static
  # content/paths (safe — never carries arbitrary caller input) still goes
  # through an interpolated heredoc; every value that CAN carry arbitrary
  # caller input is instead appended with `printf '%s'`, which treats it
  # as an inert string with no further shell interpretation at all.
  ( umask 077 && cat > "$MULLION_HOME/.env" <<EOF
# Generated by deploy/install.sh --role agent. See docs/multi-host.md for
# the self-registration vs. manual-token setup this needs, and
# .env.example in the source repo for every tunable.
SESSIONS_DIR=$MULLION_HOME/data/sessions
MULLION_HOME=$MULLION_HOME
MULLION_ROLE=agent
PLAYWRIGHT_BROWSERS_PATH=$MULLION_HOME/browsers
BROWSER_DATA_DIR=$MULLION_HOME/data/browsers

# Comma-separated dirs on THIS host to scan for project discovery —
# required for this agent to be useful at all.
EOF
    printf 'PROJECTS_ROOTS=%s\n' "${MULLION_AGENT_PROJECTS_ROOTS:-}" >>"$MULLION_HOME/.env"
    # The address and port the agent listens on, when the caller picked them
    # (the Windows bootstrap's -BindHost/-Port). Left out otherwise, so the
    # server's own defaults (127.0.0.1:3000) apply; the primary can only
    # reach an agent that listens on a non-loopback address.
    if [ -n "${MULLION_AGENT_HOST:-}" ]; then
      printf '\n# Listen address, so the primary can reach this agent.\nHOST=%s\n' "$MULLION_AGENT_HOST" >>"$MULLION_HOME/.env"
    fi
    if [ -n "${MULLION_AGENT_PORT:-}" ]; then
      printf 'PORT=%s\n' "$MULLION_AGENT_PORT" >>"$MULLION_HOME/.env"
    fi
    cat >>"$MULLION_HOME/.env" <<'EOF'

# --- Credential: a one-time pairing code (from Settings -> Hosts -> Add host
# or an automation token) redeemed during install into
# $SESSIONS_DIR/agent-identity.json; only MULLION_PRIMARY_URL is set here.
# src/app.ts refuses to boot an agent without one. See docs/multi-host.md. ---
EOF
    printf 'MULLION_PRIMARY_URL=%s\n' "${MULLION_AGENT_PRIMARY_URL:-}" >>"$MULLION_HOME/.env"
    # Issue #2572: an agent that dials the primary needs no advertised address
    # (nor an inbound port), so none is generated. Only a caller-supplied value
    # is written; otherwise the key stays out, with a pointer for the inbound case.
    if [ -n "${MULLION_AGENT_ADVERTISE_URL:-}" ]; then
      printf 'MULLION_AGENT_ADVERTISE_URL=%s\n' "$MULLION_AGENT_ADVERTISE_URL" >>"$MULLION_HOME/.env"
    else
      printf '# MULLION_AGENT_ADVERTISE_URL=   # only for a primary that must dial this agent (docs/multi-host.md)\n' >>"$MULLION_HOME/.env"
    fi
    printf 'MULLION_AGENT_NAME=%s\n' "${MULLION_AGENT_NAME:-}" >>"$MULLION_HOME/.env"
    # A private Git Bash (the Windows bootstrap's download) is not on any
    # PATH, so sessions are told where it is. src/services/session-shell.ts
    # reads this first — it is also Claude Code's own setting for the same.
    if [ "$PLATFORM_KIND" = "windows" ] && [ -n "${MULLION_INSTALL_GIT_BASH:-}" ]; then
      printf '\n# Set by the Windows bootstrap: the Git Bash sessions run in.\n' >>"$MULLION_HOME/.env"
      printf 'CLAUDE_CODE_GIT_BASH_PATH=%s\n' "$(native_path "$MULLION_INSTALL_GIT_BASH")" >>"$MULLION_HOME/.env"
    fi
  )
  if [ -z "${MULLION_AGENT_PROJECTS_ROOTS:-}" ]; then
    # Hermes review, PR #529: nothing in src/app.ts's fail-closed check
    # covers this — an agent with an empty PROJECTS_ROOTS boots fine and
    # just has zero discoverable projects, which is a silent "deployed but
    # useless" outcome for a fleet role, not a boot failure to catch it.
    echo "WARNING: PROJECTS_ROOTS is empty in the generated .env — this agent will boot but have no discoverable projects. Set MULLION_AGENT_PROJECTS_ROOTS before running this script, or edit \$MULLION_HOME/.env by hand." >&2
  fi
  # Hermes review, PR #529 (fourth round): must mirror src/app.ts's ACTUAL
  # condition (MULLION_PRIMARY_URL AND a stored agent-identity.json), not just
  # "a URL is set". Issue #3618 removed the static-token path, so the paired
  # identity is the only one. is_blank (hoisted above the role branches, issue
  # #1458) mirrors src/app.ts's `.trim() === ""` check.
  HAS_PAIRING_IDENTITY=false
  if ! is_blank "${MULLION_AGENT_PRIMARY_URL:-}" &&
    identity_file_is_usable "$(pair_identity_file "$PAIR_SESSIONS_DIR")"; then
    HAS_PAIRING_IDENTITY=true
  fi
  if [ "$HAS_PAIRING_IDENTITY" = false ]; then
    # Fail-closed only at process-boot time (src/app.ts's own check), which
    # under `Restart=on-failure` means `enable --now` below starts a unit that
    # immediately crash-loops until the host is paired. Warned here so that
    # journald spam isn't the first sign something's missing.
    echo "WARNING: this agent has no machine identity — MULLION_PRIMARY_URL with a paired agent-identity.json is not set up. It will fail to boot at all (src/app.ts's fail-closed check) and crash-loop under systemd until it is paired. Set MULLION_AGENT_PRIMARY_URL and pass a pairing code (MULLION_AGENT_PAIRING_CODE_STDIN=1) when running this script." >&2
  fi
  # Hermes review, PR #529: this file can hold secrets, written with whatever
  # the default umask happens to be otherwise. Same restriction as the primary's .env above.
  chmod 600 "$MULLION_HOME/.env"
fi

# --- the other role's install root --------------------------------------------
#
# The installer tears down the OTHER role's job when it would collide with
# this one — but only when the two roles share THIS install root (the same
# .env, the same PORT). Two roles in two different install roots have two
# .env files, two SESSIONS_DIRs and two ports, and can coexist on one host;
# tearing the other one down then destroys a working, unrelated deployment
# (issue #1800, found by the macOS launchd validation in issue #1794).
#
# So the other role's job definition is read to find the install root it
# belongs to, and the teardown happens only when that root is THIS root (or
# when it cannot be determined at all — the safe direction, which is the
# behaviour before this change).
#
# plist_string PLIST KEYPATH [SEDKEY] — the value of a key in a plist.
# KEYPATH is plutil's dotted key path ("EnvironmentVariables.MULLION_HOME");
# SEDKEY is the plain key the sed fallback looks for (it does not care about
# nesting, so the plain key is right there). macOS ships plutil, which reads
# the plist's STRUCTURE rather than its line layout (a legal one-line plist
# defeats a line-oriented sed); the sed fallback keeps this working where
# plutil is absent — the Linux CI suite drives the launchd branch through a
# shimmed `uname`, and has no plutil.
# Empty when the file is missing or the key is absent.
plist_string() {
  local plist="$1" keypath="$2" sedkey="${3:-$2}" value=""
  [ -f "$plist" ] || return 0
  if command -v plutil >/dev/null 2>&1; then
    value="$(plutil -extract "$keypath" raw -o - "$plist" 2>/dev/null || true)"
    printf '%s\n' "$value"
    return 0
  fi
  # `|| true`: the installer runs under `set -e -o pipefail`, so a failing
  # pipeline inside a command substitution would abort the whole install.
  sed -n "/<key>$sedkey<\/key>/{n;s/.*<string>\(.*\)<\/string>.*/\1/p;}" "$plist" 2>/dev/null | head -1 || true
}

# launchd_job_home PLIST — the install root a launchd agent job's definition
# belongs to: the MULLION_HOME the installer wrote into it (it lives in the
# job's EnvironmentVariables), with the WorkingDirectory (<root>/current) as
# the fallback for a hand-written definition. Empty when the file is missing
# or carries neither.
launchd_job_home() {
  local plist="$1" value=""
  [ -f "$plist" ] || return 0
  value="$(plist_string "$plist" "EnvironmentVariables.MULLION_HOME" "MULLION_HOME" || true)"
  if [ -z "$value" ]; then
    value="$(plist_string "$plist" WorkingDirectory || true)"
    value="${value%/}"
    value="${value%/current}"
  fi
  printf '%s\n' "$value"
}

# systemd_unit_home UNIT — the same for a systemd user unit: its
# EnvironmentFile=<root>/.env, with WorkingDirectory=<root>/current as the
# fallback. Empty when the file is missing, carries neither, or names a
# systemd specifier (%h, %t, …) that cannot be resolved statically — an
# unknown root, which the caller fails safe on.
systemd_unit_home() {
  local unit="$1" env_file working_dir value="" fallback="" env_files
  [ -f "$unit" ] || return 0
  # `|| true` on every pipeline: see plist_string's own comment — under
  # `set -e -o pipefail` a failing pipeline inside a command substitution
  # would abort the whole install.
  env_files="$(sed -n 's/^EnvironmentFile=//p' "$unit" 2>/dev/null || true)"
  while IFS= read -r env_file; do
    [ -n "$env_file" ] || continue
    # A specifier cannot be resolved without systemd's own expansion — this
    # line's root is unknown. Keep looking: another line may name the root.
    case "$env_file" in
      *%*) continue ;;
    esac
    # systemd's leading "-" means "ignore this file if it is missing".
    env_file="${env_file#-}"
    # The installer's own template writes <root>/.env, and that is the line
    # that names the install root. A unit that ALSO carries a shared
    # defaults file (EnvironmentFile=-/etc/default/mullion) must not resolve
    # to THAT — so the /.env line wins, whatever order the lines are in.
    case "$env_file" in
      */.env)
        value="$(dirname "$env_file" || true)"
        break
        ;;
    esac
    # A resolvable line that is not the installer's .env: remember it, but
    # prefer the /.env line if one shows up.
    [ -n "$fallback" ] || fallback="$(dirname "$env_file" || true)"
  done <<EOF
$env_files
EOF
  if [ -z "$value" ]; then
    value="$fallback"
  fi
  if [ -n "$value" ]; then
    printf '%s\n' "$value"
    return 0
  fi
  working_dir="$(sed -n 's/^WorkingDirectory=//p' "$unit" 2>/dev/null | head -1 || true)"
  [ -n "$working_dir" ] || return 0
  case "$working_dir" in
    *%*) return 0 ;;
  esac
  working_dir="${working_dir%/}"
  # <root>/current -> <root>
  printf '%s\n' "${working_dir%/current}"
}

# same_install_root THIS_ROOT OTHER_ROOT — true when the two roots are the
# same directory, however it is spelled (a symlinked path and its real path
# are the same root, and two different spellings must not read as "different
# roots" and skip the teardown).
same_install_root() {
  local this_root="$1" other_root="$2" a b
  [ -n "$other_root" ] || return 1
  [ "$this_root" = "$other_root" ] && return 0
  a="$(cd "$this_root" 2>/dev/null && pwd -P)" || a="$this_root"
  b="$(cd "$other_root" 2>/dev/null && pwd -P)" || b="$other_root"
  [ "$a" = "$b" ]
}

# install_root_port ROOT — the port that install root binds: the PORT its
# .env sets, or the schema's own default (3000, src/plugins/env.ts) when it
# sets none — which is the case for BOTH roles, as the installer writes it.
# The .env is read exactly the way the installer reads MULLION_ROLE out of
# it (the LAST assignment wins, and the value is unquoted and trimmed), so
# the two never disagree about what a .env says.
install_root_port() {
  local root="$1" port=""
  if [ -f "$root/.env" ]; then
    port="$(grep -E '^PORT=' "$root/.env" 2>/dev/null | tail -1 | cut -d= -f2- || true)"
    port="${port%$'\r'}"
    while [[ "$port" == [[:space:]]* ]]; do port="${port#[[:space:]]}"; done
    while [[ "$port" == *[[:space:]] ]]; do port="${port%[[:space:]]}"; done
    # At most one matching quote character from each end — the same trim the
    # installer does for MULLION_ROLE (L206): a value written as
    # PORT="4001" must read as 4001, not as 4001".
    case "$port" in
      \"*) port="${port#\"}" ;;
      \'*) port="${port#\'}" ;;
    esac
    case "$port" in
      *\") port="${port%\"}" ;;
      *\') port="${port%\'}" ;;
    esac
  fi
  printf '%s\n' "${port:-3000}"
}

# warn_if_port_collision OTHER_LABEL OTHER_ROOT — two roots on one host that
# bind the same port cannot both run: the second one exits on EADDRINUSE
# and crash-loops. Neither generated .env sets PORT, so this is the COMMON
# case for two roots on one host — leaving the other job alone is right,
# but it is not "the host is fine", and the operator has to hear about it.
warn_if_port_collision() {
  local other_label="$1" other_root="$2" this_port other_port
  this_port="$(install_root_port "$MULLION_HOME")"
  other_port="$(install_root_port "$other_root")"
  if [ "$this_port" = "$other_port" ]; then
    echo "WARNING: $other_label (installed in $other_root) and this install would BOTH bind port $this_port — one of them will crash-loop with EADDRINUSE. Set PORT in one of the two .env files to give them different ports." >&2
  fi
}

# How the operator tails this host's service logs — platform-specific, and
# set before the install branch so it is defined even when the install is
# skipped.
if [ "$PLATFORM_KIND" = "launchd" ]; then
  SERVICE_LOG_HINT="tail -f $MULLION_HOME/logs/com.mullion.$ROLE.log"
elif [ "$PLATFORM_KIND" = "windows" ]; then
  SERVICE_LOG_HINT="tail -f $MULLION_HOME/logs/mullion.log"
else
  if [ "$ROLE" = "primary" ]; then
    SERVICE_LOG_HINT="journalctl --user -u mullion.service -f"
  else
    SERVICE_LOG_HINT="journalctl --user -u mullion-agent.service -f"
  fi
fi

# --- Windows scheduled-task helpers (issue #2160) -----------------------------
#
# `schtasks` takes `/Query`-style switches, which Git Bash would otherwise
# rewrite as a path (`/Query` -> `C:/Program Files/Git/Query`); `//Query`
# is the spelling it leaves alone.

# Runs deploy/windows/register-task.ps1 under Windows PowerShell. PSModulePath
# is dropped: one inherited from PowerShell 7 points Windows PowerShell 5.1
# at modules it cannot load, and the ScheduledTasks module is one of them.
windows_register_task() {
  env -u PSModulePath powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
    -File "$(cygpath -w "$SCRIPT_DIR/windows/register-task.ps1")" "$@"
}

windows_task_registered() {
  schtasks //Query //TN "$1" >/dev/null 2>&1
}

# The install root a registered task belongs to — its WorkingDirectory, which
# register-task.ps1 sets to the root. Empty when it cannot be read.
windows_task_home() {
  local xml dir
  xml="$(schtasks //Query //TN "$1" //XML 2>/dev/null)" || return 0
  dir="$(printf '%s' "$xml" | tr -d '\r' | sed -n 's|.*<WorkingDirectory>\(.*\)</WorkingDirectory>.*|\1|p' | head -1)"
  [ -n "$dir" ] || return 0
  # The XML escapes what a path may contain (`&` in a folder name is `&amp;`);
  # `&amp;` last, so `&amp;lt;` is not unescaped twice.
  dir="$(printf '%s' "$dir" | sed -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&quot;/"/g' -e "s/&apos;/'/g" -e 's/&amp;/\&/g')"
  cygpath -m "$dir"
}

if [ "$SKIP_SERVICE" = true ]; then
  if [ "$PLATFORM_KIND" = "launchd" ]; then
    echo "==> Skipping launchd job installation (--no-systemd / MULLION_SKIP_SYSTEMD)"
  elif [ "$PLATFORM_KIND" = "windows" ]; then
    echo "==> Skipping scheduled task registration (--no-systemd / MULLION_SKIP_SYSTEMD)"
  else
    echo "==> Skipping systemd user unit installation (--no-systemd / MULLION_SKIP_SYSTEMD)"
  fi
elif [ "$PLATFORM_KIND" = "launchd" ]; then
  # macOS: a launchd agent job (issue #1718, roadmap 8.4). The plist is the
  # launchd counterpart of deploy/mullion.service — same WorkingDirectory,
  # same absolute paths, the same "one role per install root" invariant.
  echo "==> Installing the launchd agent job"
  mkdir -p ~/Library/LaunchAgents "$MULLION_HOME/logs"
  if [ "$ROLE" = "primary" ]; then
    LABEL="com.mullion.primary"
    PLIST_TEMPLATE="$SCRIPT_DIR/launchd/com.mullion.primary.plist"
    OTHER_LABEL="com.mullion.agent"
  else
    LABEL="com.mullion.agent"
    PLIST_TEMPLATE="$SCRIPT_DIR/launchd/com.mullion.agent.plist"
    OTHER_LABEL="com.mullion.primary"
  fi
  # The PATH the job runs with. The app spawns `dtach` by bare name (and
  # passes its inherited PATH into every session), but a launchd job's
  # default PATH is only /usr/bin:/bin:/usr/sbin:/sbin — where a Homebrew
  # dtach is not. Resolve dtach's real directory (the prereq check above
  # already proved it exists) and put it, and node's, on the PATH.
  DTACH_BIN="$(command -v dtach)"
  SERVICE_PATH="$(dirname "$DTACH_BIN"):$(dirname "$NODE_PATH"):/usr/bin:/bin:/usr/sbin:/sbin"

  # The node the job runs (issues #3784, #4013): a fixed, prebuilt, ad-hoc
  # signed "Mullion Server.app" whose executable is a small launcher that
  # starts the real node ($NODE_PATH, handed over as MULLION_REAL_NODE), so
  # the macOS privacy permissions (Full Disk Access) list it as "Mullion
  # Server", the grant covers this install's process tree rather than every
  # node script, and it survives `brew upgrade node` and Mullion updates: it
  # is lost only when the launcher itself changes. scripts/macos-app-wrapper.sh
  # installs the shipped bundle byte for byte; it is idempotent, so a
  # re-install keeps an existing grant. Everything else here (SERVICE_PATH
  # above, install.json's `node` and `hostCli`) keeps the real $NODE_PATH, so
  # sessions still find the user's node and npm on PATH. A bundle that cannot
  # be installed or started must never leave the host without a running
  # server: the job then runs $NODE_PATH, as before.
  # MULLION_MACOS_APP_WRAPPER=0 opts out.
  JOB_NODE="$NODE_PATH"
  WRAPPER_PATH="$MULLION_HOME/Mullion Server.app"
  WRAPPER_JSON=""
  WRAPPER_REASON=""
  if [ "${MULLION_MACOS_APP_WRAPPER:-1}" = "0" ]; then
    WRAPPER_STATE="opt-out"
    echo "==> MULLION_MACOS_APP_WRAPPER=0: the job runs $NODE_PATH directly"
  elif WRAPPER_JSON="$("$SCRIPT_DIR/../scripts/macos-app-wrapper.sh" build --json --rewrites-plist --home "$MULLION_HOME" --node "$NODE_PATH")"; then
    WRAPPER_STATE="active"
    JOB_NODE="$WRAPPER_PATH/Contents/MacOS/mullion-server"
    echo "==> The job runs $JOB_NODE"
  else
    WRAPPER_STATE="fallback"
    # An unusable bundle (exit 3) says why in its JSON; any other failure
    # (no codesign, ...) already said so on stderr.
    WRAPPER_REASON="$(MULLION_WRAPPER_OUT="$WRAPPER_JSON" "$NODE_PATH" -e 'try { process.stdout.write(String(JSON.parse(process.env.MULLION_WRAPPER_OUT).reason || "")); } catch {}' 2>/dev/null || true)"
    WRAPPER_JSON=""
    echo "WARNING: could not install or start $WRAPPER_PATH${WRAPPER_REASON:+ ($WRAPPER_REASON)} — the job runs $NODE_PATH instead, and macOS privacy permissions (Full Disk Access) are granted to that node. Re-run this installer to try again." >&2
  fi

  sed \
    -e "s|CHANGEME_LAUNCHER|$MULLION_HOME/current/scripts/run-with-env.sh|" \
    -e "s|CHANGEME_PATH|$SERVICE_PATH|" \
    -e "s|CHANGEME_WORKING_DIRECTORY|$MULLION_HOME/current|" \
    -e "s|CHANGEME_HOME|$MULLION_HOME|" \
    -e "s|CHANGEME_NODE|$JOB_NODE|" \
    -e "s|CHANGEME_REAL_NODE|$NODE_PATH|" \
    -e "s|CHANGEME_LOG_DIR|$MULLION_HOME/logs|" \
    "$PLIST_TEMPLATE" \
    > ~/Library/LaunchAgents/"$LABEL.plist"
  # launchd refuses a group- or world-writable job definition, and 644 is what
  # it expects for a user's own LaunchAgent.
  chmod 644 ~/Library/LaunchAgents/"$LABEL.plist"

  # The OTHER role's job must not stay loaded WHEN IT IS THE SAME INSTALL:
  # both roles would then load the same .env and bind the same PORT — a crash
  # loop, not just a mismatch (the same reasoning as the systemd path's
  # `disable --now` below). Best-effort: the other job may simply never have
  # existed on this host.
  #
  # But two roles in two DIFFERENT install roots can coexist on one host —
  # two .env files, two SESSIONS_DIRs, two ports — and booting the other one
  # out (and deleting its plist!) would destroy a working, unrelated
  # deployment. So the teardown is scoped to THIS install root: the other
  # job's own definition says which root it belongs to, and only a job of
  # THIS root (or one whose root cannot be determined) is torn down
  # (issue #1800).
  OTHER_JOB_HOME="$(launchd_job_home ~/Library/LaunchAgents/"$OTHER_LABEL.plist")"
  if [ -n "$OTHER_JOB_HOME" ] && ! same_install_root "$MULLION_HOME" "$OTHER_JOB_HOME"; then
    echo "==> Leaving $OTHER_LABEL alone: it is installed in $OTHER_JOB_HOME, a different install root from $MULLION_HOME"
    warn_if_port_collision "$OTHER_LABEL" "$OTHER_JOB_HOME"
  else
    if launchctl print "$(launchd_gui_domain)/$OTHER_LABEL" >/dev/null 2>&1; then
      echo "==> Booting out $OTHER_LABEL (this host is now role: $ROLE)"
      launchctl bootout "$(launchd_gui_domain)/$OTHER_LABEL" ||
        echo "WARNING: failed to boot out $OTHER_LABEL — it may still be running and could collide on PORT until stopped by hand (launchctl bootout $(launchd_gui_domain)/$OTHER_LABEL)." >&2
    fi
    rm -f ~/Library/LaunchAgents/"$OTHER_LABEL.plist" ||
      echo "WARNING: failed to remove $HOME/Library/LaunchAgents/$OTHER_LABEL.plist — the $OTHER_LABEL job definition is still on disk and may start again at login; delete it by hand (rm $HOME/Library/LaunchAgents/$OTHER_LABEL.plist)." >&2
  fi

  # `launchctl bootstrap` refuses a label that is ALREADY loaded
  # ("Bootstrap failed: 5: Input/output error"), so a re-run (a repair, a
  # re-install) would abort here — after the plist was already overwritten,
  # leaving the old definition loaded. Boot the label out first: that is
  # what makes this idempotent, the way the systemd branch's
  # `daemon-reload` + `enable --now` is.
  #
  # The bootout alone is not enough, though: `launchctl bootout` returns
  # BEFORE launchd has finished unloading the label, and `bootstrap` refuses
  # a label that is still registered. Without the wait below, a re-install is
  # a coin flip — and the losing side leaves the host with NO job loaded at
  # all, because the abort happens after the plist was overwritten and the
  # running job booted out (issue #1924).
  #
  # How long to wait for the unload, in tenths of a second. The unload was
  # measured at well under a second on real hardware, so this is a wide
  # margin — but a host whose launchd is slower than that would otherwise be
  # stuck, so the number is named here (the ERROR below quotes it) rather
  # than buried in the helper's default.
  LAUNCHD_UNLOAD_WAIT_TENTHS=50
  launchctl bootout "$(launchd_gui_domain)/$LABEL" 2>/dev/null || true
  if ! launchd_wait_label_gone "$(launchd_gui_domain)/$LABEL" "$LAUNCHD_UNLOAD_WAIT_TENTHS"; then
    echo "ERROR: $LABEL is still registered after being booted out — not loading it back." >&2
    echo "       It was given $((LAUNCHD_UNLOAD_WAIT_TENTHS / 10))s to unload. If this host's launchd is slower than that, re-running this installer will try again." >&2
    echo "       Check it by hand: launchctl print $(launchd_gui_domain)/$LABEL" >&2
    exit 1
  fi
  launchctl bootstrap "$(launchd_gui_domain)" ~/Library/LaunchAgents/"$LABEL.plist"
  launchctl enable "$(launchd_gui_domain)/$LABEL"

  echo "==> Done. Status:"
  launchctl print "$(launchd_gui_domain)/$LABEL" || true
elif [ "$PLATFORM_KIND" = "windows" ]; then
  # Windows: a per-user scheduled task that runs at logon (issue #2160, part
  # of #1728) — the counterpart of the systemd --user unit and the launchd
  # agent job. Per user, not a Windows service, because the agent CLIs, their
  # logins and Git Bash are per user (and the named pipes are narrowed to the
  # user Mullion runs as). The task runs scripts/windows-launcher.mjs, which
  # reads the .env and supervises the server — the roles EnvironmentFile= and
  # Restart= play in the systemd unit. Stopping the task ends the launcher and
  # the server; the detached pty-host masters, and so the sessions, survive.
  echo "==> Registering the scheduled task"
  mkdir -p "$MULLION_HOME/logs"
  if [ "$ROLE" = "primary" ]; then
    TASK_NAME="Mullion-primary"
    OTHER_TASK_NAME="Mullion-agent"
  else
    TASK_NAME="Mullion-agent"
    OTHER_TASK_NAME="Mullion-primary"
  fi

  # Same teardown rule as the other platforms: the OTHER role's task is
  # removed when it belongs to THIS install root (or its root cannot be
  # determined), and left alone — with a port-collision warning — when it
  # belongs to a different one (issue #1800).
  if windows_task_registered "$OTHER_TASK_NAME"; then
    OTHER_TASK_HOME="$(windows_task_home "$OTHER_TASK_NAME")"
    if [ -n "$OTHER_TASK_HOME" ] && ! same_install_root "$MULLION_HOME" "$OTHER_TASK_HOME"; then
      echo "==> Leaving $OTHER_TASK_NAME registered: it is installed in $OTHER_TASK_HOME, a different install root from $MULLION_HOME"
      warn_if_port_collision "$OTHER_TASK_NAME" "$OTHER_TASK_HOME"
    else
      echo "==> Removing $OTHER_TASK_NAME (this host is now role: $ROLE)"
      windows_register_task -TaskName "$OTHER_TASK_NAME" -Remove ||
        echo "WARNING: failed to remove $OTHER_TASK_NAME — it may still be running and could collide with $TASK_NAME on PORT until removed by hand (schtasks /Delete /TN $OTHER_TASK_NAME /F)." >&2
    fi
  fi

  # -Start runs it now; re-running this installer re-registers (replacing the
  # definition, which stops the old run first).
  #
  # By here the install itself is done — `current` points at the release and
  # the .env is written — so a refusal (an account policy that forbids tasks,
  # a locked-down machine) is said as such, with how to carry on, instead of
  # leaving only PowerShell's own error behind.
  if ! windows_register_task \
    -TaskName "$TASK_NAME" \
    -NodePath "$(cygpath -w "$NODE_PATH")" \
    -LauncherPath "$(cygpath -w "$MULLION_HOME/current/scripts/windows-launcher.mjs")" \
    -MullionHome "$(cygpath -w "$MULLION_HOME")" \
    -Start; then
    echo "ERROR: could not register the scheduled task $TASK_NAME (see above)." >&2
    echo "       The install itself is complete: $MULLION_HOME/current points at $VERSION and the .env is written." >&2
    echo "       To run the agent without the task, from Git Bash:" >&2
    echo "         \"$NODE_PATH\" \"$MULLION_HOME/current/scripts/windows-launcher.mjs\" \"$MULLION_HOME\"" >&2
    echo "       or fix the cause and re-run this installer." >&2
    exit 1
  fi

  echo "==> Done. Status:"
  schtasks //Query //TN "$TASK_NAME" //FO LIST || true
else
  echo "==> Installing the systemd --user unit"
  mkdir -p ~/.config/systemd/user
  if [ "$ROLE" = "primary" ]; then
    UNIT_NAME="mullion.service"
    UNIT_TEMPLATE="$SCRIPT_DIR/mullion.service"
    OTHER_UNIT_NAME="mullion-agent.service"
  else
    UNIT_NAME="mullion-agent.service"
    UNIT_TEMPLATE="$SCRIPT_DIR/mullion-agent.service"
    OTHER_UNIT_NAME="mullion.service"
  fi
  sed \
    -e "s#^WorkingDirectory=.*#WorkingDirectory=$MULLION_HOME/current#" \
    -e "s#^ExecStart=.*#ExecStart=$NODE_PATH dist/server.js#" \
    -e "s#^EnvironmentFile=.*#EnvironmentFile=$MULLION_HOME/.env#" \
    "$UNIT_TEMPLATE" \
    > ~/.config/systemd/user/"$UNIT_NAME"

  systemctl --user daemon-reload

  # Hermes review, PR #529: enabling THIS role's unit never disabled the
  # OTHER one on its own — a host that switched roles by hand-flipping .env
  # and re-running this script (rather than starting fresh) could end up
  # with both units enabled, both loading the same .env, and both binding
  # the same PORT — a crash loop, not just a mismatch warning. Best-effort:
  # the other unit may simply never have existed on this host, which is not
  # an error. Done BEFORE `enable --now` below (Hermes review, PR #529,
  # second round): stopping the old unit first means the new one starts
  # clean, rather than colliding on PORT and crash-looping (self-healing
  # either way under Restart=on-failure, but a clean transition is better).
  #
  # Two roles in two DIFFERENT install roots can coexist on one host (two
  # .env files, two SESSIONS_DIRs, two ports) — so this teardown is scoped
  # to THIS install root: the other unit's own file says which root it
  # belongs to, and only a unit of THIS root (or one whose root cannot be
  # determined) is disabled (issue #1800).
  OTHER_UNIT_HOME="$(systemd_unit_home ~/.config/systemd/user/"$OTHER_UNIT_NAME")"
  if [ -n "$OTHER_UNIT_HOME" ] && ! same_install_root "$MULLION_HOME" "$OTHER_UNIT_HOME"; then
    echo "==> Leaving $OTHER_UNIT_NAME enabled: it is installed in $OTHER_UNIT_HOME, a different install root from $MULLION_HOME"
    warn_if_port_collision "$OTHER_UNIT_NAME" "$OTHER_UNIT_HOME"
  else
    if systemctl --user --quiet is-enabled "$OTHER_UNIT_NAME" 2>/dev/null ||
      systemctl --user --quiet is-active "$OTHER_UNIT_NAME" 2>/dev/null; then
      # Hermes review, PR #529 (fourth round): is-enabled alone misses a unit
      # started manually without ever being enabled (e.g. `systemctl --user
      # start mullion-agent.service` while testing) — it would still be
      # running and still PORT-collide, just outside what is-enabled reports.
      echo "==> Disabling $OTHER_UNIT_NAME (this host is now role: $ROLE)"
      # Hermes review, PR #529 (third round): `|| true` alone would silently
      # swallow a genuine failure here (the new unit would then start and
      # PORT-collide with the still-running old one) — surface it instead of
      # just continuing quietly. Still non-fatal: self-healing under
      # Restart=on-failure either way, and this is best-effort by design (see
      # above).
      systemctl --user disable --now "$OTHER_UNIT_NAME" ||
        echo "WARNING: failed to disable $OTHER_UNIT_NAME — it may still be running and could collide with $UNIT_NAME on PORT until stopped by hand (systemctl --user disable --now $OTHER_UNIT_NAME)." >&2
    fi
  fi

  UNIT_WAS_ACTIVE=false
  if systemctl --user --quiet is-active "$UNIT_NAME" 2>/dev/null; then UNIT_WAS_ACTIVE=true; fi
  systemctl --user enable --now "$UNIT_NAME"

  # Issue #2703 / #3437 — a unit that was already running keeps the credentials
  # it booted with. When this run rewrote the .env (a deleted .env re-templated
  # with a new token, a filled-in HOST/PORT) or redeemed a pairing code into
  # agent-identity.json, restart it so the change takes effect; an agent that
  # was revoked is terminal in memory until restarted.
  ENV_SUM_AFTER="$(cksum <"$MULLION_HOME/.env" 2>/dev/null || echo none)"
  if [ "$UNIT_WAS_ACTIVE" = true ] && { [ "$ENV_SUM_BEFORE" != "$ENV_SUM_AFTER" ] || [ "$PAIRED_THIS_RUN" = true ]; }; then
    echo "==> Credentials or $MULLION_HOME/.env changed while $UNIT_NAME was running; restarting it"
    systemctl --user restart "$UNIT_NAME"
  fi

  echo "==> Done. Status:"
  systemctl --user --no-pager status "$UNIT_NAME" || true
fi

# install.json: how a program (the desktop tray, a script) finds this install
# without reimplementing the layout — which role, which service, where the .env
# and the log are, and how to run `mullion-host` (issue #2194; Windows-only
# before it). No secrets: the .env itself stays where it is. Written through a
# temp file and a rename, so a reader never sees half of it. `taskName` is the
# Windows-only name the first version of this file used; `service` names the
# same thing on every platform.
case "$PLATFORM_KIND" in
  launchd) INSTALL_SERVICE="com.mullion.$ROLE" ;;
  windows) INSTALL_SERVICE="Mullion-$ROLE" ;;
  *) if [ "$ROLE" = "primary" ]; then INSTALL_SERVICE="mullion.service"; else INSTALL_SERVICE="mullion-agent.service"; fi ;;
esac
MULLION_JSON_HOME="$MULLION_HOME" MULLION_JSON_ROLE="$ROLE" MULLION_JSON_VERSION="$VERSION" \
  MULLION_JSON_SERVICE="$INSTALL_SERVICE" MULLION_JSON_NODE="$(native_path "$NODE_PATH")" \
  MULLION_JSON_WINDOWS="$([ "$PLATFORM_KIND" = "windows" ] && echo 1)" \
  MULLION_JSON_WRAPPER_STATE="${WRAPPER_STATE:-}" MULLION_JSON_WRAPPER_PATH="${WRAPPER_PATH:-}" \
  MULLION_JSON_WRAPPER_BUILD="${WRAPPER_JSON:-}" MULLION_JSON_WRAPPER_REASON="${WRAPPER_REASON:-}" \
  "$NODE_PATH" -e '
    const fs = require("fs");
    const e = process.env;
    const home = e.MULLION_JSON_HOME;
    // The macOS app wrapper (issue #3784), when this run installed a launchd
    // job. nodeSource is the node the launcher starts; it is
    // null when the job runs node directly (opt-out, fallback).
    let wrapper = null;
    if (e.MULLION_JSON_WRAPPER_STATE) {
      let built = {};
      try { built = JSON.parse(e.MULLION_JSON_WRAPPER_BUILD || "{}"); } catch {}
      wrapper = {
        path: e.MULLION_JSON_WRAPPER_PATH,
        state: e.MULLION_JSON_WRAPPER_STATE,
        nodeSource: built.nodeSource ?? null,
        // Why the job runs node directly (fallback), for status --json.
        ...(e.MULLION_JSON_WRAPPER_REASON ? { reason: e.MULLION_JSON_WRAPPER_REASON } : {}),
      };
    } else {
      // A run that left the job alone (--no-systemd) keeps what the last
      // install recorded: the job it describes is still the one installed.
      try {
        const prev = JSON.parse(fs.readFileSync(home + "/install.json", "utf8"));
        if (prev && prev.macosAppWrapper) wrapper = prev.macosAppWrapper;
      } catch {}
    }
    const info = {
      role: e.MULLION_JSON_ROLE,
      version: e.MULLION_JSON_VERSION,
      home,
      envFile: home + "/.env",
      logFile: home + "/logs/mullion.log",
      service: e.MULLION_JSON_SERVICE,
      ...(e.MULLION_JSON_WINDOWS ? { taskName: e.MULLION_JSON_SERVICE } : {}),
      node: e.MULLION_JSON_NODE,
      hostCli: [e.MULLION_JSON_NODE, home + "/current/dist/cli/host.mjs"],
      ...(wrapper ? { macosAppWrapper: wrapper } : {}),
    };
    const file = home + "/install.json";
    fs.writeFileSync(file + ".tmp", JSON.stringify(info, null, 2) + "\n");
    fs.renameSync(file + ".tmp", file);
  '

if [ "$ROLE" = "primary" ]; then
  # Absolute paths, not repo-relative ones: on the clone path the operator
  # stands in the checkout and `deploy/…` resolves, but on the clone-free
  # path (deploy/mullion-install.sh) they ran this from wherever they liked,
  # and the files live under the install root. $MULLION_HOME/current/deploy/…
  # resolves on BOTH paths — the release tarball ships deploy/ (see
  # scripts/assemble-release-tarball.sh), and `current` points at it.
  cat <<EOF

Next steps (see $MULLION_HOME/current/deploy/README.md):
  - Point Traefik at this host ($MULLION_HOME/current/deploy/traefik-dynamic.yml).
  - Wire up your forwardAuth middleware ($MULLION_HOME/current/deploy/authentik-middleware-example.yml).
  - Check GET /health and /api/server-info once Traefik is routing.
EOF
else
  # docs/ is NOT part of the release payload (only deploy/ is), so this one
  # cites the repository rather than a path that only exists in a checkout.
  # $REPO, not a hardcoded name — the installer parameterises the repository
  # precisely so a fork can publish its own releases.
  cat <<EOF

Next steps (see https://github.com/$REPO/blob/main/docs/multi-host.md):
  - If you paired with a one-time code, this agent should already be
    connecting to the primary — check Settings -> Hosts on the primary, or
    watch this service's logs: $SERVICE_LOG_HINT
  - Not paired yet? Re-run this script with MULLION_AGENT_PAIRING_CODE_STDIN=1
    (and MULLION_AGENT_PAIRING_FORCE=1 on an existing install).
  - Check GET /health on this host once it's reachable from the primary.
EOF
fi
if [ "$MULLION_CLI_LINKED" = true ]; then
  cat <<EOF
  - The \`mullion\` CLI is linked at ~/$CLI_BIN_DIR/mullion (docs/cli.md) —
    add ~/$CLI_BIN_DIR to PATH if it isn't already.
EOF
fi
