import { availableParallelism } from "node:os";
import { defineConfig, configDefaults } from "vitest/config";
import { coverageConfig, maxWorkers, reporters, worktreeExcludes } from "./vitest.shared.js";

export default defineConfig({
  test: {
    globals: true,
    setupFiles: [
      // First: it must be in place before anything builds an app (#4275).
      "./test/helpers/shared-validators.ts",
      "./test/setup.ts",
      "./test/helpers/default-host-protocol.ts",
    ],
    // Tripwire (issues #1602, #1649): fails the run if it changed the
    // checkout's own .git/config.
    globalSetup: ["./test/global-setup.ts"],
    // `frontend/` is its own npm workspace with its own vitest.config.ts
    // (run via `cd frontend && npm run test`, see README.md's Commands
    // section) — without this, Vitest's default broad `**/*.test.*` include
    // pattern also swept up frontend/src/*.test.ts(x) from here, running
    // them a second time against this root config/node_modules instead of
    // frontend's. That happened to stay silently harmless while every
    // frontend test file was pure-logic (no jsdom needed), but a
    // jsdom-requiring frontend component test fails outright from here
    // since jsdom is only installed in frontend/node_modules, not root.
    //
    // The `.wt/`, `.claude/worktrees/`, and `.mullion-worktrees/` entries
    // (worktreeExcludes, see vitest.shared.ts for why each exists) exclude
    // full separate checkouts of this repo from being swept up the same
    // way — each hits the exact same frontend/jsdom failure mode above via
    // its own `frontend/` subtree.
    //
    // `test/e2e/` (issue #407) is a separate, opt-in suite with its own
    // vitest.e2e.config.ts (real Unix sockets, a real spawned CLI process, a
    // real Playwright Chromium) — it must NOT run as part of the default
    // `make test`/`npm test` gate, which every other file in this repo
    // assumes stays fast and dependency-free. Run it explicitly via
    // `make test-e2e` instead.
    exclude: [...configDefaults.exclude, "frontend/**", ...worktreeExcludes, "test/e2e/**"],
    coverage: coverageConfig,
    reporters,
    // The Linux CI shards use every core. Vitest's default leaves one free, but
    // these tests wait a lot (timers, child processes): on a 4-core runner, 4
    // workers took 7.5-8.5% less time than 3 on each of the four shards, and 5
    // were no faster than 4. Not on Windows: that job spawns real terminals,
    // which fail under load. VITEST_MAX_WORKERS still overrides this.
    maxWorkers:
      process.env.CI && process.platform === "linux" ? availableParallelism() : maxWorkers,
    // Most tests here call buildApp(), which stands up a full Fastify
    // instance (db migrations, PtyManager, hooks.sock). Under
    // `test-shards: 2` on a CI runner (~90 files/shard, 51s of import alone
    // observed in one run) that routinely brushes the 5000ms default — and
    // a timeout mid-test leaks the app's hooks.sock, cascading into
    // SocketAlreadyListeningError for every later buildApp() in the same
    // file (issue #525's failure mode; see also the per-block containment
    // in projects.test.ts's "webhook registration" describe).
    //
    // Deliberately global, not per-file (e.g. `test.setTimeout(20_000)`
    // scoped to just the buildApp()-heavy route-test files): buildApp() is
    // called across many files here, not just projects.test.ts, so scoping
    // this per-file would just relocate the same trigger elsewhere. The
    // tradeoff is a genuinely hung (not just slow) test now takes 20s
    // instead of 5s to surface per shard — acceptable against how common
    // buildApp() is in this suite.
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
