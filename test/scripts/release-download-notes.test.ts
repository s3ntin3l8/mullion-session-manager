// scripts/release-download-notes.mjs prepends the Download block to a release's
// notes (issue #2257); the workflow runs it on every publish-tarball run, re-runs
// included, so it must replace its own block rather than stack a second one.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DOWNLOAD_BLOCK, START, withDownloadBlock } from "../../scripts/release-download-notes.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/release-download-notes.mjs", import.meta.url));
const NOTES = "## [0.3.74](https://example)\n\n### Features\n\n* a thing\n";

describe("release-download-notes", () => {
  it("links both stable helper installers and both headless one-liners", () => {
    for (const asset of [
      "mullion-helper/releases/latest/download/mullion-arm64.dmg",
      "mullion-helper/releases/latest/download/mullion-setup-x64.exe",
      "mullion-session-manager/releases/latest/download/mullion-install.sh",
      "mullion-session-manager/releases/latest/download/mullion-install.ps1",
    ]) {
      expect(DOWNLOAD_BLOCK).toContain(asset);
    }
    expect(DOWNLOAD_BLOCK).toMatch(/not code-signed/);
    expect(DOWNLOAD_BLOCK).toContain("Mullion desktop app");
    expect(DOWNLOAD_BLOCK).not.toContain("mullion-helper-");
    expect(DOWNLOAD_BLOCK).not.toContain("Mullion Helper");
  });

  it("prepends the block once, however often it runs", () => {
    const once = withDownloadBlock(NOTES);
    expect(once).toBe(`${DOWNLOAD_BLOCK}\n\n${NOTES}`);
    expect(withDownloadBlock(withDownloadBlock(once))).toBe(once);
    expect(withDownloadBlock("")).toBe(`${DOWNLOAD_BLOCK}\n`);
  });

  it("rewrites the notes file in place", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "notes-")), "notes.md");
    fs.writeFileSync(file, NOTES);
    execFileSync(process.execPath, [SCRIPT, file]);
    execFileSync(process.execPath, [SCRIPT, file]);
    const out = fs.readFileSync(file, "utf8");
    expect(out.split(START)).toHaveLength(2);
    expect(out.endsWith(NOTES)).toBe(true);
    fs.rmSync(path.dirname(file), { recursive: true });
  });
});
