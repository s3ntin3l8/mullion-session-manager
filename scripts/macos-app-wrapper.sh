#!/usr/bin/env bash
# The "Mullion Server.app" wrapper on macOS (issue #3784).
#
# macOS privacy permissions (TCC: Full Disk Access and the rest) are granted
# per RESPONSIBLE PROCESS, and for a launchd job that is the job's executable.
# Everything the server spawns (dtach, shells, agent CLIs) inherits it. Run
# from Homebrew's `node`, that executable is listed as "node" in System
# Settings, a grant covers every node script on the machine, and `brew upgrade
# node` silently drops it (an ad-hoc signed binary's grant is tied to its code
# hash).
#
# So the installer builds a small, ad-hoc signed app bundle around a PRIVATE
# COPY of node, and the launchd job runs that copy:
#
#   $MULLION_HOME/Mullion Server.app/
#     Contents/Info.plist          CFBundleName "Mullion Server", com.mullion.server,
#                                  MullionNodeSource (the source path + SHA-256)
#                                  and MullionNodeLibraries (the SHA-256 of each
#                                  SOURCE dylib that was copied, not of the
#                                  signed copy, by its path from the node's dir)
#     Contents/MacOS/mullion-node  a copy of the resolved node binary
#     Contents/lib/...             a copy of each dylib the node links relative
#                                  to itself (Homebrew's libnode.N.dylib); under
#                                  Contents/MacOS/ when its rpath leads there
#     Contents/Resources/mullion-server.icns
#                                  the icon System Settings and Finder show,
#                                  made with sips and iconutil from
#                                  assets/mullion-server.png (beside this
#                                  script). Optional: without it the bundle is
#                                  built all the same.
#
# Only the node's own direct dependencies are looked at. One named
# @rpath/@loader_path/@executable_path is copied to where the bundled node
# will look for it: the node's own LC_RPATH entry, read from Contents/MacOS
# (an rpath is added if that would leave the bundle). One named by an
# absolute path (/opt/homebrew/..., /usr/local/...), or found through an
# absolute rpath, stays where it is: the copy resolves it as the original does.
#
# It lives outside releases/ and current/, so a self-update (which repoints
# `current`) leaves it, and its grant, alone. Whatever is granted to it still
# reaches every session Mullion spawns: that is TCC's responsible-process
# model, not something this wrapper can narrow.
#
# Usage:
#   macos-app-wrapper.sh build [--json] [--home DIR] [--node PATH]
#   macos-app-wrapper.sh check [--json] [--home DIR] [--node PATH] [--plist FILE]
#
#   build  (Re)builds the bundle from PATH (default: `command -v node`). When
#          the bundle exists, was built from a binary and dylibs with the same
#          SHA-256s, has its icon, and still passes `codesign --verify
#          --strict`, it is left untouched (verified, never re-signed), so an
#          existing grant survives a reinstall. Any other bundle (none yet, a
#          changed node or dylib, or one that fails the verify) is rebuilt in a
#          temp dir, signed and verified, and only then moved into place; a
#          rebuilt bundle needs its privacy permissions granted again. Exits
#          non-zero, leaving any existing bundle as it was, when it cannot
#          build or sign.
#          An otherwise intact bundle without the icon (one built before it
#          had one) is rebuilt ONCE to add it, which also means granting the
#          permissions again. Only when the icon can actually be made: if not,
#          or if that rebuild fails, the bundle is left as it is and `build`
#          succeeds, so a missing icon never fails a build or drops a grant.
#          A bundle is only ever put in place if its own node STARTS:
#          a node linking a dylib that cannot be found or placed inside the
#          bundle is refused up front, and the signed copy (dylibs first, then
#          the bundle) is smoke-tested (`mullion-node --version`: exit 0, the
#          source node's version) before it is moved into place. Either
#          failure exits 3, prints the reason on stderr and reports state
#          "fallback": the caller keeps running node directly
#          and must not point launchd at the bundle.
#          --json prints {"path","state","rebuilt","nodeSource","nodeSha256"};
#          on exit 3 {"path","state":"fallback","reason","rebuilt":false,
#          "nodeSource","nodeSha256"}.
#   check  Reports the wrapper's state. --json prints exactly one object:
#            exists                the bundle and its executable are there
#            signatureValid        `codesign --verify --strict` passes
#            plistPointsAtWrapper  the LaunchAgent's MULLION_NODE_BIN is the
#                                  wrapper's executable
#            state                 "active" | "opt-out" | "fallback", as the
#                                  installer recorded it in install.json
#            nodeSource            the binary the bundle was built from
#            currentNode           the resolved `command -v node` (or --node)
#            stale                 a recorded hash is not the current node's
#                                  (or its copied dylibs')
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
# Refresh after a node upgrade: run `build`, then restart the job
# (`launchctl kickstart -k gui/$(id -u)/com.mullion.<role>`), then grant Full
# Disk Access to "Mullion Server" again. Re-running the installer does the
# same build.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/portable.sh
. "$SCRIPT_DIR/portable.sh"

