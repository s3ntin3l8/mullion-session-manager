// Shims for scripts/macos-app-wrapper.sh on a Linux runner (issue #3784):
// codesign does not exist there, and the tests must never depend on whether
// the machine running them has one.
//
// The codesign shim models what the tests need from a signature: `--sign`
// records the SHA-256 of the bundle's executable inside the bundle (where the
// real one writes Contents/_CodeSignature), and `--verify` fails when that
// executable no longer matches it, or there is no signature at all. Every call
// is appended to codesign.log beside the shim, and CODESIGN_TEST_FAIL=1 makes
// every call fail, the way a host without a usable codesign does.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

export function writeCodesignShim(binDir: string): void {
  const p = path.join(binDir, "codesign");
  fs.writeFileSync(
    p,
    `#!/usr/bin/env bash
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
echo "$*" >> "$DIR/codesign.log"
[ -z "\${CODESIGN_TEST_FAIL:-}" ] || exit 1
for last in "$@"; do BUNDLE="$last"; done
EXE="$BUNDLE/Contents/MacOS/mullion-node"
SIG="$BUNDLE/Contents/_CodeSignature/CodeResources"
case "$1" in
  --force)
    [ -f "$EXE" ] || exit 1
    mkdir -p "$(dirname "$SIG")"
    sha256sum "$EXE" | cut -d' ' -f1 > "$SIG"
    ;;
  --verify)
    [ -f "$EXE" ] && [ -f "$SIG" ] || exit 1
    [ "$(sha256sum "$EXE" | cut -d' ' -f1)" = "$(cat "$SIG")" ] || exit 1
    ;;
esac
exit 0
`,
  );
  fs.chmodSync(p, 0o755);
}

/** An `otool` shim whose `-L` lists the given install names, as the real one
 * does: the binary's own path first, then one indented line per dependency. */
export function writeOtoolShim(binDir: string, deps: string[]): void {
  const p = path.join(binDir, "otool");
  const lines = deps.map((d) => `\t${d} (compatibility version 1.0.0, current version 1.0.0)`);
  fs.writeFileSync(p, `#!/bin/sh\necho "$2:"\ncat <<'EOF'\n${lines.join("\n")}\nEOF\n`);
  fs.chmodSync(p, 0o755);
}

/** A "node" that answers --version but cannot start once it is copied into
 * the app bundle, the way a dyld "Library not loaded" failure behaves. */
export function brokenWhenBundledNode(version: string): string {
  return `#!/bin/sh\ncase "$0" in\n  *"Mullion Server.app"*) echo "dyld: Library not loaded: @rpath/libnode.147.dylib" >&2; exit 134 ;;\nesac\necho v${version}\n`;
}

export function readCodesignLog(binDir: string): string[] {
  const p = path.join(binDir, "codesign.log");
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean);
}

export function sha256File(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export const WRAPPER_DIR = "Mullion Server.app";
export const WRAPPER_EXE = path.join(WRAPPER_DIR, "Contents", "MacOS", "mullion-node");
