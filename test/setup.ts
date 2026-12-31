import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeEach, vi } from "vitest";
import { resetLateFindingsCaches } from "../src/services/task-late-findings-cache.js";
import { resetHostWarnThrottle } from "../src/services/host-warn-throttle.js";
import { resetLegacyHostDeprecationNotices } from "../src/services/legacy-host-deprecation.js";
import { schema } from "../src/plugins/env.js";
import { reapDtachMasters } from "./helpers/reap-dtach.js";
import { SESSION_RUNTIME_ENV_KEYS } from "./helpers/session-runtime-env.js";
import { scrubGitHookEnv } from "./helpers/git-hook-env.js";

// Task Master's continuation nudge (task-nudge.ts) types a message into a live
// worker before a no-commits gate failure. The reconciler suites exercise those
// failure paths and expect the task to fail, so the nudge is off by default;
// task-nudge.test.ts opts back in with vi.unmock.
vi.mock("../src/services/task-nudge.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  nudgeInsteadOfFailing: async () => false,
}));

// Auto-claim pacing reads this machine's real load (#4159), which would leave
// tasks unclaimed in any suite run on a busy host. No reading means no limit;
// task-watcher-pacing.test.ts opts back in with vi.unmock.
vi.mock("../src/services/task-claim-pacing-load.js", () => ({
  primaryLoad: () => null,
}));

// In a container the load is read from the CPU counters instead of
// os.loadavg() (#4563). Pinned off, so a suite reads the same wherever it runs.
vi.mock("../src/services/host-container.js", () => ({
  inLinuxContainer: () => false,
}));

// GET /api/hosts reads the published CLI versions from the npm registry in the
// background (#4883). Pinned to unknown, so a suite's stubbed fetch never sees
// those calls; cli-latest-versions.test.ts opts back in with vi.unmock.
vi.mock("../src/services/cli-latest-versions.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  latestCliVersions: () => ({}),
}));

