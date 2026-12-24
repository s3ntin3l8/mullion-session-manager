#!/usr/bin/env bash
# The "Mullion Server.app" launcher on macOS (issues #3784, #4013).
#
# macOS privacy permissions (TCC: Full Disk Access and the rest) are granted
# per RESPONSIBLE PROCESS, and for a launchd job that is the job's executable.
# Everything the server spawns (dtach, shells, agent CLIs) inherits it. Run
# from Homebrew's `node`, that executable is listed as "node" in System
# Settings, a grant covers every node script on the machine, and `brew upgrade`
# silently drops it (an ad-hoc signed binary's grant is tied to its code hash,
# its cdhash).
#
# So the launchd job runs a FIXED, PREBUILT app bundle whose executable is a
# tiny compiled launcher (deploy/macos/launcher.c). The launcher never changes;
# it starts the real node as a child (posix_spawn, signals forwarded, exit
# status passed on) and macOS attributes the child's accesses to the bundle:
#
#   $MULLION_HOME/Mullion Server.app/     a byte-for-byte copy of
#                                         <release>/deploy/macos/Mullion Server.app/
#     Contents/MacOS/mullion-server       the launcher (universal arm64 + x86_64)
#     Contents/Info.plist                 static: com.mullion.server
#     Contents/Resources/mullion-server.icns
#
# The launcher finds node as $MULLION_REAL_NODE (the LaunchAgent sets it to the
# installer's node), then /opt/homebrew/bin/node, then /usr/local/bin/node,
# without resolving symlinks: a Homebrew upgrade is picked up on the next
# start, with nothing to rebuild and no grant to lose. The grant is lost only
# when the launcher itself changes (deploy/macos/launcher.cdhash differs), which
# only scripts/macos-build-launcher.sh can do. THE BUNDLE'S BYTES MUST NEVER
# CHANGE ON A USER'S MACHINE: one run of a changed build is remembered as a
# denial, and putting the original back does not undo it. So this script only
# ever COPIES the shipped bundle; it never signs or writes into one, and
# anything the signature seals is made once, at build time, and committed.
#
# It lives outside releases/ and current/, so a self-update (which repoints
# `current`) leaves it, and its grant, alone. Whatever is granted to it still
# reaches every session Mullion spawns: that is TCC's responsible-process
# model, not something this wrapper can narrow.
#
# Usage:
#   macos-app-wrapper.sh build [--json] [--home DIR] [--node PATH] [--plist FILE]
#                        [--rewrites-plist]
#   macos-app-wrapper.sh migrate [--json] [--home DIR] [--plist FILE]
#   macos-app-wrapper.sh check [--json] [--home DIR] [--node PATH] [--plist FILE]
#
#   build  Installs the shipped bundle. When $MULLION_HOME/Mullion Server.app
#          exists, has the cdhash in deploy/macos/launcher.cdhash and passes
#          `codesign --verify --deep --strict`, it is left untouched (no copy,
#          no re-sign), so the grant survives a reinstall, a node or Homebrew
#          upgrade and a Mullion update. Any other bundle (none yet, a
#          different launcher, an old-layout one with Contents/MacOS/mullion-node,
#          or one that fails the verify) is replaced: a copy (ditto) is staged
#          beside it, verified, checked against the cdhash and smoke-tested
#          (`MULLION_REAL_NODE=<node> <bundle>/Contents/MacOS/mullion-server
#          --version` must print node's version), and only then moved into
#          place; a replaced bundle needs its privacy permissions granted
#          again. A bundle is only ever put in place if it STARTS: a failure
#          exits 3, prints the reason on stderr and reports state "fallback":
#          the caller keeps running node directly and must not point launchd at
#          the bundle. Any other failure (no codesign, no shipped bundle) exits
#          1 and leaves any existing bundle as it was.
#          --json prints {"path","state","rebuilt","nodeSource"}; on exit 3
#          {"path","state":"fallback","reason","rebuilt":false,"nodeSource"}.
#          "rebuilt" means a bundle was put in place by this run.
#          An old-layout bundle that the job's plist still points at is
#          refused (exit 1): replacing it would leave the job naming a file
#          that is gone. Use `migrate`, or pass --rewrites-plist when the
#          caller writes the plist itself (deploy/install.sh).
#   migrate  Moves an old-layout install (the job runs
#          Contents/MacOS/mullion-node) to the launcher as a unit: backs up
#          the bundle and the plist, runs `build`, then sets the plist's
#          MULLION_NODE_BIN to the launcher and MULLION_REAL_NODE to
#          install.json's `node`, changing nothing else. Any failure restores
#          both and exits non-zero. A no-op for an install already on the
#          launcher, opted out or in fallback. It restarts nothing: the caller
#          must RELOAD the job (bootout, then bootstrap; a kickstart does not
#          re-read a plist). --json prints {"migrated","plist"}.
#   check  Reports the wrapper's state. --json prints exactly one object:
#            exists                the bundle and its executable are there
#            signatureValid        `codesign --verify --strict` passes
#            plistPointsAtWrapper  the LaunchAgent's MULLION_NODE_BIN is the
#                                  bundle's Contents/MacOS/mullion-server
#            state                 "active" | "opt-out" | "fallback", as the
#                                  installer recorded it in install.json
#            nodeSource            the node the launcher will start: the plist's
#                                  MULLION_REAL_NODE, resolved by the
#                                  launcher's own rule (null if none is found)
#            currentNode           `command -v node` (or --node)
#            stale                 the installed bundle's cdhash is not the one
#                                  in deploy/macos/launcher.cdhash (the launcher
#                                  is outdated)
#            oldLayout             an intact, signed bundle from before the
#                                  launcher (Contents/MacOS/mullion-node);
#                                  `exists` is false for it
#          This object is the contract `mullion-host status --json` and the
#          tray consume (#2194, mullion-helper#105): change it only together
#          with them.
#
#   --home   the install root (default: $MULLION_HOME, else derived from where
#            this script lives: <home>/current/scripts or
#            <home>/releases/<v>/scripts)
#   --plist  the LaunchAgent plist (default:
#            ~/Library/LaunchAgents/com.mullion.<role>.plist, the role read
#            from install.json or the .env)
#
# Refresh after the launcher changed (`check` says stale): run `build`, then
# restart the job (`launchctl kickstart -k gui/$(id -u)/com.mullion.<role>`),
# then grant Full Disk Access to "Mullion Server" again. A node upgrade needs
# none of that. Re-running the installer does the same build.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/portable.sh
. "$SCRIPT_DIR/portable.sh"

