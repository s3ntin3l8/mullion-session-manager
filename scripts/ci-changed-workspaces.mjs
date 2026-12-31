#!/usr/bin/env node
// Which test suites can a pull request affect? (#4242)
//
// Reads the changed paths on stdin (NUL- or newline-separated) and prints
// `backend=…` and `frontend=…` for $GITHUB_OUTPUT. ci-cd.yml's `changes` job
// feeds it; the rules are described in docs/ci-cd.md.
//
// Every doubt answers "both": a suite run for nothing costs minutes, a suite
// skipped wrongly merges a broken change.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BOTH = { backend: true, frontend: true };
const BACKEND = { backend: true, frontend: false };
const FRONTEND = { backend: false, frontend: true };
const NEITHER = { backend: false, frontend: false };

// CI and agent config. Listed first so their Markdown is not read as
// documentation: the backend suite reads `.claude/` and `.agents/`.
const BOTH_DIRS = [".github/", ".claude/", ".agents/"];

// Files outside frontend/ that the frontend imports or tests against.
const SHARED_DIRS = ["src/shared/"];
const SHARED_FILES = new Set([
  "src/services/hook-adapters/shared.ts",
  // Imported by src/shared/task-priority.ts, so the board runs it.
  "src/services/issue-body-directives.ts",
  // Its terminal-grid reader is tested with jsdom in the frontend suite.
  "scripts/demo/geometry.mjs",
  "test/fixtures/loopback-hosts.json",
  "test/fixtures/queue-order.json",
]);

// Documentation the backend ships and its tests read.
const BACKEND_DOCS = new Set(["docs/agent-guide.md"]);

const BACKEND_DIRS = ["src/", "test/", "drizzle/", "deploy/", "scripts/"];

const under = (file, dirs) => dirs.some((dir) => file.startsWith(dir));

export function classifyFile(file) {
  if (under(file, BOTH_DIRS)) return BOTH;
  // The backend tests that read frontend/ run in `npm run lint` instead, which
  // CI never skips (`check:frontend-readers` in package.json).
  if (file.startsWith("frontend/")) return FRONTEND;
  if (under(file, SHARED_DIRS) || SHARED_FILES.has(file)) return BOTH;
  if (BACKEND_DOCS.has(file)) return BACKEND;
  if (under(file, BACKEND_DIRS)) return BACKEND;
  if (file.startsWith("docs/") || file.endsWith(".md")) return NEITHER;
  // Root config, lock files, vitest.shared.ts and anything not known above.
  return BOTH;
}

export function classify(files) {
  // No files means the list could not be read, not that nothing changed.
  if (files.length === 0) return { ...BOTH };
  const results = files.map(classifyFile);
  return {
    backend: results.some((r) => r.backend),
    frontend: results.some((r) => r.frontend),
  };
}

export function parseFileList(text) {
  return text.split(text.includes("\0") ? "\0" : "\n").filter(Boolean);
}

function main() {
  let result;
  try {
    result = classify(parseFileList(readFileSync(0, "utf8")));
  } catch (err) {
    console.error(`ci-changed-workspaces: running both suites: ${err.message}`);
    result = BOTH;
  }
  process.stdout.write(`backend=${result.backend}\nfrontend=${result.frontend}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
