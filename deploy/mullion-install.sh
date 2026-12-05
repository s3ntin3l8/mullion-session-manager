#!/bin/sh
# Mullion bootstrap — install Mullion from a published release, without a
# git clone.
#
# Usage: sh mullion-install.sh [--role primary|agent] [--no-systemd] [--json]
#          [--pairing-code-stdin] <mullion-home> [owner/repo]
#
# This is NOT a second installer. It resolves the latest published release,
# downloads it, verifies its checksum, and then hands the whole thing to the
# very same deploy/install.sh that ships INSIDE that release. There is one
# installer, versioned with the code it installs; this script only decides
# WHICH release to install and fetches it.
#
# Why it exists: the published release tarball used to carry the runtime
# scripts (scripts/portable.sh, scripts/run-with-env.sh, scripts/self-update.sh)
# but NOT deploy/ — so install.sh and the launchd plist templates existed only
# in a git checkout. A macOS install therefore needed two artifacts, and the
# clone was not versioned with the release it installed. The release tarball
# now carries deploy/ as well, which makes this bootstrap sufficient on its
# own.
#
# Requirements: bash (the installer is a bash script), curl, tar, and either
# sha256sum or shasum. node is NOT required here — deploy/install.sh checks
# for it itself.
#
# Run it with `sh`, not `./mullion-install.sh`: a GitHub release asset is a
# plain file and loses its executable bit on download.
#
#   curl -fsSL -o mullion-install.sh \
#     https://github.com/s3ntin3l8/mullion-session-manager/releases/latest/download/mullion-install.sh
#   less mullion-install.sh          # it is a shell script — read it first
#   sh mullion-install.sh --role agent ~/opt/mullion-agent
#
# Note: this URL always serves the newest release's copy of the script, and
# the script always installs the newest release AT THE TIME IT RUNS. A copy
# downloaded today and run next month installs next month's release.
#
# Driven by a program (the desktop tray's "Install Mullion", a provisioning
# script; issue #3854), it has the same contract as the Windows bootstrap
# (deploy/windows/mullion-install.ps1 -Json):
#
#   - with --json, stdout is one JSON object per line and nothing else:
#       {"step":"<name>","status":"start|ok|skip|log|fail","detail":"...", ...}
#     steps, in order: platform, node, fetch, install (the release installer's
#     output, one "log" line per line), done. The last line is either
#     {"step":"done","status":"ok",...install.json fields...} (or, for a
#     release that writes no install.json, {role, version, home} read from the
#     install) or a "fail" line carrying "exitCode"; an unexpected error is a
#     "fail" line with step "unexpected";
#   - exit status under --json: 0 success; 1 unexpected failure; 2 unsupported
#     platform or bad arguments; 3 a download or its checksum failed; 4 the
#     release's installer failed; 6 pairing failed (the code was invalid,
#     expired or rate-limited, or the primary refused it; the reason is the
#     fail line's "detail"). 5 is the Windows bootstrap's refused uninstall.
#     A run interrupted by SIGINT/SIGTERM ends with an "unexpected" fail line
#     and exits 130/143;
#     Without --json the output is the human one and the exit status is the
#     installer's own, as it always was;
#   - the one-time pairing code (agent role) is read from the FIRST LINE of
#     stdin, never from an argument: pass --pairing-code-stdin (or set
#     MULLION_AGENT_PAIRING_CODE_STDIN=1) together with
#     MULLION_AGENT_PRIMARY_URL; MULLION_AGENT_PAIRING_FORCE=1 re-pairs a host
#     that is already paired. stdin is handed to the release's installer as it
#     is, and the code never appears in the output.
set -eu

DEFAULT_REPO="s3ntin3l8/mullion-session-manager"