BUNDLE_NAME="Mullion Server.app"
BUNDLE_ID="com.mullion.server"
EXEC_NAME="mullion-node"
ICON_NAME="mullion-server"
ICON_SOURCE="$SCRIPT_DIR/assets/$ICON_NAME.png"

# Set while an intact bundle is being rebuilt only to give it the icon. That
# bundle works, so from then on no failure may fail the build.
KEEP_SRC=""
KEEP_SHA=""

keep_intact_bundle() {
  [ -n "$KEEP_SHA" ] || return 0
  echo "macos-app-wrapper: note: could not rebuild $BUNDLE_NAME with its icon ($1); the existing bundle is left as it is" >&2
  print_build_result false "$KEEP_SRC" "$KEEP_SHA"
  exit 0
}

die() {
  keep_intact_bundle "$*"
  echo "macos-app-wrapper: $*" >&2
  exit 1
}

usage() {
  echo "usage: macos-app-wrapper.sh build|check [--json] [--home DIR] [--node PATH] [--plist FILE]" >&2
  exit 2
}

CMD="${1:-}"
[ -n "$CMD" ] || usage
shift
JSON=false
HOME_DIR="${MULLION_HOME:-}"
NODE_ARG=""
PLIST_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --json) JSON=true ;;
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
INFO="$BUNDLE/Contents/Info.plist"
INSTALL_JSON="$HOME_DIR/install.json"