BUNDLE_NAME="Mullion Server.app"
EXEC_NAME="mullion-server"
OLD_EXEC_NAME="mullion-node"
RELEASE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# MULLION_LAUNCHER_DIR is a test seam (the shipped bundle is a Mach-O binary,
# which a Linux runner cannot start): the directory holding the bundle and
# launcher.cdhash.
SHIPPED_DIR="${MULLION_LAUNCHER_DIR:-$RELEASE_DIR/deploy/macos}"
SHIPPED_BUNDLE="$SHIPPED_DIR/$BUNDLE_NAME"
CDHASH_FILE="$SHIPPED_DIR/launcher.cdhash"
# What the launcher tries after $MULLION_REAL_NODE (deploy/macos/launcher.c).
FALLBACK_NODES=(/opt/homebrew/bin/node /usr/local/bin/node)

die() {
  echo "macos-app-wrapper: $*" >&2
  exit 1
}

usage() {
  echo "usage: macos-app-wrapper.sh build|check|migrate [--json] [--home DIR] [--node PATH] [--plist FILE] [--rewrites-plist]" >&2
  exit 2
}

CMD="${1:-}"
[ -n "$CMD" ] || usage
shift
JSON=false
HOME_DIR="${MULLION_HOME:-}"
NODE_ARG=""
PLIST_ARG=""
REWRITES_PLIST=false
while [ $# -gt 0 ]; do
  case "$1" in
    --json) JSON=true ;;
    --rewrites-plist) REWRITES_PLIST=true ;;
    --home)
      [ $# -ge 2 ] || usage
      HOME_DIR="$2"
      shift
      ;;
    --node)
      [ $# -ge 2 ] || usage
      NODE_ARG="$2"
      shift
      ;;
    --plist)
      [ $# -ge 2 ] || usage
      PLIST_ARG="$2"
      shift
      ;;
    *) usage ;;
  esac
  shift