usage() {
  cat <<'EOF'
usage: mullion-install.sh [--role primary|agent] [--no-systemd] [--json]
                          [--pairing-code-stdin] <mullion-home> [owner/repo]

Downloads the latest published Mullion release, verifies its checksum, and
runs the release's own deploy/install.sh with the arguments given here.

  --role primary|agent  which role to install (default: primary)
  --no-systemd          skip the service/job registration entirely
  --json                machine-readable output: one JSON object per line
                         ({"step","status","detail"}), and a fixed exit status
                         (0 ok, 1 unexpected, 2 bad arguments or platform,
                         3 download/checksum failed, 4 installer failed,
                         6 pairing failed)
  --pairing-code-stdin  agent role: read the one-time pairing code from the
                         first line of stdin (same as
                         MULLION_AGENT_PAIRING_CODE_STDIN=1); needs
                         MULLION_AGENT_PRIMARY_URL
  <mullion-home>        the install root — the parent of releases/, current,
                         data/, logs/ and .env (e.g. ~/opt/mullion)
  owner/repo            install from a fork's releases instead (optional)

The install root, the role and everything else are handled by
deploy/install.sh — this script only fetches the release.
EOF
}

if [ $# -eq 0 ]; then
  usage
  exit 1
fi

# --- read the arguments ------------------------------------------------------
#
# The arguments are forwarded to deploy/install.sh VERBATIM — this loop only
# reads them, to find the install root (for display), the role and the
# optional owner/repo override (which decides WHICH repository's release is
# fetched). The flag shapes below mirror deploy/install.sh's own parser; an
# argument this loop does not recognize is still forwarded, and install.sh
# remains the authority on whether it is valid.
#
# The exceptions are this script's own flags, --json and --pairing-code-stdin:
# install.sh would reject them as unknown, so they are taken out. The loop
# rotates the arguments (shift one off the front, append it back unless it is
# one of ours), which is how a POSIX sh, with no arrays, rebuilds "$@".
INSTALL_ROOT=""
REPO_OVERRIDE=""
ROLE="primary"
JSON=0
PAIRING_STDIN=0
expect_value=0
argc=$#
while [ "$argc" -gt 0 ]; do
  arg="$1"
  shift
  argc=$((argc - 1))
  if [ "$expect_value" = "1" ]; then
    expect_value=0
    ROLE="$arg"
    set -- "$@" "$arg"
    continue
  fi
  case "$arg" in
    --json)
      JSON=1
      continue
      ;;
    --pairing-code-stdin)
      PAIRING_STDIN=1
      continue
      ;;
    -h | --help)
      # Under --json (wherever it appears) stdout is events only, so the
      # usage text goes to stderr there.
      # $JSON covers a --json already seen (and stripped from "$@"), the
      # case a --json still ahead of this one.
      if [ "$JSON" = "1" ] || case " $* " in *" --json "*) true ;; *) false ;; esac; then
        usage >&2
      else
        usage
      fi
      exit 0
      ;;
    --role)
      expect_value=1
      ;;
    --role=*)
      ROLE="${arg#--role=}"
      ;;
    --no-systemd | --*)
      : # a flag with no separate value — nothing positional to collect
      ;;
    *)
      if [ -z "$INSTALL_ROOT" ]; then
        INSTALL_ROOT="$arg"
      elif [ -z "$REPO_OVERRIDE" ]; then
        REPO_OVERRIDE="$arg"
      fi
      ;;
  esac
  set -- "$@" "$arg"
done

REPO="${REPO_OVERRIDE:-$DEFAULT_REPO}"

# --- output --------------------------------------------------------------------
#
# Under --json every line on stdout is one event; anything else this script or
# a tool it runs would print goes into an event's "detail" or nowhere.
# FINISHED records that the last line (done, or a fail with exitCode) is out,
# so the EXIT trap knows whether it still owes one.
FINISHED=0
TAB="$(printf '\t')"

# A JSON string body: control bytes (a CR, an ANSI colour escape's ESC) are
# dropped, a newline becomes a space, and backslash, quote and tab are escaped.
json_escape() {
  printf '%s' "$1" | tr -d '\000-\010\013-\037\177' | tr '\n' ' ' |
    sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e "s/$TAB/\\\\t/g"
}

# emit STEP STATUS [DETAIL] [EXTRA] — EXTRA is raw JSON members (,"k":v).
emit() {
  printf '{"step":"%s","status":"%s","detail":"%s"%s}\n' "$1" "$2" "$(json_escape "${3:-}")" "${4:-}"
}

