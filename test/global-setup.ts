// Tripwire for issues #1602 and #1649: a test that runs `git init` /
// `git config` against the real checkout (e.g. via a GIT_DIR leaked from the
// pre-push hook) silently rewrote its .git/config — `core.bare = true`, then
// `user.name = Test`. Snapshot the identity/core keys before the run and fail
// it if they differ afterwards, so the leak surfaces the moment it happens
// instead of weeks of mis-authored commits later. The git index gets the same
// check (a leaked GIT_DIR once emptied a worktree's index on pre-push). Logic
// and known limits:
// test/helpers/checkout-config.ts.
import fs from "node:fs";
import path from "node:path";
import {
  assertConfigUnchanged,
  assertIndexIntact,
  resolveConfigPath,
  snapshotConfig,
  snapshotIndex,
  type IndexSnapshot,
} from "./helpers/checkout-config.js";
import {
  createSuiteTmpDir,
  removeSuiteTmpDir,
  sweepStaleSuiteTmpDirs,
} from "./helpers/suite-tmpdir.js";
import {
  describeScopeLeaks,
  findLeakedDtachMasters,
  findLeakedScopes,
  installSystemdRunShim,
  readBlockedLaunches,
  type ScopeGuard,
} from "./helpers/scope-guard.js";

const ROOT = path.resolve(__dirname, "..");
const REAL_DATA_DIR = path.join(ROOT, "data");
// The schema default of DATABASE_URL and SQLite's WAL sidecars.
const REAL_DB_FILES = ["app.db", "app.db-wal", "app.db-shm"];
// The schema default of BROWSER_DATA_DIR. test/setup.ts gives every file its
// own; a suite that reaches this one shares it with every other suite, and
// BrowserManager sweeps a project's downloads there by id on launch and close.
const REAL_BROWSER_DATA_DIR = path.join(REAL_DATA_DIR, "browsers");

function snapshotPaths(dir: string, paths: string[]): string[] {
  return paths
    .flatMap((p) => {
      const st = fs.lstatSync(path.join(dir, p), { throwIfNoEntry: false });
      return st ? [`${p} (${st.size}b, mtime ${st.mtimeMs})`] : [];
    })
    .sort();
}

/**
 * `dir` itself and every path under it with its size and mtime, sorted, so a
 * file rewritten in place shows up too; a missing dir lists nothing.
 */
function listTree(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return snapshotPaths(dir, [".", ...(fs.readdirSync(dir, { recursive: true }) as string[])]);
}

let configPath: string | null = null;
let before = "";
let indexBefore: IndexSnapshot | null = null;
let browserDataBefore: string[] = [];
let databaseBefore: string[] = [];
let suiteTmpDir: string | null = null;
let scopeGuard: ScopeGuard | null = null;
let origPath: string | undefined;
let origTmpDir: string | undefined;
let origTemp: string | undefined;
let origTmp: string | undefined;

export function setup(): void {
  configPath = resolveConfigPath(ROOT);
  if (configPath) before = snapshotConfig(configPath);
  indexBefore = snapshotIndex(ROOT);
  browserDataBefore = listTree(REAL_BROWSER_DATA_DIR);
  databaseBefore = snapshotPaths(REAL_DATA_DIR, REAL_DB_FILES);

  // Snapshot caller process environment so teardown() can cleanly restore it
  origTmpDir = process.env.TMPDIR;
  origTemp = process.env.TEMP;
  origTmp = process.env.TMP;

  // Issue #1681 — Sandboxes all test runs using os.tmpdir() / process.env.TMPDIR
  // into a single suite-level temporary directory. Guarantees that even if tests
  // fail, throw, or timeout before their local afterEach/afterAll cleanup runs,
  // the entire run's temporary files are cleaned up in teardown().
  // Kept short (see helpers/suite-tmpdir.ts): a hosted session's long TMPDIR
  // would otherwise push every socket the suite binds past sun_path.
  // Reclaim dirs from earlier runs that died before their teardown.
  sweepStaleSuiteTmpDirs();
  suiteTmpDir = createSuiteTmpDir();
  process.env.TMPDIR = suiteTmpDir;
  process.env.TEMP = suiteTmpDir;
  process.env.TMP = suiteTmpDir;

  // Issue #2003 — no test may start a real systemd scope. Shadow systemd-run
  // for every worker (they inherit this env) and check the run afterwards.
  scopeGuard = installSystemdRunShim(suiteTmpDir);
  // The shim goes FIRST; the tail is deliberately the inherited PATH (#2439):
  // this is the one PATH every worker shares, and vitest itself, `git`,
  // `dtach` and the user's toolchain must stay reachable through it. Spawned
  // children that care which binary they run pin their own PATH instead
  // (helpers/pinned-path.ts).
  origPath = process.env.PATH;
  process.env.PATH = `${scopeGuard.binDir}${path.delimiter}${origPath ?? ""}`;
}