done

# The install root from where this script lives, when neither --home nor
# MULLION_HOME says: <home>/current/scripts or <home>/releases/<v>/scripts.
# The logical path (no -P), so `current` is still `current`.
if [ -z "$HOME_DIR" ]; then
  release_dir="$(cd "$SCRIPT_DIR/.." && pwd)"
  if [ "$(basename "$(dirname "$release_dir")")" = "releases" ]; then
    HOME_DIR="$(dirname "$(dirname "$release_dir")")"
  elif [ "$(basename "$release_dir")" = "current" ]; then
    HOME_DIR="$(dirname "$release_dir")"
  else
    die "cannot tell the install root from $SCRIPT_DIR — pass --home DIR"
  fi
fi
HOME_DIR="${HOME_DIR%/}"

BUNDLE="$HOME_DIR/$BUNDLE_NAME"
EXE="$BUNDLE/Contents/MacOS/$EXEC_NAME"
OLD_EXE="$BUNDLE/Contents/MacOS/$OLD_EXEC_NAME"
INFO="$BUNDLE/Contents/Info.plist"
INSTALL_JSON="$HOME_DIR/install.json"

xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

xml_unescape() {
  printf '%s' "$1" | sed -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&quot;/"/g' -e "s/&apos;/'/g" -e 's/&amp;/\&/g'
}

# plist_string FILE KEY [ANCHOR] — the <string> value after <key>KEY</key>,
# looked for only after a line holding <key>ANCHOR</key> when ANCHOR is given.
# Enough for the plists this repository writes itself; not a plist parser.
plist_string() {
  local file="$1" key="$2" anchor="${3:-}" raw
  [ -f "$file" ] || return 0
  raw="$(awk -v k="<key>$key</key>" -v a="${anchor:+<key>$anchor</key>}" '
    a != "" && !armed { if (index($0, a)) armed = 1; else next }
    found {
      if (match($0, /<string>[^<]*<\/string>/)) { print substr($0, RSTART + 8, RLENGTH - 17); exit }
      next
    }
    index($0, k) {
      rest = substr($0, index($0, k) + length(k))
      if (match(rest, /<string>[^<]*<\/string>/)) { print substr(rest, RSTART + 8, RLENGTH - 17); exit }
      found = 1
    }
  ' "$file")"
  xml_unescape "$raw"
}

# A string field of install.json — JSON.stringify(…, null, 2) output, so one
# field per line. With an ANCHOR, only after the line naming that object.
install_json_field() {
  local field="$1" anchor="${2:-}"
  [ -f "$INSTALL_JSON" ] || return 0
  awk -v f="\"$field\": \"" -v a="${anchor:+\"$anchor\":}" '
    a != "" && !armed { if (index($0, a)) armed = 1; else next }
    index($0, f) {
      rest = substr($0, index($0, f) + length(f))
      sub(/".*$/, "", rest)
      print rest
      exit
    }
  ' "$INSTALL_JSON"
}

json_string() {
  if [ -z "$1" ]; then
    printf 'null'
    return
  fi
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="$(printf '%s' "$s" | tr '\n\r\t' '   ')"
  printf '"%s"' "$s"
}

# The node on PATH (or --node), as given: the launcher does not resolve
# symlinks either.
current_node() {
  local n="$NODE_ARG"
  [ -n "$n" ] || n="$(command -v node 2>/dev/null || true)"
  [ -n "$n" ] && [ -f "$n" ] && [ -x "$n" ] || return 0
  printf '%s\n' "$n"
}

# The architecture whose code directory `codesign -d` is asked about: a
# universal executable carries one per slice, each with its own cdhash.
host_arch() {
  case "$(uname -m)" in
    arm64 | aarch64) echo arm64 ;;
    *) echo x86_64 ;;
  esac
}