# die JSON_CODE STEP HUMAN_CODE LINE [LINE2] — one failure, in either mode.
# Without --json it prints the line(s) as it always did and exits HUMAN_CODE;
# with --json it is the run's last line, a fail with the exit-code table's code.
die() {
  if [ "$JSON" = "1" ]; then
    emit "$2" fail "$4${5:+ $5}" ",\"exitCode\":$1"
    FINISHED=1
    exit "$1"
  fi
  echo "mullion-install: $4" >&2
  if [ -n "${5:-}" ]; then echo "mullion-install: $5" >&2; fi
  exit "$3"
}

# The human output, which --json replaces with events.
say() {
  if [ "$JSON" != "1" ]; then echo "$@"; fi
}

TMP_DIR=""
# shellcheck disable=SC2317,SC2329  # invoked indirectly, by the traps below
cleanup() {
  status=$?
  if [ -n "$TMP_DIR" ]; then rm -rf "$TMP_DIR"; fi
  if [ "$JSON" = "1" ] && [ "$FINISHED" = "0" ] && [ "$status" -ne 0 ]; then
    # Something failed that no die() call covered: the run still ends with a
    # fail line, as the contract promises. A signal keeps its own status.
    case "$status" in
      130 | 143)
        emit unexpected fail "interrupted (exit status $status)" ",\"exitCode\":$status"
        ;;
      *)
        emit unexpected fail "a step failed unexpectedly (exit status $status)" ',"exitCode":1'
        exit 1
        ;;
    esac
  fi
}
# The EXIT trap alone would run the cleanup on a signal but then let the
# script CONTINUE, with $TMP_DIR already deleted, and only die at the next
# command under `set -e`. Exiting explicitly says what is meant: interrupt
# the run, clean up, stop.
#
# The two signals get their own statuses — 128+2 for SIGINT (130) and 128+15
# for SIGTERM (143) — so a wrapper driving this script can tell a Ctrl-C from
# a kill. A single 130 for both would hide that.
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# --- platform ------------------------------------------------------------------

if [ "$JSON" = "1" ]; then emit platform start "checking this machine"; fi

# No install root means there is nothing to install into. Diagnose it HERE,
# before the network calls: install.sh would eventually reject it too, but
# only after this script had resolved a release and pulled ~9 MB.
if [ -z "$INSTALL_ROOT" ]; then
  if [ "$JSON" != "1" ]; then
    echo "mullion-install: no install root given (the <mullion-home> argument)." >&2
    usage
    exit 1
  fi
  die 2 platform 1 "no install root given (the <mullion-home> argument)."
fi

if [ "$PAIRING_STDIN" = "1" ]; then
  # install.sh reads stdin for an agent only, so the flag on a primary would
  # leave the piped code unread — say so instead of ignoring it.
  if [ "$ROLE" != "agent" ]; then
    die 2 platform 1 "--pairing-code-stdin is for --role agent (got: '$ROLE')."
  fi
  MULLION_AGENT_PAIRING_CODE_STDIN=1
  export MULLION_AGENT_PAIRING_CODE_STDIN
fi

# --- prerequisites -----------------------------------------------------------

for bin in bash curl tar; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    die 2 platform 1 "'$bin' is required but was not found on PATH."
  fi
done

if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
  die 2 platform 1 "neither sha256sum nor shasum found — cannot verify the download."
fi

if [ "$JSON" = "1" ]; then
  emit platform ok "$(uname -s 2>/dev/null || echo unknown) $(uname -m 2>/dev/null || echo unknown), install root $INSTALL_ROOT"

  # The release's installer needs Node, and a program driving this would
  # rather hear it before ~9 MB are fetched. (Without --json install.sh says
  # it itself, as it always has.)
  emit node start "looking for Node"
  NODE_BIN="$(command -v node 2>/dev/null || true)"
  if [ -z "$NODE_BIN" ]; then
    die 2 node 1 "node is required (Node 26 or newer) but was not found on PATH."
  fi
  emit node skip "using $NODE_BIN ($("$NODE_BIN" --version 2>/dev/null || echo 'version unknown'))"
fi

