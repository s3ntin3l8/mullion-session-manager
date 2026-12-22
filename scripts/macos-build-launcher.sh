#!/usr/bin/env bash
# Rebuilds the committed "Mullion Server.app" launcher bundle (issue #4013).
#
#   deploy/macos/launcher.c                        the source
#   deploy/macos/Mullion Server.app/               the bundle built from it
#     Contents/MacOS/mullion-server                universal arm64 + x86_64
#     Contents/Info.plist                          static
#     Contents/Resources/mullion-server.icns       from scripts/assets/mullion-server.png
#   deploy/macos/launcher.cdhash                   the bundle's cdhash, one
#                                                  `<arch>=<hex>` line per slice
#
# *** RUNNING THIS CHANGES THE CDHASH, WHICH COSTS EVERY USER THEIR FULL DISK
# *** ACCESS GRANT. macOS ties a grant to the bundle's code hash, and a changed
# *** build that has run once is remembered as a denial: putting the original
# *** back does not undo it. Only run this when launcher.c itself has to change
# *** (a bug in it), never to "refresh" the bundle, and say so in the PR. The
# *** same source built with the same toolchain is byte-identical, so a rebuild
# *** that changes nothing leaves the committed files as they are.
#
# The bundle installed on a user's machine is this one, byte for byte
# (scripts/macos-app-wrapper.sh copies it and never signs or writes into it),
# so everything the signature seals, the executable, Info.plist and the icon,
# is made here, once, and committed.
#
# macOS only (cc, codesign, sips, iconutil).
#
# Usage: scripts/macos-build-launcher.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
OUT_DIR="$REPO_ROOT/deploy/macos"
SOURCE="$OUT_DIR/launcher.c"
BUNDLE="$OUT_DIR/Mullion Server.app"
EXEC_NAME="mullion-server"
ICON_NAME="mullion-server"
ICON_SOURCE="$SCRIPT_DIR/assets/$ICON_NAME.png"
CDHASH_FILE="$OUT_DIR/launcher.cdhash"

die() {
  echo "macos-build-launcher: $*" >&2
  exit 1
}

[ "$(uname -s)" = "Darwin" ] || die "macOS only"
for tool in cc codesign sips iconutil; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool not found"
done
[ -f "$SOURCE" ] || die "$SOURCE is missing"
[ -f "$ICON_SOURCE" ] || die "$ICON_SOURCE is missing"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
APP="$STAGE/Mullion Server.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

cc -O2 -arch arm64 -arch x86_64 -o "$APP/Contents/MacOS/$EXEC_NAME" "$SOURCE"
chmod 755 "$APP/Contents/MacOS/$EXEC_NAME"

ICONSET="$STAGE/$ICON_NAME.iconset"
mkdir -p "$ICONSET"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$ICON_SOURCE" --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
  sips -z "$((size * 2))" "$((size * 2))" "$ICON_SOURCE" --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/$ICON_NAME.icns"

cat >"$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Mullion Server</string>
  <key>CFBundleDisplayName</key>
  <string>Mullion Server</string>
  <key>CFBundleIdentifier</key>
  <string>com.mullion.server</string>
  <key>CFBundleExecutable</key>
  <string>$EXEC_NAME</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleShortVersionString</key>
  <string>1</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSUIElement</key>
  <true/>
  <key>CFBundleIconFile</key>
  <string>$ICON_NAME</string>
</dict>
</plist>
PLIST

codesign --force --sign - "$APP" >/dev/null 2>&1 || die "codesign could not sign the bundle"
codesign --verify --deep --strict "$APP" >/dev/null 2>&1 || die "codesign --verify rejected the bundle"

# One cdhash per architecture: a universal executable carries one code
# directory per slice, and `codesign -d` reports the host's.
hashes=""
for arch in arm64 x86_64; do
  hash="$(codesign -dvvv --arch "$arch" "$APP" 2>&1 | sed -n 's/^CDHash=//p' | head -n 1)"
  [ -n "$hash" ] || die "no CDHash for $arch"
  hashes="$hashes$arch=$hash # pragma: allowlist secret
"
done

rm -rf "$BUNDLE"
ditto "$APP" "$BUNDLE"
printf '%s' "$hashes" >"$CDHASH_FILE"

echo "Built $BUNDLE"
cat "$CDHASH_FILE"
if [ -z "$(git -C "$REPO_ROOT" status --porcelain -- deploy/macos 2>/dev/null)" ]; then
  echo "Unchanged: the cdhash is the committed one."
else
  echo "WARNING: deploy/macos changed, so the cdhash changed and every user loses their Full Disk Access grant." >&2
fi