# resolve_real PATH — PATH with every symlink resolved (BSD readlink has no -f).
resolve_real() {
  local p="$1" target hops=0
  while [ -L "$p" ]; do
    hops=$((hops + 1))
    [ "$hops" -le 40 ] || return 1
    target="$(readlink "$p")"
    case "$target" in
      /*) p="$target" ;;
      *) p="$(dirname "$p")/$target" ;;
    esac
  done
  printf '%s/%s\n' "$(cd "$(dirname "$p")" && pwd -P)" "$(basename "$p")"
}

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

# The node this run is about: --node, else the one on PATH, resolved.
current_node() {
  local n="$NODE_ARG"
  [ -n "$n" ] || n="$(command -v node 2>/dev/null || true)"
  [ -n "$n" ] && [ -e "$n" ] || return 0
  resolve_real "$n"
}

cmd_check() {
  local exists=false signature=false points=false stale=false
  local src="" recorded="" current="" state="" role plist plist_node current_sha=""

  if [ -d "$BUNDLE" ] && [ -f "$EXE" ] && [ -f "$INFO" ]; then
    exists=true
    if command -v codesign >/dev/null 2>&1 && codesign --verify --strict "$BUNDLE" >/dev/null 2>&1; then
      signature=true
    fi
    src="$(plist_string "$INFO" path MullionNodeSource)"
    recorded="$(plist_string "$INFO" sha256 MullionNodeSource)"
  fi

  role="$(install_json_field role)"
  if [ -z "$role" ] && [ -f "$HOME_DIR/.env" ]; then
    role="$(grep -E '^MULLION_ROLE=' "$HOME_DIR/.env" | tail -1 | cut -d= -f2- | tr -d "\"'" || true)"
  fi
  [ "$role" = "agent" ] || role="primary"
  plist="${PLIST_ARG:-$HOME/Library/LaunchAgents/com.mullion.$role.plist}"
  plist_node="$(plist_string "$plist" MULLION_NODE_BIN)"
  if [ -n "$plist_node" ] && { [ "$plist_node" = "$EXE" ] || [ "$plist_node" -ef "$EXE" ]; }; then
    points=true
  fi

  current="$(current_node)"
  if [ "$exists" = true ] && [ -n "$recorded" ] && [ -n "$current" ] && [ -f "$current" ]; then
    current_sha="$(sha256_file "$current" 2>/dev/null || true)"
    if [ -n "$current_sha" ] &&
      { [ "$current_sha" != "$recorded" ] || libs_changed "$current"; }; then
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
      if [ "$points" = true ]; then
        state="active"
      elif [ "$exists" = true ]; then
        state="fallback"
      else
        state="opt-out"
      fi
      ;;
  esac

  if [ "$JSON" = true ]; then
    printf '{"exists":%s,"signatureValid":%s,"plistPointsAtWrapper":%s,"state":%s,"nodeSource":%s,"currentNode":%s,"stale":%s}\n' \
      "$exists" "$signature" "$points" "$(json_string "$state")" "$(json_string "$src")" \
      "$(json_string "$current")" "$stale"
  else
    echo "wrapper:        $BUNDLE"
    echo "state:          $state"
    echo "exists:         $exists"
    echo "signatureValid: $signature"
    echo "plist:          $plist ($([ "$points" = true ] && echo "points at the wrapper" || echo "does not point at the wrapper"))"
    echo "nodeSource:     ${src:-unknown}"
    echo "currentNode:    ${current:-not found}"
    echo "stale:          $stale"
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

# make_icon OUT — writes the bundle's .icns to OUT from ICON_SOURCE. Returns 1,
# leaving no OUT, when it cannot (no sips or iconutil, or either one fails):
# the icon is optional, so no failure here may end the script.
make_icon() {
  local out="$1" iconset="$STAGE/$ICON_NAME.iconset" size
  [ -f "$ICON_SOURCE" ] || return 1
  command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1 || return 1
  mkdir -p "$iconset" || return 1
  for size in 16 32 128 256 512; do
    sips -z "$size" "$size" "$ICON_SOURCE" --out "$iconset/icon_${size}x${size}.png" >/dev/null 2>&1 || return 1
    sips -z "$((size * 2))" "$((size * 2))" "$ICON_SOURCE" --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null 2>&1 || return 1
  done
  if ! iconutil -c icns "$iconset" -o "$out" >/dev/null 2>&1 || [ ! -s "$out" ]; then
    rm -f "$out"
    return 1
  fi
}

write_info_plist() {
  local file="$1" version="$2" src="$3" sha="$4" libs="$5" icon="$6"
  cat >"$file" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Mullion Server</string>
  <key>CFBundleDisplayName</key>
  <string>Mullion Server</string>
  <key>CFBundleIdentifier</key>
  <string>$BUNDLE_ID</string>
  <key>CFBundleExecutable</key>
  <string>$EXEC_NAME</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleShortVersionString</key>
  <string>$(xml_escape "$version")</string>
  <key>CFBundleVersion</key>
  <string>$(xml_escape "$version")</string>
  <key>LSUIElement</key>
  <true/>$icon
  <key>MullionNodeSource</key>
  <dict>
    <key>path</key>
    <string>$(xml_escape "$src")</string>
    <key>sha256</key>
    <string>$sha</string>
  </dict>$libs
</dict>
</plist>
EOF
}

# Best-effort: an install.json whose wrapper is active follows a rebuild, so
# its nodeSource/nodeSha256 do not go stale after a refresh. Its state is
# never changed here: that is the installer's to decide.
update_install_json() {
  local node="$1" src="$2" sha="$3"
  [ -f "$INSTALL_JSON" ] || return 0
  [ "$(install_json_field state macosAppWrapper)" = "active" ] || return 0
  MULLION_JSON_FILE="$INSTALL_JSON" MULLION_JSON_SOURCE="$src" MULLION_JSON_SHA="$sha" \
    "$node" -e '
      const fs = require("fs");
      const e = process.env;
      const info = JSON.parse(fs.readFileSync(e.MULLION_JSON_FILE, "utf8"));
      if (!info.macosAppWrapper || info.macosAppWrapper.state !== "active") process.exit(0);
      info.macosAppWrapper.nodeSource = e.MULLION_JSON_SOURCE;
      info.macosAppWrapper.nodeSha256 = e.MULLION_JSON_SHA;
      fs.writeFileSync(e.MULLION_JSON_FILE + ".tmp", JSON.stringify(info, null, 2) + "\n");
      fs.renameSync(e.MULLION_JSON_FILE + ".tmp", e.MULLION_JSON_FILE);
    ' 2>/dev/null || echo "macos-app-wrapper: WARNING: could not update $INSTALL_JSON" >&2
}

print_build_result() {
  local rebuilt="$1" src="$2" sha="$3"
  if [ "$JSON" = true ]; then
    printf '{"path":%s,"state":"active","rebuilt":%s,"nodeSource":%s,"nodeSha256":%s}\n' \
      "$(json_string "$BUNDLE")" "$rebuilt" "$(json_string "$src")" "$(json_string "$sha")"
  elif [ "$rebuilt" = true ]; then
    echo "Built $BUNDLE from $src"
  else
    echo "$BUNDLE is up to date (built from $src)"
  fi
}

# The libraries SRC links relative to itself (one per line): the ones a copy
# inside the bundle cannot find by itself. Empty without otool (nothing to
# ask); the smoke test is the backstop then.
relative_deps() {
  command -v otool >/dev/null 2>&1 || return 0
  otool -L "$1" 2>/dev/null | tail -n +2 |
    sed -e 's/^[[:space:]]*//' -e 's/ (compatibility version.*$//' |
    grep -E '^@(rpath|loader_path|executable_path)/' || true
}

# SRC's LC_RPATH entries, in the order dyld searches them.
node_rpaths() {
  otool -l "$1" 2>/dev/null | awk '
    $1 == "cmd" { rpath = ($2 == "LC_RPATH") }
    rpath && $1 == "path" {
      sub(/^[ \t]*path /, "")
      sub(/ \(offset [0-9]+\)$/, "")
      print
      rpath = 0
    }
  '
}

# contents_path REL — REL, a path from the bundle's Contents/, with "." and
# ".." resolved textually. Fails when it leaves Contents/, or names the
# bundle's own executable or Info.plist.
contents_path() (
  set -f
  IFS=/
  out=()
  for part in $1; do
    case "$part" in
      "" | .) ;;
      ..)
        [ "${#out[@]}" -gt 0 ] || return 1
        unset "out[$((${#out[@]} - 1))]"
        ;;
      *) out+=("$part") ;;
    esac
  done
  [ "${#out[@]}" -gt 0 ] || return 1
  case "${out[*]}" in
    Info.plist | "MacOS/$EXEC_NAME") return 1 ;;
  esac
  printf '%s\n' "${out[*]}"
)