# --- resolve the latest release ----------------------------------------------
#
# GitHub redirects /releases/latest to /releases/tag/<tag>; following it with
# a HEAD request gives the tag without an API token, a jq dependency, or a
# JSON parser.
#
# MULLION_INSTALL_TAG pins a release instead (the Windows bootstrap's -Version,
# deploy/windows/mullion-install.ps1); MULLION_INSTALL_BASE_URL replaces the
# download location (a release-shaped directory: <tarball> and <tarball>.sha256
# — curl accepts a file:// URL, which is how the bootstrap's tests and a
# pre-publication run install from a locally assembled release).
if [ "$JSON" = "1" ]; then emit fetch start "resolving the release of $REPO"; fi
if [ -n "${MULLION_INSTALL_TAG:-}" ]; then
  TAG="$MULLION_INSTALL_TAG"
  TAG_URL="$TAG"
else
  TAG_URL="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest" 2>/dev/null || true)"
  TAG="${TAG_URL##*/tag/}"
fi
if { [ -z "$TAG" ] || [ "$TAG" = "$TAG_URL" ]; } && [ -z "${MULLION_INSTALL_TAG:-}" ]; then
  die 3 fetch 1 "could not resolve the latest release of $REPO (got: '${TAG_URL:-no response}')." \
    "check that the repository exists and has a published release."
fi
VERSION="${TAG#v}"

say "==> Mullion bootstrap"
say "    repository:      $REPO"
say "    latest release:  $TAG"
say "    install root:    ${INSTALL_ROOT:-<not given>}"

# --- download + verify --------------------------------------------------------

TMP_DIR="$(mktemp -d)"

TARBALL_NAME="mullion-$VERSION.tgz"
BASE_URL="${MULLION_INSTALL_BASE_URL:-https://github.com/$REPO/releases/download/$TAG}"

# fetch_asset URL DEST — a failed download is curl's own error and exit status
# without --json (as it always was), a fail line with exit code 3 with it.
fetch_asset() {
  if [ "$JSON" = "1" ]; then
    if ! curl -fsSL -o "$2" "$1" 2>"$TMP_DIR/curl.err"; then
      die 3 fetch 1 "could not download $1: $(cat "$TMP_DIR/curl.err" 2>/dev/null)"
    fi
  else
    curl -fsSL -o "$2" "$1"
  fi
}

say "==> Downloading $TARBALL_NAME"
if [ "$JSON" = "1" ]; then emit fetch log "downloading $BASE_URL/$TARBALL_NAME"; fi
fetch_asset "$BASE_URL/$TARBALL_NAME" "$TMP_DIR/$TARBALL_NAME"
fetch_asset "$BASE_URL/$TARBALL_NAME.sha256" "$TMP_DIR/$TARBALL_NAME.sha256"

# The checksum detects a corrupted or mismatched download — a truncated
# transfer, a CDN serving the wrong asset, a tarball swapped between the
# checksum and the download. It does NOT protect against a tampered RELEASE:
# the .sha256 comes from the same release, over the same TLS connection, as
# the tarball, so anyone who can change one can change the other. It is a
# transport-integrity check, and this fails CLOSED on it: a mismatch aborts
# the install, nothing is extracted, and nothing is installed.
say "==> Verifying the checksum"
if command -v sha256sum >/dev/null 2>&1; then
  SHA_CMD="sha256sum -c"
else
  # macOS ships shasum rather than sha256sum; same output format, same
  # failure semantics.
  SHA_CMD="shasum -a 256 -c"
fi
# Its "<file>: OK" line is human output: under --json it is dropped.
if [ "$JSON" = "1" ]; then
  # shellcheck disable=SC2086  # SHA_CMD is the command and its flags
  (cd "$TMP_DIR" && $SHA_CMD "$TARBALL_NAME.sha256") >/dev/null 2>&1 || CHECK_FAILED=1
else
  # shellcheck disable=SC2086
  (cd "$TMP_DIR" && $SHA_CMD "$TARBALL_NAME.sha256") || CHECK_FAILED=1
fi
if [ "${CHECK_FAILED:-0}" = "1" ]; then
  die 3 fetch 1 "checksum verification FAILED for $TARBALL_NAME — refusing to install."
fi

# --- extract + hand over to the release's own installer ------------------------

mkdir -p "$TMP_DIR/payload"
if ! tar -xzf "$TMP_DIR/$TARBALL_NAME" -C "$TMP_DIR/payload"; then
  die 3 fetch 1 "could not extract $TARBALL_NAME."
fi

INSTALLER="$TMP_DIR/payload/deploy/install.sh"
if [ ! -f "$INSTALLER" ]; then
  die 3 fetch 1 "the downloaded release does not contain deploy/install.sh." \
    "this release cannot be installed from the published artifact."