export function teardown(): void {
  try {
    // Run both checks and report everything: one leak usually does both.
    const errors: string[] = [];
    for (const check of [
      () => configPath && assertConfigUnchanged(configPath, before),
      () => assertIndexIntact(ROOT, indexBefore),
      () => {
        const after = snapshotPaths(REAL_DATA_DIR, REAL_DB_FILES);
        if (after.join("\n") === databaseBefore.join("\n")) return;
        const msg =
          `The run changed the real database at ${path.join(REAL_DATA_DIR, "app.db")} or its SQLite sidecars ` +
          `(before: ${databaseBefore.join(", ") || "none"}; after: ${after.join(", ") || "none"}). ` +
          "Check that suites keep the per-file DATABASE_URL from test/setup.ts. A dev server running " +
          "in this checkout writes there too: MULLION_TEST_ALLOW_REAL_DATABASE=1 makes this a warning.";
        if (process.env.MULLION_TEST_ALLOW_REAL_DATABASE) console.warn(msg);
        else throw new Error(msg);
      },
      () => {
        const after = listTree(REAL_BROWSER_DATA_DIR);
        if (after.join("\n") === browserDataBefore.join("\n")) return;
        const added = after.filter((p) => !browserDataBefore.includes(p));
        const removed = browserDataBefore.filter((p) => !after.includes(p));
        const msg =
          `The run changed the real ${REAL_BROWSER_DATA_DIR} (added: ${added.join(", ") || "none"}; ` +
          `removed: ${removed.join(", ") || "none"}). A suite ran on BROWSER_DATA_DIR's default ` +
          "(test/setup.ts gives each file its own; do not delete it). A dev server running in " +
          "this checkout writes there too: MULLION_TEST_ALLOW_REAL_BROWSER_DATA=1 makes this a warning.";
        if (process.env.MULLION_TEST_ALLOW_REAL_BROWSER_DATA) console.warn(msg);
        else throw new Error(msg);
      },
      () => {
        if (!scopeGuard || !suiteTmpDir) return;
        const msg = describeScopeLeaks(
          readBlockedLaunches(scopeGuard),
          findLeakedScopes(suiteTmpDir),
          // macOS has no scopes to list; the process table is the only record.
          process.platform === "darwin" ? findLeakedDtachMasters(suiteTmpDir) : [],
        );
        if (msg) throw new Error(msg);
      },
    ]) {
      try {
        check();
      } catch (err) {
        errors.push((err as Error).message);
      }
    }
    if (errors.length > 0) throw new Error(errors.join("\n\n"));
  } finally {
    if (origPath !== undefined) process.env.PATH = origPath;
    // Restore original temp environment variables
    if (origTmpDir !== undefined) process.env.TMPDIR = origTmpDir;
    else delete process.env.TMPDIR;
    if (origTemp !== undefined) process.env.TEMP = origTemp;
    else delete process.env.TEMP;
    if (origTmp !== undefined) process.env.TMP = origTmp;
    else delete process.env.TMP;

    if (suiteTmpDir) {
      removeSuiteTmpDir(suiteTmpDir);
    }
  }
}