# The cdhash deploy/macos/launcher.cdhash records for this host: an
# `<arch>=<hex>` line per slice, each ending in a `# pragma: allowlist secret`
# comment for the secret scanner (a bare hex line is taken for any arch).
# Empty when the file is missing or has no entry.
expected_cdhash() {
  [ -f "$CDHASH_FILE" ] || return 0
  local arch line
  arch="$(host_arch)"
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "$arch="*)
        line="${line#*=}"
        printf '%s\n' "${line%%[[:space:]#]*}"
        return 0
        ;;
      *=* | "") ;;
      *)
        printf '%s\n' "${line%%[[:space:]#]*}"
        return 0
        ;;
    esac
  done <"$CDHASH_FILE"
}

# The cdhash of the bundle at $1 for this host (read-only). Empty without
# codesign or when it cannot say.
bundle_cdhash() {
  command -v codesign >/dev/null 2>&1 || return 0
  { codesign -dvvv --arch "$(host_arch)" "$1" 2>&1 || true; } | sed -n 's/^CDHash=//p' | head -n 1
}

# The node the launcher will start for a plist whose MULLION_REAL_NODE is $1:
# the first executable file of that, then the fixed fallbacks. Symlinks are
# not resolved; empty when there is none.
launcher_node() {
  local candidate
  for candidate in "$1" "${FALLBACK_NODES[@]}"; do
    if [ -n "$candidate" ] && [ -f "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
}

# The LaunchAgent plist: --plist, else the one for the install's role.
job_plist() {
  local role
  if [ -n "$PLIST_ARG" ]; then
    printf '%s\n' "$PLIST_ARG"
    return
  fi
  role="$(install_json_field role)"
  if [ -z "$role" ] && [ -f "$HOME_DIR/.env" ]; then
    role="$(grep -E '^MULLION_ROLE=' "$HOME_DIR/.env" | tail -1 | cut -d= -f2- | tr -d "\"'" || true)"
  fi
  [ "$role" = "agent" ] || role="primary"
  printf '%s\n' "$HOME/Library/LaunchAgents/com.mullion.$role.plist"
}

# Whether the plist value $1 names the file $2 (which need not exist).
names_file() {
  [ -n "$1" ] && { [ "$1" = "$2" ] || [ "$1" -ef "$2" ]; }
}

cmd_check() {
  local exists=false signature=false points=false stale=false old=false
  local src="" current="" state="" plist plist_node want have

  if [ -d "$BUNDLE" ] && [ -f "$EXE" ] && [ -f "$INFO" ]; then
    exists=true
    if command -v codesign >/dev/null 2>&1 && codesign --verify --strict "$BUNDLE" >/dev/null 2>&1; then
      signature=true
    fi
  elif [ -f "$OLD_EXE" ] && [ -f "$INFO" ] && command -v codesign >/dev/null 2>&1 &&
    codesign --verify --strict "$BUNDLE" >/dev/null 2>&1; then
    old=true
  fi

  plist="$(job_plist)"
  plist_node="$(plist_string "$plist" MULLION_NODE_BIN)"
  if names_file "$plist_node" "$EXE"; then
    points=true
  fi
  src="$(launcher_node "$(plist_string "$plist" MULLION_REAL_NODE)")"

  current="$(current_node)"
  # Stale: the launcher in place is not the one this release ships. Only said
  # when both cdhashes are known: nothing to compare is not a reason to rebuild.
  if [ "$exists" = true ]; then
    want="$(expected_cdhash)"
    have="$(bundle_cdhash "$BUNDLE")"
    if [ -n "$want" ] && [ -n "$have" ] && [ "$want" != "$have" ]; then
      stale=true
    fi
  fi

  # What the installer recorded is the answer: deriving it from the plist
  # would make "the wrapper is missing although it should be active" a state
  # that can never be reported. Only an install that recorded nothing (one
  # from before the wrapper) is derived.
  state="$(install_json_field state macosAppWrapper)"
  case "$state" in
    active | opt-out | fallback) ;;
    *)
      if [ "$points" = true ] || names_file "$plist_node" "$OLD_EXE"; then
        state="active"
      elif [ "$exists" = true ]; then
        state="fallback"
      else
        state="opt-out"
      fi
      ;;
  esac

  if [ "$JSON" = true ]; then
    printf '{"exists":%s,"signatureValid":%s,"plistPointsAtWrapper":%s,"state":%s,"nodeSource":%s,"currentNode":%s,"stale":%s,"oldLayout":%s}\n' \
      "$exists" "$signature" "$points" "$(json_string "$state")" "$(json_string "$src")" \
      "$(json_string "$current")" "$stale" "$old"
  else
    echo "wrapper:        $BUNDLE"
    echo "state:          $state"
    echo "exists:         $exists"
    echo "signatureValid: $signature"
    echo "plist:          $plist ($([ "$points" = true ] && echo "points at the wrapper" || echo "does not point at the wrapper"))"
    echo "nodeSource:     ${src:-unknown}"
    echo "currentNode:    ${current:-not found}"
    echo "stale:          $stale"
    echo "oldLayout:      $old"
  fi
}