fi
if [ "$JSON" = "1" ]; then emit fetch ok "$TAG ($TARBALL_NAME, checksum verified)"; fi

if [ "$JSON" != "1" ]; then
  echo "==> Running the release's installer"
  set +e
  bash "$INSTALLER" "$@"
  STATUS=$?
  set -e

  if [ "$STATUS" -eq 0 ]; then
    echo "==> Mullion $VERSION installed."
  else
    echo "==> The installer exited with status $STATUS — see its output above." >&2
  fi
  exit "$STATUS"
fi

# --- --json: the installer's output as events ------------------------------------
#
# The installer stays the FIRST command of the pipeline, so it keeps this
# script's stdin (where a pairing code arrives). Its status is written to a
# file because a POSIX sh has neither PIPESTATUS nor pipefail. Its stderr is
# folded into the one ordered stream.
#
# A pairing failure is install.sh's "error: pairing failed: <reason>" line
# followed by a non-zero exit (issue #3854; install.sh exits 6 there). The line
# is what is keyed on — a bare status 6 could be a leaked curl status — and an
# older release without it degrades to exit code 4.
emit install start "running the release's installer"
STATUS_FILE="$TMP_DIR/install.status"
PAIRING_FILE="$TMP_DIR/pairing-failed"
{
  st=0
  bash "$INSTALLER" "$@" 2>&1 || st=$?
  echo "$st" >"$STATUS_FILE"
} | while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    "error: pairing failed: "*) printf '%s\n' "${line#error: pairing failed: }" >"$PAIRING_FILE" ;;
  esac
  emit install log "$line"
done
STATUS="$(cat "$STATUS_FILE" 2>/dev/null || echo 1)"

if [ "$STATUS" != "0" ]; then
  if [ -f "$PAIRING_FILE" ]; then
    die 6 install 6 "$(cat "$PAIRING_FILE")"
  fi
  die 4 install 4 "the release installer exited with status $STATUS"
fi
emit install ok "the release installer finished"

# --- done --------------------------------------------------------------------------
#
# install.json is how a program finds an install without reimplementing its
# layout; this line carries its fields. A release that writes none (before
# the mullion-host CLI, macOS and Linux) gets {role, version, home} read from
# the install itself: the role from its .env, the version from the release
# `current` points at, the home resolved to an absolute path. Node is known to
# be there (the node step checked, and the installer used it).
# `pwd -W` first: under Git Bash a plain `pwd` is an MSYS path (/c/Users/...)
# that a Windows Node reads as a path on the current drive; elsewhere -W is
# not an option and the physical path is used.
HOME_ABS="$(cd "$INSTALL_ROOT" 2>/dev/null && { pwd -W 2>/dev/null || pwd -P; } || printf '%s' "$INSTALL_ROOT")"
if node -e '
  const fs = require("fs");
  const path = require("path");
  const [home, role, version] = process.argv.slice(1);
  let info = null;
  try {
    info = JSON.parse(fs.readFileSync(path.join(home, "install.json"), "utf8"));
  } catch {}
  if (!info || typeof info !== "object" || Array.isArray(info)) {
    let envRole = "";
    try {
      const m = /^MULLION_ROLE=["\x27]?([^"\x27\r\n]*)/m.exec(fs.readFileSync(path.join(home, ".env"), "utf8"));
      if (m) envRole = m[1].trim();
    } catch {}
    let current = "";
    try {
      current = path.basename(fs.realpathSync(path.join(home, "current")));
    } catch {}
    info = { role: envRole || role, version: current || version, home };
  }
  const fixed = { step: "done", status: "ok", detail: "Mullion " + (info.version || version) + " is installed in " + home };
  process.stdout.write(JSON.stringify(Object.assign({}, fixed, info, fixed)) + "\n");
' "$HOME_ABS" "$ROLE" "$VERSION"; then
  FINISHED=1
else
  emit "done" ok "Mullion $VERSION is installed in $HOME_ABS" ",\"role\":\"$(json_escape "$ROLE")\",\"version\":\"$(json_escape "$VERSION")\",\"home\":\"$(json_escape "$HOME_ABS")\""
  FINISHED=1
fi
exit 0
