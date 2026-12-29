import { defineConfig } from "vitest/config";
import { coverageConfig, maxWorkers, reporters } from "../vitest.shared.js";

// Frontend's unit-test setup. Started deliberately minimal (Phase 4d, pure
// logic modules only, e.g. reorder.ts) — the default environment stays
// "node" so those fast, DOM-free tests are unaffected. Component tests
// (issue #26 phase 5) opt into jsdom per-file via a `// @vitest-environment
// jsdom` docblock at the top of the file, rather than flipping this default
// and paying jsdom's setup cost for every test file. `setupFiles` registers
// jest-dom's matchers globally either way — harmless for non-DOM tests,
// since they never call a DOM-only matcher.
export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./src/testSetup.ts"],
    // Force NODE_ENV=test regardless of the invoking shell. Vitest only
    // defaults the worker's NODE_ENV to "test" when it's *unset* (it uses
    // `process.env.NODE_ENV || "test"`), so a dev shell exporting
    // NODE_ENV=production leaks through. React's CJS entry then loads its
    // production build, which doesn't export `act`, and @testing-library/react
    // v16 crashes with "React.act is not a function" on every render/cleanup
    // (issue #114). Set via `test.env` (not a setup-file assignment) so it
    // lands in the worker's process.env at spawn, before react is imported —
    // a setup file runs too late, after ESM import hoisting has already
    // loaded react. Mirrors the backend's test/setup.ts guard added in #82
    // for the same class of dev-shell env leakage.
    env: { NODE_ENV: "test" },
    // Node 22+'s own built-in `globalThis.localStorage` (gated behind
    // --localstorage-file, which we never pass) shadows the working
    // jsdom-provided one vitest's jsdom environment sets up per test file,
    // so any module that touches localStorage at import time (store.ts)
    // throws "Cannot read properties of undefined" instead of using
    // jsdom's implementation. Disabling Node's own copy for the worker
    // processes running tests removes the conflict; the built-in flavor
    // is otherwise irrelevant here; jsdom's is what code under test needs.
    execArgv: ["--no-experimental-webstorage"],
    // `npm run test:coverage` (CI's `test-frontend / lint-and-test`, via
    // ci-cd.yml's `test-script: "test:coverage"` + `coverage-fail-under`).
    // `json-summary` is non-negotiable: the reusable ci-node.yml workflow's
    // "Enforce coverage threshold" step reads
    // coverage/coverage-summary.json's `.total.lines.pct` and hard-fails
    // ("coverage-fail-under is set but coverage-summary.json was not
    // found") if that reporter is missing — same requirement as the
    // backend's own vitest.config.ts. `json` isn't required here (unlike
    // the backend, `test-frontend` doesn't shard, so there's no per-shard
    // coverage-final.json to merge) but is included anyway for parity and
    // in case sharding is added later. No `thresholds` block here,
    // deliberately: enforcement lives entirely in ci-cd.yml's
    // `coverage-fail-under`, same as the backend — an in-config threshold
    // would just be a second, independently-driftable failure mode.
    // (See ../vitest.shared.ts for the full rationale — shared with the
    // backend's own vitest.config.ts, which this object was byte-identical
    // to before being extracted.)
    coverage: coverageConfig,
    reporters,
    // Vitest replaces every imported .css with an empty module by default,
    // `?raw` included. styles/tokens.contrast.test.ts reads tokens.css as
    // text, so those files opt back in (sidebar-kit.css: the hover-actions
    // overlay contract in ui/sidebar/sidebar-kit.test.tsx; github-pr.css: the task
    // strip's menu staying unclipped, ui/sidebar/TaskStatusBlock.test.tsx;
    // left-rail.css: only the rail's middle region scrolls, LeftRail.test.tsx;
    // companion-views.css: the Dock view's touch-size rows,
    // right-sidebar/DockSidebarView.test.tsx; motion.css and index.css: the
    // shared press, overlay and material rules, styles/motion.test.ts;
    // launcher-projects.css: the Add project form keeps its content height,
    // launchers/LauncherProjects.test.tsx; tablet.css: the browser toolbars'
    // coarse touch floor, styles/tablet.browserToolbar.test.ts; dock.css and
    // empty-states.css: the Dock header's one row and the browser toolbar's
    // icon buttons, dock/DockHeaderAndRow.test.tsx; diff-view.css: the diff
    // gutter is user-select: none, session-row/FileChanges.test.tsx).
    // task-filter-bar.css: the words the short worker slots button keeps,
    // unified-board/TaskSlotsControl.test.tsx.
    // xterm.css: the default tab's title and close button,
    // styles/xterm.defaultTab.test.ts.
    css: {
      include: [
        /styles\/tokens\.css/,
        /styles\/modals\.css/,
        /styles\/sidebar-kit\.css/,
        /styles\/github-pr\.css/,
        /styles\/task-board\.css/,
        /styles\/session-launcher\.css/,
        /styles\/launcher-projects\.css/,
        /styles\/left-rail\.css/,
        /styles\/companion-views\.css/,
        /styles\/motion\.css/,
        /styles\/index\.css/,
        /styles\/terminal\.css/,
        /styles\/tablet\.css/,
        /styles\/dock\.css/,
        /styles\/empty-states\.css/,
        /styles\/diff-view\.css/,
        /styles\/task-filter-bar\.css/,
        /styles\/xterm\.css/,
      ],
    },
    maxWorkers,
  },
});
