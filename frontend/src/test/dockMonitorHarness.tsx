// The fake backend every <Dock>-mounting DockMonitor suite shares: the
// in-memory dock/docker route table, the per-project state those routes read
// (a test seeds it, e.g. `dockByProject[1] = [...]`), and the stand-in the
// suites mock TerminalPane with.
//
// Extracted from the former frontend/src/dock/DockMonitor.test.tsx, which
// grew past the file-size ceiling (scripts/max-file-lines.baseline.json) and
// was split along its describe blocks (issue #3699): DockMonitor.test.tsx,
// DockMonitor.docker.test.tsx, DockMonitor.worktree.test.tsx and
// DockMonitor.a11y.test.tsx. Living here rather than beside them keeps the
// shared preamble from being counted once per suite in the DockMonitor
// family's test volume (scripts/check-test-volume.mjs).
//
// The state is exported as live `let` bindings: `installDockHarness()`'s
// beforeEach reassigns them, and an importing suite reads the current value
// (`fetchMock`) or mutates it in place (`dockByProject[1] = ...`).
//
// This module imports no application module that renders a terminal, so a
// suite may import it before ../Dock.js — which is what lets its
// `vi.mock("../TerminalPane.js", ...)` factory call `mockTerminalPaneFactory`.
import { vi, beforeEach, afterEach } from "vitest";
import { jsonResponse } from "./jsonResponse.js";
import { makeProject } from "./fixtures.js";
import { mockFetch } from "./mockFetch.js";
import { resetStore } from "./resetStore.js";

// xterm.js's Terminal.open() reaches for browser APIs jsdom doesn't
// implement (e.g. matchMedia on the owner window) — TerminalPane itself is
// covered elsewhere; here we only need to know DockColumn decided to mount
// it (i.e. a monitor is "running"), not exercise the real terminal.
export function mockTerminalPaneFactory() {
  return {
    TerminalPane: ({
      params,
      inputAffordances,
    }: {
      params: { sessionId: number };
      inputAffordances?: boolean;
    }) => (
      <div
        data-testid="terminal-pane"
        data-session-id={params.sessionId}
        data-input-affordances={String(inputAffordances)}
      />
    ),
  };
}

export const PROJECT = makeProject({ id: 1, name: "mullion", cwd: "/home/x/mullion" });

export let dockByProject: Record<number, unknown> = {};
export let checkUpdateByProject: Record<number, unknown> = {};
export let updateByProject: Record<number, unknown> = {};
export let rebuildByProject: Record<number, unknown> = {};
export let serviceActionResult: { success: boolean } = { success: true };
export let stackActionByProject: Record<number, unknown> = {};
export let fetchMock: ReturnType<typeof vi.fn>;

// What a dock control launched from the row sends: kind + the control it ran (#2494).
export const DEV_LAUNCH = { kind: "dock", dockControlId: "dev" } as const;

/** Registers the fake backend's beforeEach/afterEach in the calling describe. */
export function installDockHarness(): void {
  beforeEach(() => {
    localStorage.clear();
    dockByProject = {};
    checkUpdateByProject = {};
    updateByProject = {};
    rebuildByProject = {};
    serviceActionResult = { success: true };
    stackActionByProject = {};
    ({ fetchMock } = mockFetch({
      "GET /api/projects/:id/github/prs": () => jsonResponse(204),
      "GET /api/projects/:id/dock": ({ params }) =>
        jsonResponse(200, dockByProject[Number(params.id)] ?? []),
      "GET /api/projects/:id/github": () => jsonResponse(204),
      "POST /api/projects/:id/docker/check-update": ({ params }) =>
        jsonResponse(200, checkUpdateByProject[Number(params.id)] ?? {}),
      "POST /api/projects/:id/docker/update": ({ params }) =>
        jsonResponse(201, updateByProject[Number(params.id)] ?? {}),
      "POST /api/projects/:id/docker/stack/rebuild": ({ params }) =>
        jsonResponse(201, rebuildByProject[Number(params.id)] ?? {}),
      "POST /api/projects/:id/docker/service/restart": () => jsonResponse(200, serviceActionResult),
      "POST /api/projects/:id/docker/service/stop": () => jsonResponse(200, serviceActionResult),
      "POST /api/projects/:id/docker/service/start": () => jsonResponse(200, serviceActionResult),
      "POST /api/projects/:id/docker/stack/restart": ({ params }) =>
        jsonResponse(201, stackActionByProject[Number(params.id)] ?? {}),
      "POST /api/projects/:id/docker/stack/apply": ({ params }) =>
        jsonResponse(201, stackActionByProject[Number(params.id)] ?? {}),
      "POST /api/projects/:id/docker/stack/stop": ({ params }) =>
        jsonResponse(201, stackActionByProject[Number(params.id)] ?? {}),
    }));
    vi.stubGlobal("fetch", fetchMock);
    // Dock master-detail rework — DockColumn's own `.dock-split--stacked`
    // ResizeObserver (Dock.tsx) doesn't exist in jsdom; same stub PaneTab.
    // test.tsx uses for its own narrow/tight observer. `observe`/
    // `disconnect` only need to not throw — no test here depends on the
    // stacked-layout flip itself, so the callback never needs to fire.
    vi.stubGlobal(
      "ResizeObserver",
      vi.fn(function () {
        return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
      }),
    );
    resetStore({ projects: [PROJECT], sessions: [] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });
}