STAGE=""
# shellcheck disable=SC2329  # invoked via the EXIT trap
cleanup_stage() {
  [ -n "$STAGE" ] && rm -rf "$STAGE"
  return 0
}

# The temp dir a build is staged in, removed on exit.
ensure_stage() {
  [ -z "$STAGE" ] || return 0
  STAGE="$(mktemp -d "$HOME_DIR/.mullion-server-app.XXXXXX")" || die "cannot create a temp dir in $HOME_DIR"
  trap cleanup_stage EXIT
}

# Best-effort: an install.json whose wrapper is active follows a build, so its
# nodeSource does not go stale. Its state is never changed here: that is the
# installer's to decide.
update_install_json() {
  local node="$1" src="$2"
  [ -f "$INSTALL_JSON" ] || return 0
  [ "$(install_json_field state macosAppWrapper)" = "active" ] || return 0
  MULLION_JSON_FILE="$INSTALL_JSON" MULLION_JSON_SOURCE="$src" \
    "$node" -e '
      const fs = require("fs");
      const e = process.env;
      const info = JSON.parse(fs.readFileSync(e.MULLION_JSON_FILE, "utf8"));
      if (!info.macosAppWrapper || info.macosAppWrapper.state !== "active") process.exit(0);
      info.macosAppWrapper.nodeSource = e.MULLION_JSON_SOURCE;
      delete info.macosAppWrapper.nodeSha256;
      fs.writeFileSync(e.MULLION_JSON_FILE + ".tmp", JSON.stringify(info, null, 2) + "\n");
      fs.renameSync(e.MULLION_JSON_FILE + ".tmp", e.MULLION_JSON_FILE);
    ' 2>/dev/null || echo "macos-app-wrapper: WARNING: could not update $INSTALL_JSON" >&2
}

print_build_result() {
  local rebuilt="$1" src="$2"
  if [ "$JSON" = true ]; then
    printf '{"path":%s,"state":"active","rebuilt":%s,"nodeSource":%s}\n' \
      "$(json_string "$BUNDLE")" "$rebuilt" "$(json_string "$src")"
  elif [ "$rebuilt" = true ]; then
    echo "Installed $BUNDLE"
  else
    echo "$BUNDLE is up to date"
  fi
}

# smoke_test EXE NODE — the launcher in EXE must start NODE: `--version` exits
# 0 and prints what NODE prints. Prints the reason on failure (stdout), returns 1.
smoke_test() {
  local exe="$1" node="$2" want got
  want="$("$node" --version 2>/dev/null || true)"
  # stdout only for the comparison: a warning on stderr must not fail it.
  if ! got="$(MULLION_REAL_NODE="$node" "$exe" --version 2>/dev/null)"; then
    got="$(MULLION_REAL_NODE="$node" "$exe" --version 2>&1 || true)"
    printf 'the launcher does not start %s: %s' "$node" "$(printf '%s' "$got" | head -n 1)"
    return 1
  fi
  if [ -n "$want" ] && [ "$got" != "$want" ]; then
    printf 'the launcher reports node version %s, not %s' "$got" "$want"
    return 1
  fi
  return 0
}