# What has to go into the bundle for SRC, one tab-separated line each:
#   lib <path from SRC's directory> <path from Contents/>
#   rpath <rpath to add to the bundled node>
# Prints the reason instead and returns 1 when a library cannot be provided.
plan_libs() {
  local src="$1" dir rpaths dep rpath tail name from dest found add=false
  dir="$(dirname "$src")"
  rpaths="$(node_rpaths "$src")"
  while IFS= read -r dep; do
    [ -n "$dep" ] || continue
    name="${dep#*/}"
    from=""
    dest=""
    found=false
    case "$dep" in
      @rpath/*)
        case "/$name/" in
          */../*)
            printf '%s links %s, which would not stay inside %s' "$src" "$dep" "$BUNDLE_NAME"
            return 1
            ;;
        esac
        while IFS= read -r rpath; do
          case "$rpath" in
            @loader_path | @loader_path/* | @executable_path | @executable_path/*)
              tail="${rpath#@*_path}"
              [ -f "$dir$tail/$name" ] || continue
              from="${tail#/}${tail:+/}$name"
              dest="$(contents_path "MacOS$tail/$name")" || dest=""
              found=true
              ;;
            /*)
              [ -f "$rpath/$name" ] || continue
              found=true
              ;;
            *) continue ;;
          esac
          break
        done <<<"$rpaths"
        # Found beside the node, but the same rpath leads out of the bundle.
        if [ -n "$from" ] && [ -z "$dest" ]; then
          dest="$(contents_path "lib/$name")" || dest=""
          grep -qxF "@loader_path/../lib" <<<"$rpaths" || add=true
        fi
        ;;
      *)
        if [ -f "$dir/$name" ]; then
          found=true
          from="$name"
          dest="$(contents_path "MacOS/$name")" || dest=""
        fi
        ;;
    esac
    if [ "$found" != true ]; then
      printf '%s links %s, which was not found where its rpaths lead' "$src" "$dep"
      return 1
    fi
    [ -n "$from" ] || continue
    if [ -z "$dest" ]; then
      printf '%s links %s, which would not stay inside %s' "$src" "$dep" "$BUNDLE_NAME"
      return 1
    fi
    printf 'lib\t%s\t%s\n' "$from" "$dest"
  done <<<"$(relative_deps "$src")"
  [ "$add" = false ] || printf 'rpath\t@loader_path/../lib\n'
}

# True when a dylib the bundle holds a copy of is not what SRC (the current
# node) has now. Recorded by path from the node's directory, so a node that
# moved (a new Cellar directory) is compared against its own libraries.
libs_changed() {
  local dir sha rel now
  dir="$(dirname "$1")"
  while read -r sha rel; do
    rel="$(xml_unescape "$rel")"
    [ -f "$dir/$rel" ] || return 0
    now="$(sha256_file "$dir/$rel" 2>/dev/null || true)"
    [ -z "$now" ] || [ "$now" = "$sha" ] || return 0
  done < <(awk '
    index($0, "<key>MullionNodeLibraries</key>") { armed = 1; next }
    armed && /<\/array>/ { exit }
    armed && match($0, /<string>[^<]*<\/string>/) { print substr($0, RSTART + 8, RLENGTH - 17) }
  ' "$INFO")
  return 1
}

# smoke_test EXE SRC — EXE (the bundle's node) must start: `--version` exits 0
# and prints what SRC prints. Prints the reason on failure (stdout), returns 1.
smoke_test() {
  local exe="$1" src="$2" want got
  want="$("$src" --version 2>/dev/null || true)"
  # stdout only for the comparison: a warning on stderr must not fail it.
  if ! got="$("$exe" --version 2>/dev/null)"; then
    got="$("$exe" --version 2>&1 || true)"
    printf 'the bundled node does not start: %s' "$(printf '%s' "$got" | head -n 1)"
    return 1
  fi
  if [ -n "$want" ] && [ "$got" != "$want" ]; then
    printf 'the bundled node reports version %s, not %s' "$got" "$want"
    return 1
  fi
  return 0
}

# The bundle cannot be used: say why, change nothing on disk but the staging
# dir, and exit 3 so the caller keeps the job on plain node.
fail_unusable() {
  local reason="$1" src="$2" sha="$3"
  keep_intact_bundle "$reason"
  echo "macos-app-wrapper: $reason" >&2
  if [ "$JSON" = true ]; then
    printf '{"path":%s,"state":"fallback","reason":%s,"rebuilt":false,"nodeSource":%s,"nodeSha256":%s}\n' \
      "$(json_string "$BUNDLE")" "$(json_string "$reason")" "$(json_string "$src")" "$(json_string "$sha")"
  fi
  exit 3
}

cmd_build() {
  local link src sha recorded version app plan smoke reason=""
  local kind from dest exe lib_sha libs="" add_rpath="" icns icon=""
  [ -d "$HOME_DIR" ] || die "the install root $HOME_DIR does not exist"
  link="${NODE_ARG:-$(command -v node 2>/dev/null || true)}"
  [ -n "$link" ] || die "no node found on PATH — pass --node PATH"
  src="$(resolve_real "$link")" || die "cannot resolve $link"
  if [ ! -f "$src" ] || [ ! -x "$src" ]; then
    die "$src is not an executable file"
  fi
  sha="$(sha256_file "$src")" || die "cannot hash $src"

  if [ -e "$BUNDLE" ]; then
    reason="damaged"
    if [ -f "$EXE" ] && [ -f "$INFO" ]; then
      recorded="$(plist_string "$INFO" sha256 MullionNodeSource)"
      if [ "$recorded" != "$sha" ] || libs_changed "$src"; then
        reason="node-changed"
      else
        # Built from this node and its dylibs: up to date only while its seal
        # still verifies — the same test `check`, the update gate and the launchd
        # check apply, so `build` repairs whatever they report as broken.
        # Verifying is read-only; it is re-SIGNING that would drop the grant.
        # (Without codesign there is no telling, and nothing could be rebuilt
        # anyway: the bundle is left as it is.)
        # A bundle that verifies but does not start (built by a version
        # before the smoke test) is not up to date either.
        if command -v codesign >/dev/null 2>&1 &&
          ! codesign --verify --strict "$BUNDLE" >/dev/null 2>&1; then
          :
        elif smoke_test "$EXE" "$src" >/dev/null; then
          if [ -f "$BUNDLE/Contents/Resources/$ICON_NAME.icns" ] ||
            ! command -v codesign >/dev/null 2>&1; then
            print_build_result false "$src" "$sha"
            return 0
          fi
          # Intact but without the icon. Rebuilding drops the grant, so it is
          # only worth it once the icon is known to be makeable: otherwise
          # every run on such a host would rebuild.
          KEEP_SRC="$src"
          KEEP_SHA="$sha"
          ensure_stage
          if ! make_icon "$STAGE/$ICON_NAME.icns"; then
            echo "macos-app-wrapper: note: could not make the icon (sips/iconutil); $BUNDLE is left without one" >&2
            print_build_result false "$src" "$sha"
            return 0
          fi
          reason="icon"
        else
          reason="unusable"
        fi
      fi
    fi
  fi

  # Checked before anything is copied: without codesign there is nothing to
  # build, and the copy is the size of a node binary.
  command -v codesign >/dev/null 2>&1 || die "codesign not found — cannot sign $BUNDLE_NAME"

  if ! plan="$(plan_libs "$src")"; then
    fail_unusable "$plan; the job keeps running node directly. Repair that node (e.g. \`brew reinstall node\`) or use an official nodejs.org build to get the wrapper." "$src" "$sha"
  fi

  version="$("$src" --version 2>/dev/null || true)"
  version="${version#v}"
  [ -n "$version" ] || version="0"

  # Staged beside the final location and moved into place only once signed
  # and verified: a half-built bundle must never sit at $BUNDLE, where its
  # recorded hash would make the next run treat it as up to date. And the
  # live mullion-node is never overwritten in place — the running server's
  # binary keeps its inode until the old bundle is removed.
  ensure_stage
  app="$STAGE/$BUNDLE_NAME"
  exe="$app/Contents/MacOS/$EXEC_NAME"
  mkdir -p "$app/Contents/MacOS" || die "cannot create $app"
  cp "$src" "$exe" || die "cannot copy $src"
  chmod 755 "$exe"
  while IFS=$'\t' read -r kind from dest; do
    case "$kind" in
      rpath) add_rpath="$from" ;;
      lib)
        mkdir -p "$(dirname "$app/Contents/$dest")" || die "cannot create $app/Contents/$dest"
        cp "$(dirname "$src")/$from" "$app/Contents/$dest" || die "cannot copy $from"
        chmod 755 "$app/Contents/$dest" # Homebrew's are read-only; signing writes.
        # Hashed BEFORE signing, which rewrites the copy: this must be the
        # source dylib's hash, which is what libs_changed compares it with.
        # Hashed after, every build would rebuild and drop the grant.
        lib_sha="$(sha256_file "$app/Contents/$dest")" || die "cannot hash $from"
        libs="$libs
    <string>$lib_sha $(xml_escape "$from")</string>"
        # Nested code is signed before the bundle that seals it.
        codesign --force --sign - "$app/Contents/$dest" >/dev/null 2>&1 ||
          die "codesign could not sign $dest in $BUNDLE_NAME"
        ;;
    esac
  done <<<"$plan"
  if [ -n "$add_rpath" ]; then
    # Before signing: rewriting a load command breaks any signature.
    install_name_tool -add_rpath "$add_rpath" "$exe" >/dev/null 2>&1 ||
      fail_unusable "install_name_tool could not add the rpath $add_rpath to the bundled node" "$src" "$sha"
  fi
  if [ -n "$libs" ]; then
    libs="
  <key>MullionNodeLibraries</key>
  <array>$libs
  </array>"
  fi
  # Made before signing, so the seal covers Resources. Already there when the
  # icon is why this bundle is being rebuilt.
  icns="$STAGE/$ICON_NAME.icns"
  if [ -s "$icns" ] || make_icon "$icns"; then
    if mkdir -p "$app/Contents/Resources" && cp "$icns" "$app/Contents/Resources/$ICON_NAME.icns"; then
      icon="
  <key>CFBundleIconFile</key>
  <string>$ICON_NAME</string>"
    else
      rm -rf "$app/Contents/Resources"
    fi
  fi
  if [ -z "$icon" ]; then
    keep_intact_bundle "the icon could not be added"
    local why="sips/iconutil"
    [ -f "$ICON_SOURCE" ] || why="$ICON_SOURCE is missing"
    echo "macos-app-wrapper: note: could not make the icon ($why); building $BUNDLE_NAME without one" >&2
  fi
  write_info_plist "$app/Contents/Info.plist" "$version" "$src" "$sha" "$libs" "$icon" || die "cannot write Info.plist"
  codesign --force --sign - "$app" >/dev/null 2>&1 || die "codesign could not sign $BUNDLE_NAME"
  codesign --verify --deep --strict "$app" >/dev/null 2>&1 || die "codesign --verify rejected the freshly signed $BUNDLE_NAME"
  # Signed, so it can run; not yet in place, so a failure here leaves the
  # existing bundle (and whatever launchd runs) exactly as it was.
  if ! smoke="$(smoke_test "$exe" "$src")"; then
    fail_unusable "$smoke" "$src" "$sha"
  fi

  if [ -e "$BUNDLE" ]; then
    mv "$BUNDLE" "$STAGE/previous.app" || die "cannot move the old $BUNDLE aside"
  fi
  if ! mv "$app" "$BUNDLE"; then
    [ -e "$STAGE/previous.app" ] && mv "$STAGE/previous.app" "$BUNDLE"
    die "cannot move the new bundle into $BUNDLE"
  fi

  update_install_json "$src" "$src" "$sha"
  if [ "$reason" = "node-changed" ]; then
    echo "Node changed, so Full Disk Access (and any other privacy permission) for \"Mullion Server\" must be granted again: System Settings -> Privacy & Security -> Full Disk Access." >&2
  elif [ "$reason" = "icon" ]; then
    echo "$BUNDLE_NAME has been rebuilt to give it an icon, so Full Disk Access (and any other privacy permission) for \"Mullion Server\" must be granted again: System Settings -> Privacy & Security -> Full Disk Access." >&2
  elif [ "$reason" = "unusable" ]; then
    echo "The bundled node in $BUNDLE_NAME did not start, so it has been rebuilt; Full Disk Access (and any other privacy permission) for \"Mullion Server\" must be granted again: System Settings -> Privacy & Security -> Full Disk Access." >&2
  elif [ "$reason" = "damaged" ]; then
    echo "$BUNDLE_NAME failed codesign --verify and has been rebuilt, so Full Disk Access (and any other privacy permission) for \"Mullion Server\" must be granted again: System Settings -> Privacy & Security -> Full Disk Access." >&2
  else
    echo "Built $BUNDLE_NAME. If sessions need protected folders, grant \"Mullion Server\" Full Disk Access (System Settings -> Privacy & Security -> Full Disk Access -> +, then $BUNDLE) and restart the job." >&2
  fi
  print_build_result true "$src" "$sha"
}

case "$CMD" in
  build) cmd_build ;;
  check) cmd_check ;;
  *) usage ;;
esac
