import { vi, beforeEach, afterEach } from "vitest";
import { render } from "@testing-library/react";
import { Sidebar } from "../Sidebar.js";
import type { SidebarProps } from "../Sidebar.js";
import type { Project } from "../api/index.js";
import { makeProject } from "./fixtures.js";
import { resetSidebarStore } from "./sidebarStoreMock.js";

// The render helpers and per-test hooks the Sidebar*.test.tsx suites share
// (#3799). Each suite still declares its own `vi.mock` calls (vitest hoists
// those per file), with factories that return sidebarStoreMock.ts's modules.

export const PROJECT: Project = makeProject();

export const NOOP_PROPS = {
  onOpenSession: vi.fn(),
  onOpenSessionAsFloat: vi.fn(),
  onSessionEnded: vi.fn(),
  onOpenProjectLauncher: vi.fn(),
  onOpenSettingsProjects: vi.fn(),
  onOpenGit: vi.fn(),
  onOpenProjectSetup: vi.fn(),
  showSourceControl: false,
};

// App.tsx always renders <Sidebar> as the sole child of `.sidebar-wrapper`
// (the actual `overflow-y: auto` scroll container) — VirtualizedProjectTree
// locates it via `closest(".sidebar-wrapper")` rather than a threaded ref
// (see its own comment in Sidebar.tsx), so tests reproduce that same
// wrapping to match. Harmless for the below-threshold tests, which never
// mount VirtualizedProjectTree at all.
export function renderSidebar(
  props: Partial<typeof NOOP_PROPS> &
    Partial<Pick<SidebarProps, "workspaceProjectIds" | "openSessionIds">> = {},
) {
  return render(
    <div className="sidebar-wrapper">
      <Sidebar {...NOOP_PROPS} {...props} />
    </div>,
  );
}

// jsdom never lays out CSS, so every element reports 0 for every dimension
// by default — @tanstack/virtual-core reads two DIFFERENT properties for the
// two things it measures (see node_modules/@tanstack/virtual-core):
//
//   - the scroll container's own visible height (the viewport): `getRect()`
//     reads `clientWidth`/`clientHeight`. That changed in virtual-core 3.19.6
//     — upstream TanStack/virtual#1326 ("measure the visible scroll
//     viewport"), which stopped borders and scrollbars from inflating the
//     viewport and so obscuring end-aligned items. It is a deliberate
//     correctness fix, not a regression, and 3.19.7 does not revert it.
//   - each row's measured size: `measureElement()` still reads
//     `offsetHeight` when the ResizeObserver hands it no `borderBoxSize`
//     (which it never does here — the observer below is a no-op stub).
//
// Without this, the container's computed viewport height is 0 and
// getVirtualItems() never returns anything, so every "renders a row"
// assertion would fail for a reason that has nothing to do with this
// component's own logic. Only the tests that push the session count above
// VIRTUALIZE_SESSION_THRESHOLD and so actually mount
// VirtualizedProjectTree need this.
export function stubVirtualizerLayout() {
  const stubHeight = function (this: HTMLElement) {
    return this.classList.contains("sidebar-wrapper") ? 600 : 50;
  };
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get: stubHeight,
  });
  // The viewport (see the comment above) — same per-element heights.
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: stubHeight,
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 400,
  });
  vi.stubGlobal(
    "ResizeObserver",
    vi.fn(function () {
      return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    }),
  );
}

/** Registers the suites' beforeEach/afterEach: a fresh store (one project,
 * nothing else) and a fresh workspace per test, and every stubbed global
 * undone afterwards. Call it at module top level, where the Sidebar suites
 * always declared these hooks (unlike the devices suites, whose
 * `backend.install()` sits inside their `describe`): either way the shared
 * hooks run before a suite's own nested ones. */
export function installSidebarStore() {
  beforeEach(() => {
    resetSidebarStore(PROJECT);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });
}