# The bundle cannot be used: say why, change nothing on disk but the staging
# dir, and exit 3 so the caller keeps the job on plain node.
fail_unusable() {
  local reason="$1" src="$2"
  echo "macos-app-wrapper: $reason" >&2
  if [ "$JSON" = true ]; then
    printf '{"path":%s,"state":"fallback","reason":%s,"rebuilt":false,"nodeSource":%s}\n' \
      "$(json_string "$BUNDLE")" "$(json_string "$reason")" "$(json_string "$src")"
  fi
  exit 3
}

cmd_build() {
  local node want have app exe smoke reason="new"
  [ -d "$HOME_DIR" ] || die "the install root $HOME_DIR does not exist"
  node="${NODE_ARG:-$(command -v node 2>/dev/null || true)}"
  [ -n "$node" ] || die "no node found on PATH — pass --node PATH"
  if [ ! -f "$node" ] || [ ! -x "$node" ]; then
    die "$node is not an executable file"
  fi
  command -v codesign >/dev/null 2>&1 || die "codesign not found — cannot verify $BUNDLE_NAME"
  [ -d "$SHIPPED_BUNDLE" ] || die "this release ships no launcher bundle ($SHIPPED_BUNDLE is missing)"
  want="$(expected_cdhash)"
  [ -n "$want" ] || die "$CDHASH_FILE has no cdhash for $(host_arch)"

  if [ -e "$BUNDLE" ]; then
    reason="different"
    [ ! -e "$OLD_EXE" ] || reason="old-layout"
    if [ "$reason" = old-layout ] && [ "$REWRITES_PLIST" = false ] &&
      names_file "$(plist_string "$(job_plist)" MULLION_NODE_BIN)" "$OLD_EXE"; then
      die "the job's plist still runs $OLD_EXE, which replacing $BUNDLE_NAME would remove — run \`macos-app-wrapper.sh migrate\` instead"
    fi
    have="$(bundle_cdhash "$BUNDLE")"
    # Up to date: the shipped launcher, still sealed. Verifying is read-only;
    # it is re-SIGNING (or any write into the bundle) that would drop the grant.
    if [ "$have" = "$want" ]; then
      if codesign --verify --deep --strict "$BUNDLE" >/dev/null 2>&1; then
        print_build_result false "$node"
        return 0
      fi
      reason="damaged"
    fi
  fi

  # Staged beside the final location and moved into place only once verified
  # and smoke-tested: a half-copied bundle must never sit at $BUNDLE, and the
  # running launcher keeps its inode until the old bundle is removed.
  ensure_stage
  app="$STAGE/$BUNDLE_NAME"
  exe="$app/Contents/MacOS/$EXEC_NAME"
  ditto "$SHIPPED_BUNDLE" "$app" || die "cannot copy $SHIPPED_BUNDLE"
  codesign --verify --deep --strict "$app" >/dev/null 2>&1 || fail_unusable "the shipped $BUNDLE_NAME does not pass codesign --verify; the job keeps running node directly" "$node"
  have="$(bundle_cdhash "$app")"
  [ "$have" = "$want" ] || fail_unusable "the shipped $BUNDLE_NAME has cdhash ${have:-unknown}, not the ${want} in launcher.cdhash; the job keeps running node directly" "$node"
  # Not yet in place, so a failure here leaves the existing bundle (and
  # whatever launchd runs) exactly as it was.
  if ! smoke="$(smoke_test "$exe" "$node")"; then
    fail_unusable "$smoke; the job keeps running node directly" "$node"
  fi

  if [ -e "$BUNDLE" ]; then
    mv "$BUNDLE" "$STAGE/previous.app" || die "cannot move the old $BUNDLE aside"
  fi
  if ! mv "$app" "$BUNDLE"; then
    [ -e "$STAGE/previous.app" ] && mv "$STAGE/previous.app" "$BUNDLE"
    die "cannot move the new bundle into $BUNDLE"
  fi

  update_install_json "$node" "$node"
  case "$reason" in
    new)
      echo "Installed $BUNDLE_NAME. If sessions need protected folders, grant \"Mullion Server\" Full Disk Access (System Settings -> Privacy & Security -> Full Disk Access -> +, then $BUNDLE) and restart the job." >&2
      ;;
    old-layout)
      # `migrate` says this itself, once the whole move has succeeded.
      [ -n "${MULLION_WRAPPER_MIGRATING:-}" ] || echo "$BUNDLE_NAME was in the old layout (a copy of node) and has been replaced by the launcher, so Full Disk Access (and any other privacy permission) for \"Mullion Server\" must be granted again: System Settings -> Privacy & Security -> Full Disk Access. This is the last time a node upgrade can cost it." >&2
      ;;
    damaged)
      echo "$BUNDLE_NAME failed codesign --verify and has been replaced, so Full Disk Access (and any other privacy permission) for \"Mullion Server\" must be granted again: System Settings -> Privacy & Security -> Full Disk Access." >&2
      ;;
    *)
      echo "The launcher in $BUNDLE_NAME was outdated and has been replaced, so Full Disk Access (and any other privacy permission) for \"Mullion Server\" must be granted again: System Settings -> Privacy & Security -> Full Disk Access." >&2
      ;;
  esac
  print_build_result true "$node"
}

