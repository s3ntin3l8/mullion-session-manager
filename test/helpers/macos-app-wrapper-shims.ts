// Shims for scripts/macos-app-wrapper.sh on a Linux runner (issues #3784, #4013):
// codesign and ditto do not exist there, and the tests must never depend on
// whether the machine running them has them.
//
// The shipped bundle is a fake one (writeShippedLauncher): a shell script
// launcher that execs $MULLION_REAL_NODE, because the real one is a Mach-O
// binary, plus a launcher.cdhash for it. The scripts under test are pointed at
// it with MULLION_LAUNCHER_DIR.
//
// The codesign shim models what the tests need from a signature: `--verify`
// fails when the bundle's executable no longer matches the SHA-256 sealed in
// Contents/_CodeSignature/CodeResources (or there is none), and `-dvvv`
// reports a CDHash that is the first 40 hex digits of that executable's
// SHA-256, the way the real one's changes with the code. `--force` (signing)
// is something the scripts must NEVER do to a bundle: the shim fails it, and
// every call is appended to codesign.log beside the shim.
// CODESIGN_TEST_FAIL=1 makes every call fail, the way a host without a usable
// codesign does. The ditto shim is `cp -R`.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const SHA =
  "sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum \"$1\" | cut -d' ' -f1; else shasum -a 256 \"$1\" | cut -d' ' -f1; fi; }";

export function writeCodesignShim(binDir: string): void {
  const p = path.join(binDir, "codesign");
  fs.writeFileSync(
    p,
    `#!/usr/bin/env bash
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
echo "$*" >> "$DIR/codesign.log"
[ -z "\${CODESIGN_TEST_FAIL:-}" ] || exit 1
${SHA}
for last in "$@"; do BUNDLE="$last"; done
EXE=""
for f in "$BUNDLE"/Contents/MacOS/*; do [ -f "$f" ] && EXE="$f"; done
SIG="$BUNDLE/Contents/_CodeSignature/CodeResources"
case "$1" in
  --force) exit 1 ;;
  --verify)
    [ -n "$EXE" ] && [ -f "$SIG" ] || exit 1
    [ "$(sha256 "$EXE")" = "$(cat "$SIG")" ] || exit 1
    ;;
  -dvvv)
    [ -n "$EXE" ] || exit 1
    echo "Executable=$EXE" >&2
    echo "CDHash=$(sha256 "$EXE" | cut -c1-40)" >&2
    ;;
esac
exit 0
`,
  );
  fs.chmodSync(p, 0o755);
}

/** A `ditto` shim: `ditto SRC DST` is `cp -R SRC DST`. */
export function writeDittoShim(binDir: string): void {
  const p = path.join(binDir, "ditto");
  fs.writeFileSync(
    p,
    `#!/bin/sh\necho "ditto $*" >> "$(dirname "$0")/ditto.log"\ncp -R "$1" "$2"\n`,
  );
  fs.chmodSync(p, 0o755);
}

export const WRAPPER_DIR = "Mullion Server.app";
export const WRAPPER_EXE = path.join(WRAPPER_DIR, "Contents", "MacOS", "mullion-server");
export const OLD_WRAPPER_EXE = path.join(WRAPPER_DIR, "Contents", "MacOS", "mullion-node");

export function sha256File(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** The shim's CDHash of an executable (what `-dvvv` reports for a bundle). */
export function fakeCdhash(exe: string): string {
  return sha256File(exe).slice(0, 40);
}

/** Seals a (fake) bundle the way the codesign shim verifies it. */
export function sealBundle(bundle: string): void {
  const macos = path.join(bundle, "Contents", "MacOS");
  const exe = path.join(macos, fs.readdirSync(macos)[0]);
  const sig = path.join(bundle, "Contents", "_CodeSignature", "CodeResources");
  fs.mkdirSync(path.dirname(sig), { recursive: true });
  fs.writeFileSync(sig, sha256File(exe));
}

/**
 * A fake shipped launcher under `dir` (what deploy/macos/ is in a release): the
 * bundle, sealed, and a launcher.cdhash with both architectures. `body`
 * differs between "versions" of the launcher.
 */
export function writeShippedLauncher(
  dir: string,
  body = 'exec "$MULLION_REAL_NODE" "$@"',
): { bundle: string; exe: string; cdhash: string } {
  const bundle = path.join(dir, WRAPPER_DIR);
  const exe = path.join(bundle, "Contents", "MacOS", "mullion-server");
  fs.rmSync(bundle, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bundle, "Contents", "Info.plist"), "<plist/>\n");
  sealBundle(bundle);
  const cdhash = fakeCdhash(exe);
  fs.writeFileSync(path.join(dir, "launcher.cdhash"), `arm64=${cdhash}\nx86_64=${cdhash}\n`);
  return { bundle, exe, cdhash };
}

export function readCodesignLog(binDir: string): string[] {
  const p = path.join(binDir, "codesign.log");
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean);
}
