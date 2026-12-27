#!/usr/bin/env node
// Prepends a "Download" block to a GitHub release's notes (issue #2257): the
// desktop Helper's stable installers and the headless one-liners. Run by
// .github/workflows/release-please.yml's publish-tarball job:
//
//   node scripts/release-download-notes.mjs <notes-file>
//
// rewrites <notes-file> in place. The block sits between two HTML-comment
// markers and is replaced, not stacked, so a re-run of the job is a no-op.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const START = "<!-- mullion-download:start -->";
export const END = "<!-- mullion-download:end -->";

// The helper's stable installer names; frontend/src/hostPairing.ts is their
// source of truth (a rename touches it, this file and both READMEs).
const HELPER = "https://github.com/s3ntin3l8/mullion-helper/releases/latest/download";
const MULLION = "https://github.com/s3ntin3l8/mullion-session-manager/releases/latest/download";

export const DOWNLOAD_BLOCK = [
  START,
  "## Download",
  "",
  "**Desktop (macOS, Windows)**: install the Mullion desktop app — it connects this computer to Mullion, shows its status in the tray, and runs the optional SSH bridge — then pair it from Settings → Hosts → Add host.",
  "",
  `- macOS (Apple silicon): [mullion-arm64.dmg](${HELPER}/mullion-arm64.dmg)`,
  `- Windows (x64): [mullion-setup-x64.exe](${HELPER}/mullion-setup-x64.exe)`,
  "",
  "The installers are not code-signed yet, so macOS Gatekeeper and Windows SmartScreen warn on first launch.",
  "",
  "**Headless / servers** (Linux, or a Mac or PC without the tray):",
  "",
  "```sh",
  `curl -fsSL -o mullion-install.sh ${MULLION}/mullion-install.sh`,
  "sh mullion-install.sh --role agent ~/opt/mullion",
  "```",
  "",
  "```powershell",
  `& ([scriptblock]::Create((irm ${MULLION}/mullion-install.ps1))) -PrimaryUrl https://mullion.example.com`,
  "```",
  "",
  "Settings → Hosts → Add host prints both commands with a one-time pairing code filled in. See [deploy/README.md](https://github.com/s3ntin3l8/mullion-session-manager/blob/main/deploy/README.md).",
  END,
].join("\n");

/** The notes with the download block first; an earlier copy of it is replaced. */
export function withDownloadBlock(notes) {
  let rest = notes;
  const start = rest.indexOf(START);
  const end = rest.indexOf(END);
  if (start !== -1 && end > start) {
    rest = rest.slice(0, start) + rest.slice(end + END.length);
  }
  rest = rest.trim();
  return rest ? `${DOWNLOAD_BLOCK}\n\n${rest}\n` : `${DOWNLOAD_BLOCK}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: release-download-notes.mjs <notes-file>");
    process.exit(2);
  }
  writeFileSync(file, withDownloadBlock(readFileSync(file, "utf8")));
}
