// The fake backend every <Dock>-mounting dock suite shares (the DockMonitor
// suites, and those moved out of them in #3734: Dock.pinnedPane,
// DockProjectGroup.selection, DockStackHeader.dock, DockLogPane.dock,
// useDockProject.docker/.worktree and CustomSelect.dockWorktree): the
// in-memory dock/docker route table, the per-project state those routes read
// (a test seeds it, e.g. `dockByProject[1] = [...]`).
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
// It also carries the setup those suites used to repeat per file (#3734):
// renderDock, the docker control and kebab pickers, the two-running-rows
// and resize-capture setup of the pinned pane, and the worktree selector's
// fixtures and helpers. It imports ../Dock.js itself, so the TerminalPane
// stand-in lives in ./dockTerminalPaneMock.tsx, which a suite imports first.
import { vi, beforeEach, afterEach, expect } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { jsonResponse } from "./jsonResponse.js";
import { makeSession } from "./fixtures.js";
import { mockFetch } from "./mockFetch.js";
import { resetStore } from "./resetStore.js";
import { Dock } from "../Dock.js";
import { useDashboardStore } from "../store/index.js";
import { PROJECT } from "./dockFixtures.js";

export let dockByProject: Record<number, unknown> = {};
export let checkUpdateByProject: Record<number, unknown> = {};
export let updateByProject: Record<number, unknown> = {};
export let rebuildByProject: Record<number, unknown> = {};
export let serviceActionResult: { success: boolean } = { success: true };
export let stackActionByProject: Record<number, unknown> = {};
export let fetchMock: ReturnType<typeof vi.fn>;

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

/** Mounts the full <Dock> over the given workspace projects, with a userEvent instance. */
export function renderDock(projectIds: number[] = [1]) {
  const user = userEvent.setup();
  return {
    user,
    ...render(
      <Dock workspaceProjectIds={projectIds} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />,
    ),
  };
}

// Two DIFFERENT kebabs coexist for a single discovered service: the
// per-service one inside .dock-monitor-header (Restart/Stop/Start service,
// Check for update) and the per-compose-project one inside .dock-stack-header
// (Restart/Apply/Pull-or-Rebuild/Stop stack). A plain
// `document.querySelector(".dock-monitor .kebab-trigger-btn")` would silently
// grab whichever renders first, so every test picks the one it means.
export function serviceKebab(): HTMLElement {
  return document.querySelector(".dock-monitor-header .kebab-trigger-btn") as HTMLElement;
}
export function stackKebab(): HTMLElement {
  return document.querySelector(".dock-stack-header .kebab-trigger-btn") as HTMLElement;
}

/** Two dock.json controls ("dev", "worker"), both with a live stream already. */
export function twoRunningControls() {
  dockByProject[1] = [
    { id: "dev", title: "Dev server", command: "npm run dev" },
    { id: "worker", title: "Worker", command: "npm run worker" },
  ];
  return [
    makeSession({ id: 10, command: "npm run dev", kind: "dock", status: "active" }),
    makeSession({ id: 20, command: "npm run worker", kind: "dock", status: "active" }),
  ];
}

/**
 * Replaces installDockHarness's no-op ResizeObserver stub (in the calling
 * describe's own beforeEach, which runs after the outer one) with one that
 * captures every observer's callback, and returns `resizeTo(width)`, which
 * fires them with a synthetic contentRect width — jsdom never resizes
 * anything, so this stands in for a layout engine reporting a new width.
 */
export function installResizeCapture(): (width: number) => void {
  type Cb = (entries: Array<{ contentRect: { width: number } }>) => void;
  let callbacks: Cb[] = [];
  beforeEach(() => {
    callbacks = [];
    vi.stubGlobal(
      "ResizeObserver",
      vi.fn(function (cb: Cb) {
        callbacks.push(cb);
        return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
      }),
    );
  });
  return (width) => {
    act(() => callbacks.forEach((cb) => cb([{ contentRect: { width } }])));
  };
}

/** Seeds the store (PROJECT comes from installDockHarness) with no sessions and resolving create/delete mocks. */
export function setupStore(
  overrides: Partial<Parameters<typeof useDashboardStore.setState>[0]> = {},
) {
  useDashboardStore.setState({
    sessions: [],
    createSession: vi.fn().mockResolvedValue({}),
    deleteSession: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  });
}

// Helpers for driving the row's worktree CustomSelect.
export async function selectWorktreeOption(
  u: ReturnType<typeof userEvent.setup>,
  c: HTMLElement,
  value: string,
) {
  const wrapper = c.querySelector(".dock-monitor-worktree-select") as HTMLElement;
  await u.click(wrapper.querySelector(".custom-select-trigger")!);
  await waitFor(() => {
    expect(document.querySelector(".custom-select-menu")).toBeInTheDocument();
  });
  const items = document.querySelectorAll(".custom-select-item");
  const target = Array.from(items).find((el) => el.getAttribute("data-value") === value);
  if (target) await u.click(target);
}

export function getSelectedWorktreeValue(c: HTMLElement): string | null {
  const wrapper = c.querySelector(".dock-monitor-worktree-select") as HTMLElement;
  return (
    wrapper.querySelector(".custom-select-trigger")?.getAttribute("data-selected-value") ?? null
  );
}

export function getWorktreeOptionValues(): string[] {
  const items = document.querySelectorAll(".custom-select-item");
  return Array.from(items).map((el) => el.getAttribute("data-value")!);
}