// Give every test file an isolated SQLite database so parallel workers never
// contend on the default ./data/app.db file. Tests that need specific values
// (e.g. the env defaults test) override or delete these before building the app.
const tmpDb = path.join(
  os.tmpdir(),
  `vitest-${process.pid}-${crypto.randomBytes(4).toString("hex")}.db`,
);
const tmpSessionsDir = path.join(
  os.tmpdir(),
  `vitest-sessions-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
);
// The browser pool's data dir (cookie jars, endpoint indexes, downloads).
// BrowserManager keys a project's files by its id and sweeps them on launch
// and close, and every file's database starts its ids at 1, so suites sharing
// the ./data/browsers default deleted each other's downloads. Created on
// demand by BrowserManager; global-setup.ts fails the run if a suite reaches
// the real one anyway.
const tmpBrowserDataDir = path.join(
  os.tmpdir(),
  `vitest-browsers-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
);
// Deliberately never created. root.test.ts and staticPlugin's own tests
// assume the frontend isn't built — pointing this at a real path would make
// that assumption (and so the tests) depend on whether *this specific
// machine* happens to have run `npm run build` under frontend/, which is
// exactly the flakiness SESSIONS_DIR isolation above already avoids for the
// sessions dir.
const tmpFrontendDist = path.join(
  os.tmpdir(),
  `vitest-frontend-dist-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
);

// Forced (not just defaulted) regardless of what the invoking shell already
// has, since env.ts's loadDotenvOverrides() only skips .env loading when
// this is exactly "test" — Vitest itself only sets NODE_ENV=test when it's
// unset, so a dev shell exporting NODE_ENV=production/development (e.g. to
// run a local prod-like server) would otherwise leak through, both
// mismatching what tests assert (see server-info.test.ts) and silently
// re-enabling .env loading for the whole suite.
process.env.NODE_ENV = "test";

// Commit identity for every git child the suite spawns (fixture repos and the
// src code under test alike — gitEnv() copies process.env). Fixtures used to
// `git config user.*` instead; a stray one of those ran against the real
// checkout's .git/config and authored ~79 commits as "Test" (issue #1649).
// Env identity never touches any config file, so it can't leak into one.
process.env.GIT_AUTHOR_NAME = "Test";
process.env.GIT_AUTHOR_EMAIL = "test@example.com";
process.env.GIT_COMMITTER_NAME = "Test";
process.env.GIT_COMMITTER_EMAIL = "test@example.com";
process.env.DATABASE_URL = `file:${tmpDb}`;
// Same reasoning as DATABASE_URL above: ptyPlugin constructs a PtyManager on
// every buildApp() call (even in tests that have nothing to do with
// terminals), which mkdirSync's this directory — isolate it so test runs
// don't leave a stray data/sessions/ under the repo root.
process.env.SESSIONS_DIR = tmpSessionsDir;
process.env.FRONTEND_DIST = tmpFrontendDist;
process.env.BROWSER_DATA_DIR = tmpBrowserDataDir;
// Off by default in tests (schema default is 30s = on) — issue #246's
// heartbeat poller pings every remote host row in whichever app.db happens
// to be open, using the real global `fetch`. A test that builds a primary
// app, creates an "unreachable" host (a common fixture — see
// test/routes/projects.test.ts's many `baseUrl: "http://127.0.0.1:1"`
// hosts), and is slow to close it (or simply outlives 30s of wall-clock
// suite time before doing so) would otherwise leave this timer ticking in
// the background — and if any *later*, unrelated test in the same run
// swaps globalThis.fetch for its own vi.fn() mock, that stray ping lands
// there, incrementing its call count and breaking an
// expect(fetchMock).not.toHaveBeenCalled()-style assertion with no
// connection to what that test is actually about. A file that specifically
// exercises this poller (test/plugins/host-heartbeat.test.ts,
// test/routes/hosts.test.ts) already sets this explicitly for its own
// scope, same as every other var here.
process.env.HOST_HEARTBEAT_INTERVAL_SECONDS = "0";
// On by default in tests (schema default is false) — src/app.ts's boot
// invariant (issue #603) refuses to start the primary role with no
// in-process auth AND no MULLION_TRUST_GATEWAY acknowledgement. The vast
// majority of this suite's ~75 buildApp() call sites build a plain app with
// neither MULLION_AUTH_TOKEN nor this flag set, because they're testing
// something else entirely — forcing this on here is the same "the harness
// trusts itself" posture as HOST_HEARTBEAT_INTERVAL_SECONDS above, not an
// attempt to test the invariant itself. test/plugins/auth.test.ts's own
// "MULLION_TRUST_GATEWAY boot invariant" describe block explicitly deletes
// this to exercise the real default.
process.env.MULLION_TRUST_GATEWAY = "true";

// Give every OTHER config var from the schema a clean (unset) starting
// value too, once per test file, before that file's own beforeAll/beforeEach/
// it code runs — @fastify/env's env:true always merges process.env over the
// schema defaults (see env.ts), so whichever Mullion-specific vars a
// developer's shell happens to export (PORT, DB_ENCRYPTION_KEY, MULLION_HOME,
// GITHUB_OAUTH_CLIENT_ID, ...) would otherwise leak into app.config and break
// any test asserting a default. Deleting them one by one, only in whichever
// specific test happened to fail on a given machine, doesn't scale — the
// next inherited var just breaks a different test the same way. A file's own
// explicit process.env.X assignment (in a beforeAll, an it, etc.) still wins
// for the rest of that file's run, same as today, since this only runs once,
// before any of that.
const PRESERVED_VARS = new Set([
  "NODE_ENV",
  "DATABASE_URL",
  "SESSIONS_DIR",
  "FRONTEND_DIST",
  "BROWSER_DATA_DIR",
  "HOST_HEARTBEAT_INTERVAL_SECONDS",
  "MULLION_TRUST_GATEWAY",
]);
for (const key of Object.keys(schema.properties)) {
  if (!PRESERVED_VARS.has(key)) delete process.env[key];
}
// An empty DEVICE_ADB_PATH means "Android not configured" (#3436); suites that
// enable the device panel expect the Android kinds, and spawn is always mocked.
process.env.DEVICE_ADB_PATH = "/usr/bin/adb";
// The default port, 5037, is where a developer's real adb server listens: a test would
// pair and connect through it. Nothing listens on port 1, so those calls are refused.
process.env.DEVICE_ADB_SERVER_PORT = "1";
// Android SDK detection reads the real home dir (~/Android/Sdk, ~/Library/
// Android/sdk): off by default so a developer's own SDK never decides a test.
// ANDROID_HOME/ANDROID_SDK_ROOT are schema keys, so the loop above removed them.
process.env.DEVICE_ANDROID_AUTODETECT = "false";
// ...and the per-session injections that are NOT schema keys (the hook
// socket/token, MULLION_SESSION_ID, MULLION_WORKTREES_IN_DOT_WT, ...). A suite
// run from inside a Mullion-hosted session inherits all of them, and a test
// asserting "no .wt convention" would otherwise fail only there (issue #2112).
// The list lives in a helper with no src/ imports: a src module that captures
// a spawn binding at load (e.g. shell-spawn.ts) would bind the real
// child_process before a test's own vi.mock can apply, which lets real spawns
// through.
for (const key of SESSION_RUNTIME_ENV_KEYS) {
  delete process.env[key];
}

// Agent-owned config-root overrides — not Mullion's own schema vars above, but
// read live by agent-rules.ts / skills.ts / the claude-code and opencode hook
// adapters (issue #470). A developer's or CI runner's ambient XDG_CONFIG_HOME
// (GitHub Actions runners set this) or CLAUDE_CONFIG_DIR would otherwise
// silently redirect every global-scope path assertion in those suites away
// from the test's own fake HOME. CODEX_HOME is deliberately NOT included
// here: agent-rules.test.ts already deletes/restores it per-test, and other
// suites set it intentionally within their own scope.
// MINIMAX_DATA_DIR / MAVIS_DATA_DIR relocate mcode's data dir, and with it the
// sign-in the MiniMax plan reader takes its token from (#3726).
for (const key of [
  "XDG_CONFIG_HOME",
  "CLAUDE_CONFIG_DIR",
  "GROK_HOME",
  "CLAUDE_CODE_PLUGIN_CACHE_DIR",
  "MINIMAX_DATA_DIR",
  "MAVIS_DATA_DIR",
]) {
  delete process.env[key];
}

// A throwaway HOME for every test file. os.homedir() honours $HOME, and a
// lot of src/ derives real, writable paths from it: ~/.claude, ~/.codex,
// ~/.config/opencode, ~/.gemini, ~/.minimax and ~/.mullion/bundle-sync.json.
// A test that drives a hook adapter without faking HOME itself used to run
// that adapter's managedInstall against the developer's REAL config — with
// injectMullionBundle off, that is removeBundleContentForCli wiping the
// globally-synced Mullion skills for Claude Code and opencode (issue #1944).
// Suites that need a specific HOME still assign process.env.HOME in their own
// beforeEach and restore the value captured here, which is the throwaway one.
//
// The opt-in e2e project (vitest.e2e.config.ts) sets MULLION_TEST_REAL_HOME: it
// drives real tools — Playwright's chromium under ~/.cache/ms-playwright, the
// real agy/codex CLIs logged in under their own home dirs — that only work
// against the real HOME, and it runs as its own CI job rather than in the
// pre-push gate.
if (!process.env.MULLION_TEST_REAL_HOME) {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), `vitest-home-${process.pid}-`));
  process.env.HOME = tmpHome;
  // os.homedir() reads USERPROFILE rather than HOME on Windows.
  process.env.USERPROFILE = tmpHome;
  afterAll(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });
}

// The git hook env the pre-push stage runs this suite under. In a linked
// worktree git exports GIT_DIR=<repo>/.git/worktrees/<name> to the hook, so
// any git child that copies process.env (instead of gitEnv()) runs its
// fixture's `git add` / `git config` against the real checkout: a pre-push
// run left a worktree's index holding only a fixture's a.txt (every real file
// staged as deleted, which then overflowed check-patch-coverage's diff buffer)
// and flipped the shared config to core.bare = true. gitEnv() strips these
// per call; stripping them here too closes the gap for any spawn that misses
// it. Tests that need a leaked GIT_DIR set it themselves, after this runs.
scrubGitHookEnv();

afterAll(() => {
  reapDtachMasters(tmpSessionsDir);
  fs.rmSync(tmpDb, { force: true });
  fs.rmSync(`${tmpDb}-wal`, { force: true });
  fs.rmSync(`${tmpDb}-shm`, { force: true });
  fs.rmSync(`${tmpDb}-journal`, { force: true });
  fs.rmSync(tmpSessionsDir, { recursive: true, force: true });
  fs.rmSync(tmpBrowserDataDir, { recursive: true, force: true });
});

// No test reaches GitHub over the network. Many suites mock only part of a
// GitHub module and let the rest pass through, so src/ code went out to
// api.github.com with a fake token: one reconciler file made ~490 requests per
// run, and on a loaded host those round trips pushed tests past their 20 s
// timeout and failed the pre-push gate on diffs that never touched them. The
// 401 the real API gave a fake token is answered here instead, so the code
// under test sees the same response; github.com (the OAuth device flow) and
// raw.githubusercontent.com (hermes-review's raw file reads) get it too. A
// suite that stubs fetch itself replaces this, and restoring its stub puts
// this back. MULLION_TEST_ALLOW_GITHUB_NETWORK=1 opts a run out, for a suite
// that genuinely talks to GitHub. Interceptions are not logged: a partially
// mocked suite would print hundreds of lines per run.
//
// The npm registry (#4883) and MiniMax's plan hosts are always offline, with no
// opt-out (#3726): the
// rate-limit park asks them for a Token Plan reset with mcode's sign-in. The
// throwaway HOME below (and the MINIMAX_DATA_DIR/MAVIS_DATA_DIR cleanup above)
// keep the default reader off a developer's real ~/.minimax; this keeps any
// token that does get read (MULLION_TEST_REAL_HOME, a suite's fake sign-in)
// from leaving the machine.
const OFFLINE_GITHUB_HOSTS = new Set(["api.github.com", "github.com", "raw.githubusercontent.com"]);
const OFFLINE_HOSTS = new Set(["platform.minimax.io", "www.minimaxi.com", "registry.npmjs.org"]);
const allowGitHubNetwork = Boolean(process.env.MULLION_TEST_ALLOW_GITHUB_NETWORK);
{
  const passThroughFetch = globalThis.fetch;
  globalThis.fetch = function offlineFetch(input, init) {
    // Not `instanceof Request`: a Request from the undici package is a
    // different class from Node's global one, and would slip through.
    const url = typeof input === "object" && "url" in input ? input.url : String(input);
    const host = URL.canParse(url) ? new URL(url).hostname : null;
    const offline =
      host !== null &&
      (OFFLINE_HOSTS.has(host) || (!allowGitHubNetwork && OFFLINE_GITHUB_HOSTS.has(host)));
    if (offline) {
      return Promise.resolve(
        new Response(JSON.stringify({ message: "Bad credentials", status: "401" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return passThroughFetch(input, init);
  } as typeof fetch;
}

// The unreachable-host warning throttle is module-scope state; start every
// test with it empty so no assertion depends on test order (#2753).
beforeEach(() => {
  resetHostWarnThrottle();
  resetLateFindingsCaches();
  // The once-per-process fleet-enrollment deprecation notice (#3476).
  resetLegacyHostDeprecationNotices();
});

// Tests in a file usually share its database, and an app acts on the live tasks in it:
// it dispatches the `ready` ones, recovers the `in_progress` ones, and reviews or merges
// the rest. A task an earlier test left there would then run through a later test's
// mocks, at a moment only timing decides. So it is parked when the test that made it ends.
// Tasks seeded in a beforeAll are left alone.
let lastTaskBefore = 0;

function onTestDb<T>(run: (db: Database.Database) => T): T | undefined {
  const file = (process.env.DATABASE_URL ?? "").replace(/^file:/, "");
  if (!path.isAbsolute(file) || !fs.existsSync(file)) return undefined;
  const db = new Database(file);
  try {
    const hasTasks = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'tasks'").get();
    return hasTasks ? run(db) : undefined;
  } finally {
    db.close();
  }
}

beforeEach(() => {
  lastTaskBefore =
    onTestDb((db) => db.prepare("SELECT max(id) FROM tasks").pluck().get() as number | null) ?? 0;
});

afterEach(() => {
  onTestDb((db) =>
    db
      .prepare(
        "UPDATE tasks SET status = 'failed', merge_requested_at = NULL WHERE id > ? AND (status IN ('ready', 'in_progress', 'reviewing') OR merge_requested_at IS NOT NULL)",
      )
      .run(lastTaskBefore),
  );
});