MIGRATE_BACKUP=""
MIGRATE_PLIST=""
# Set only once that copy has succeeded: a copy that failed partway leaves
# something behind that must never be restored.
MIGRATE_BUNDLE_SAVED=false
MIGRATE_PLIST_SAVED=false
# shellcheck disable=SC2329  # invoked via the EXIT trap
restore_migration() {
  [ -n "$MIGRATE_BACKUP" ] || return 0
  local ok=true saved="$MIGRATE_BACKUP/$BUNDLE_NAME" aside="$MIGRATE_BACKUP/replaced.app"
  # The bundle first: the old plist must not come back before the executable it
  # names. Only a bundle that was actually changed is put back, and it is moved
  # aside rather than removed, so there is one in place if the restore fails.
  if [ "$MIGRATE_BUNDLE_SAVED" = true ] && ! diff -r "$saved" "$BUNDLE" >/dev/null 2>&1; then
    if [ -e "$BUNDLE" ] && ! mv "$BUNDLE" "$aside"; then
      ok=false
    elif ! mv "$saved" "$BUNDLE"; then
      ok=false
      [ -e "$aside" ] && mv "$aside" "$BUNDLE"
    fi
  fi
  if [ "$ok" = true ] && [ "$MIGRATE_PLIST_SAVED" = true ]; then
    { cp -p "$MIGRATE_BACKUP/job.plist" "$MIGRATE_PLIST.tmp" &&
      mv "$MIGRATE_PLIST.tmp" "$MIGRATE_PLIST"; } || ok=false
  fi
  if [ "$ok" = true ]; then
    rm -rf "$MIGRATE_BACKUP"
  else
    rm -f "$MIGRATE_PLIST.tmp"
    echo "macos-app-wrapper: WARNING: could not restore everything; the backups are in $MIGRATE_BACKUP" >&2
  fi
  MIGRATE_BACKUP=""
}

