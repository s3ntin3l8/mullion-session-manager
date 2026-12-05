// The Dock-free fixtures of the dock suites: plain data and builders that
// need no <Dock> mount. dockMonitorHarness.tsx re-exports them; a suite that
// only wants a fixture can import this file and skip the Dock tree.
import { makeProject, makeSession } from "./fixtures.js";
import type { GitBranchesResult, Session } from "../api/index.js";

export const PROJECT = makeProject({ id: 1, name: "mullion", cwd: "/home/x/mullion" });

// What a dock control launched from the row sends: kind + the control it ran (#2494).
export const DEV_LAUNCH = { kind: "dock", dockControlId: "dev" } as const;

/** A discovered Docker Compose service control (issue #73). */
export function dockerControl(overrides: Record<string, unknown> = {}) {
  return {
    id: "docker:sanctuary:web",
    title: "web",
    command:
      "docker compose -p 'sanctuary' --project-directory '/x/sanctuary' logs -f --tail=200 'web'",
    source: "docker",
    docker: {
      composeProject: "sanctuary",
      service: "web",
      containerName: "sanctuary-web",
      state: "running",
      status: "Up 6 days",
      imageRef: "ghcr.io/s3ntin3l8/sanctuary:edge",
      imageId: "sha256:current",
      // Issue #1243 — split from a single `buildOnly` boolean. This
      // factory is `Record<string, unknown>`-typed, so a missed field
      // here would NOT be a compile error — update it deliberately.
      buildable: false,
      pullable: true,
    },
    ...overrides,
  };
}

// Column widths around Dock.tsx's `stackedThresholdPx`/`twoPaneThresholdPx`,
// derived from the same defaults: DEFAULT_RAIL_WIDTH 280 + RAIL_DIVIDER_WIDTH_PX
// 6 + `dockMonitorMinWidthPx(14, 4)` (364, pinned by dockHelpers.test.ts),
// plus PANE_DIVIDER_WIDTH_PX 6 for two panes (#1244). One pane's floor:
// 280 + 6 + 364 = 650. Two panes' floor: 280 + 6 + 364*2 + 6 = 1020.
export const STACKED_WIDTH = 500; // below 650 — rail flips to stacked mode too
export const ONE_PANE_WIDTH = 800; // between 650 and 1020 — one pane fits
export const TWO_PANE_WIDTH = 1100; // above 1020 — both panes fit

// The worktree selector's fixtures: only the main checkout, or main plus one
// `.mullion-worktrees/feature-x` worktree.
export const MAIN_WORKTREE: GitBranchesResult = {
  branches: [{ name: "main", isCurrent: true }],
  worktrees: [{ path: "/home/x/mullion", branch: "main", isMain: true }],
  remoteBranches: [],
};

export const MULTI_WORKTREE: GitBranchesResult = {
  branches: [
    { name: "main", isCurrent: false },
    { name: "feature-x", isCurrent: true },
  ],
  worktrees: [
    { path: "/home/x/mullion", branch: "main", isMain: true },
    { path: "/home/x/mullion/.mullion-worktrees/feature-x", branch: "feature-x", isMain: false },
  ],
  remoteBranches: [],
};

/** The "dev" control's running dock session (id 99) at the main checkout. */
export function makeRunningDockSession(overrides: Partial<Session> = {}): Session {
  return makeSession({
    id: 99,
    command: "npm run dev",
    cwd: "/home/x/mullion",
    kind: "dock",
    activity: "idle",
    lastActivityAt: null,
    sessionStatus: "idle",
    sessionStatusSeverity: "dormant",
    ...overrides,
  });
}
