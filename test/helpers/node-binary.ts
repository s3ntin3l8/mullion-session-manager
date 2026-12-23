// The install sandboxes need a real `node` file inside their bin dir (not a
// symlink: a symlinked binary resolves its sibling paths differently). The
// binary is ~150 MB, so it is copied once per test file and hard-linked into
// each sandbox. Never write to the placed file: every sandbox shares it.
// A test that must change it unlinks it and copies its own.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

let dir: string | undefined;

afterAll(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

export function placeNodeBinary(dest: string): void {
  if (!dir) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-binary-"));
    fs.copyFileSync(process.execPath, path.join(dir, "node"));
    fs.chmodSync(path.join(dir, "node"), 0o755);
  }
  fs.linkSync(path.join(dir, "node"), dest);
}