# Sets MULLION_NODE_BIN to $EXE and MULLION_REAL_NODE to $2 in the plist $1,
# leaving every other byte alone. Written beside it and renamed over it.
rewrite_plist() {
  cp -p "$1" "$1.tmp" || return 1
  MULLION_PLIST="$1" MULLION_EXE="$EXE" MULLION_REAL="$2" "$2" -e '
    const fs = require("fs");
    const e = process.env;
    const xml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    let text = fs.readFileSync(e.MULLION_PLIST, "utf8");
    const entry = (key) => new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`);
    const set = (key, value) => {
      text = text.replace(entry(key), (m, open, close) => open + xml(value) + close);
    };
    if (!entry("MULLION_NODE_BIN").test(text)) process.exit(1);
    set("MULLION_NODE_BIN", e.MULLION_EXE);
    if (entry("MULLION_REAL_NODE").test(text)) {
      set("MULLION_REAL_NODE", e.MULLION_REAL);
    } else {
      text = text.replace(
        /([ \t]*)<key>MULLION_NODE_BIN<\/key>\s*<string>[^<]*<\/string>/,
        (m, indent) =>
          `${m}\n${indent}<key>MULLION_REAL_NODE</key>\n${indent}<string>${xml(e.MULLION_REAL)}</string>`,
      );
    }
    fs.writeFileSync(e.MULLION_PLIST + ".tmp", text);
  ' || {
    rm -f "$1.tmp"
    return 1
  }
  mv "$1.tmp" "$1"
}

print_migrate_result() {
  if [ "$JSON" = true ]; then
    printf '{"migrated":%s,"plist":%s}\n' "$1" "$(json_string "$MIGRATE_PLIST")"
  elif [ "$1" = true ]; then
    echo "Migrated $BUNDLE to the launcher; reload the job (bootout, then bootstrap $MIGRATE_PLIST)"
  else
    echo "Nothing to migrate"
  fi
}

cmd_migrate() {
  local state plist_node node
  MIGRATE_PLIST="$(job_plist)"
  plist_node="$(plist_string "$MIGRATE_PLIST" MULLION_NODE_BIN)"
  state="$(install_json_field state macosAppWrapper)"
  # An old-layout install: the job runs the old executable (whether or not the
  # bundle still has it), or it already names the launcher and the bundle does
  # not have that yet.
  if [ "$state" = opt-out ] || [ "$state" = fallback ] ||
    ! { names_file "$plist_node" "$OLD_EXE" ||
      { [ -e "$OLD_EXE" ] && names_file "$plist_node" "$EXE"; }; }; then
    print_migrate_result false
    return 0
  fi

  # The install's own node, never one inside an app bundle (the old copy of
  # node goes away here, and the launcher would start itself).
  node="$(install_json_field node)"
  [ -n "$node" ] || die "$INSTALL_JSON names no node — re-run the installer"
  case "$node" in
    "$BUNDLE"/* | *.app/Contents/MacOS/*) die "$INSTALL_JSON names a node inside an app bundle ($node) — re-run the installer" ;;
  esac
  if [ "$node" -ef "$OLD_EXE" ] || [ "$node" -ef "$EXE" ]; then
    die "$node is the node inside $BUNDLE_NAME — re-run the installer"
  fi
  [ -f "$node" ] && [ -x "$node" ] || die "$node is not an executable file — re-run the installer"

  MIGRATE_BACKUP="$(mktemp -d "$HOME_DIR/.mullion-wrapper-migrate.XXXXXX")" || die "cannot create a temp dir in $HOME_DIR"
  trap restore_migration EXIT
  trap 'exit 1' HUP INT TERM
  cp -p "$MIGRATE_PLIST" "$MIGRATE_BACKUP/job.plist" || die "cannot back up $MIGRATE_PLIST"
  MIGRATE_PLIST_SAVED=true
  if [ -d "$BUNDLE" ]; then
    cp -Rp "$BUNDLE" "$MIGRATE_BACKUP/$BUNDLE_NAME" || die "cannot back up $BUNDLE"
    MIGRATE_BUNDLE_SAVED=true
  fi

  MULLION_WRAPPER_MIGRATING=1 bash "${BASH_SOURCE[0]}" build --home "$HOME_DIR" --node "$node" \
    --rewrites-plist >/dev/null || die "could not install $BUNDLE_NAME; the job's plist and bundle are unchanged"
  rewrite_plist "$MIGRATE_PLIST" "$node" || die "could not rewrite $MIGRATE_PLIST"

  rm -rf "$MIGRATE_BACKUP"
  MIGRATE_BACKUP=""
  echo "$BUNDLE_NAME now runs the launcher instead of a copy of node, so Full Disk Access (and any other privacy permission) for \"Mullion Server\" must be granted again: System Settings -> Privacy & Security -> Full Disk Access." >&2
  print_migrate_result true
}

case "$CMD" in
  build) cmd_build ;;
  migrate) cmd_migrate ;;
  check) cmd_check ;;
  *) usage ;;
esac
