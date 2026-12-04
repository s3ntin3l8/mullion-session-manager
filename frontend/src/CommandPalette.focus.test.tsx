// @vitest-environment jsdom
// The palette's focus management (P11). Split out of CommandPalette.test.tsx (#3699).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ComponentProps } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CommandPalette } from "./CommandPalette.js";
import { useDashboardStore } from "./store/index.js";
import type { Launcher } from "./api/index.js";
import { jsonResponse } from "./test/jsonResponse.js";
import { makeWorkspace } from "./test/fixtures.js";
import { ACTIVE_TERMINAL_FOCUS_SELECTOR, WORKSPACE_FOCUS_FALLBACK } from "./paletteFocusTargets.js";
import { PROJECT } from "./test/commandPaletteFixtures.js";

// P11 — the palette previously had no dialog semantics, no focus-in on
// open, and no Tab trap, all of which UnifiedBoard.tsx's task-detail drawer
// already had. Uses the shared useFocusTrap.ts hook.
describe("CommandPalette -> focus management (P11)", () => {
  const LAUNCHER: Launcher = { id: "agent:bash", kind: "shell", title: "bash", command: "bash" };

  function renderPalette(overrides: Partial<ComponentProps<typeof CommandPalette>> = {}) {
    return render(
      <CommandPalette
        scope="project"
        projectId={PROJECT.id}
        onClose={vi.fn()}
        onOpenSession={vi.fn()}
        onOpenGitHub={vi.fn()}
        onOpenAgentRules={vi.fn()}
        onOpenFileEditor={vi.fn()}
        onOpenExternalFile={vi.fn()}
        onOpenProjectBriefing={vi.fn()}
        onOpenProjectSetup={vi.fn()}
        onOpenDockConfig={vi.fn()}
        onOpenSkills={vi.fn()}
        onOpenBrowser={vi.fn()}
        onOpenBlankBrowser={vi.fn()}
        onOpenSettingsSection={vi.fn()}
        onOpenTasks={vi.fn()}
        onOpenBrowserUrl={vi.fn()}
        {...overrides}
      />,
    );
  }

  beforeEach(() => {
    useDashboardStore.setState({ projects: [PROJECT], sessions: [] });
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/actions")) return Promise.resolve(jsonResponse(200, [LAUNCHER]));
      if (url.includes("/urls")) return Promise.resolve(jsonResponse(200, []));
      return Promise.reject(new Error(`unhandled fetch in test: ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("has dialog semantics and focuses the search input on open", async () => {
    renderPalette();
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByPlaceholderText("Run a command, or find a session or agent…")).toHaveFocus();
  });

  // Mobile/tablet touch fix — autofocusing the search input on open used to
  // raise the on-screen keyboard immediately, covering the command list a
  // touch user opened this to read. Same matchMedia-stub pattern as
  // Dock.test.tsx's own coarse-pointer test.
  function stubCoarsePointer() {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query === "(pointer: coarse)",
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
  }

  it("focuses the dialog itself, not the search input, on open under a coarse pointer", async () => {
    stubCoarsePointer();
    renderPalette();
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });

    expect(dialog).toHaveFocus();
    expect(
      screen.getByPlaceholderText("Run a command, or find a session or agent…"),
    ).not.toHaveFocus();
  });

  it("tapping the search box directly still raises the keyboard under a coarse pointer", async () => {
    const user = userEvent.setup();
    stubCoarsePointer();
    renderPalette();
    await screen.findByRole("dialog", { name: "Command palette" });
    const input = screen.getByPlaceholderText("Run a command, or find a session or agent…");

    // This fix only changes what grabs focus on open — tapping the input is
    // still a normal click, exercised through userEvent (not a bare
    // `.focus()` call, which would only prove jsdom's own focus mechanics
    // work) so this also proves the redirect below didn't somehow eat clicks
    // on the input itself.
    await user.click(input);

    expect(input).toHaveFocus();
  });

  // Independent code review — `(pointer: coarse)` also covers hardware-
  // keyboard-equipped touch devices (a touchscreen laptop, a tablet with an
  // attached keyboard — layoutTier.ts's own comment). Without a redirect,
  // typing on those would go nowhere until the user manually tapped the
  // input first, since typing/arrow-nav/Enter only ever reached the palette
  // through the input's own onKeyDown.
  it("redirects focus to the search input on the first keystroke under a coarse pointer", async () => {
    const user = userEvent.setup();
    stubCoarsePointer();
    renderPalette();
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    expect(dialog).toHaveFocus();

    await user.keyboard("b");

    expect(screen.getByPlaceholderText("Run a command, or find a session or agent…")).toHaveFocus();
  });

  it("does not redirect focus to the search input on Escape (the dialog's own close key)", async () => {
    const user = userEvent.setup();
    stubCoarsePointer();
    renderPalette();
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    expect(dialog).toHaveFocus();

    await user.keyboard("{Escape}");

    expect(
      screen.getByPlaceholderText("Run a command, or find a session or agent…"),
    ).not.toHaveFocus();
  });

  // Independent code review — without the container-anchor branch
  // useFocusTrap.ts now has, Shift+Tab from a `tabIndex={-1}` container
  // (neither `first` nor `last` per getFocusable's own selector) fell
  // through to the browser's native default and escaped the dialog
  // entirely, landing on whatever precedes it in the WHOLE document.
  it("wraps Shift+Tab from the dialog anchor within the dialog, not out to the page", async () => {
    const user = userEvent.setup();
    stubCoarsePointer();
    renderPalette();
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    expect(dialog).toHaveFocus();

    await user.tab({ shift: true });

    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("restores focus to the trigger element on a plain close (Escape)", async () => {
    render(<button>open palette</button>);
    const trigger = screen.getByText("open palette");
    trigger.focus();

    const { unmount } = renderPalette();
    await screen.findByPlaceholderText("Run a command, or find a session or agent…");
    expect(document.activeElement).not.toBe(trigger);

    // Mirrors App.tsx's conditional mount — closing is a full unmount.
    unmount();
    expect(trigger).toHaveFocus();
  });

  // #3054 — an entry opens the launcher rather than launching. The
  // palette's own restore runs, so the launcher (opening in the same commit)
  // records the palette's opener as its own, and closing the launcher
  // returns focus there rather than to <body>.
  it("restores focus to the trigger when New session… hands over to the launcher", async () => {
    render(<button>open palette</button>);
    const trigger = screen.getByText("open palette");
    trigger.focus();
    useDashboardStore.setState({ launcherRequest: null });

    const onClose = vi.fn();
    const user = userEvent.setup();
    const { unmount } = renderPalette({ onClose });

    await user.click(await screen.findByRole("button", { name: /New session…/ }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useDashboardStore.getState().launcherRequest?.target).toEqual({
      projectId: PROJECT.id,
    });

    // App.tsx's real close path is a conditional-mount flip.
    unmount();

    expect(trigger).toHaveFocus();
  });

  it("restores focus to the trigger when a typed entry hands over to the launcher", async () => {
    render(<button>open palette</button>);
    const trigger = screen.getByText("open palette");
    trigger.focus();

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/actions")) return Promise.resolve(jsonResponse(200, [LAUNCHER]));
        if (url.includes("/urls")) return Promise.resolve(jsonResponse(200, []));
        return Promise.reject(new Error(`unhandled fetch in test: ${url}`));
      }),
    );

    const onClose = vi.fn();
    const user = userEvent.setup();
    const { unmount } = renderPalette({ onClose });

    await user.type(
      await screen.findByPlaceholderText("Run a command, or find a session or agent…"),
      "bash",
    );
    await user.click(await screen.findByRole("button", { name: /bash/ }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useDashboardStore.getState().launcherRequest?.target?.launcherId).toBe("agent:bash");

    // App.tsx's real close path is a conditional-mount flip.
    unmount();

    expect(trigger).toHaveFocus();
  });

  // Issue #1884 — suppressRestore used to run for every action, including
  // ones that never move focus. A workspace switch then left focus on
  // <body>. When the opener isn't inside the grid being replaced, the
  // trap's normal restore is the right place to land.
  it("restores focus to the trigger after a workspace switch, when that trigger survives", async () => {
    render(<button>open palette</button>);
    const trigger = screen.getByText("open palette");
    trigger.focus();

    useDashboardStore.setState({
      workspaces: [makeWorkspace({ id: 9, name: "Release train" })],
      activeWorkspaceId: null,
    });
    const user = userEvent.setup();
    const { unmount } = renderPalette();
    await screen.findByPlaceholderText("Run a command, or find a session or agent…");
    await user.type(screen.getByPlaceholderText(/Run a command/), "release");
    await user.keyboard("{Enter}");

    unmount();
    expect(trigger).toHaveFocus();
    expect(useDashboardStore.getState().activeWorkspaceId).toBe(9);
  });

  it("restores focus to the trigger after clicking a workspace result", async () => {
    render(<button>open palette</button>);
    const trigger = screen.getByText("open palette");
    trigger.focus();

    useDashboardStore.setState({
      workspaces: [makeWorkspace({ id: 4, name: "clickable workspace" })],
      activeWorkspaceId: null,
    });
    const user = userEvent.setup();
    const { unmount } = renderPalette();
    await screen.findByPlaceholderText("Run a command, or find a session or agent…");
    await user.type(screen.getByPlaceholderText(/Run a command/), "clickable");
    await user.click(await screen.findByText("clickable workspace"));

    unmount();
    expect(trigger).toHaveFocus();
  });

  // The opener is a terminal inside the grid this switch is about to clear.
  // Restoring to it would land on <body> once that node unmounts, so focus
  // moves to the new workspace's active pane, or the sidebar row that marks
  // it, instead. The DOM is built from the same selector the palette queries
  // — a renamed constant fails this file's import, not a still-green string.
  function mountFromSelector(selector: string): HTMLElement {
    const parts = selector.trim().split(/\s+/);
    let root: HTMLElement | null = null;
    let parent: HTMLElement | null = null;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const isLast = i === parts.length - 1;
      const el = document.createElement(isLast && part.includes("textarea") ? "textarea" : "div");
      for (const match of part.matchAll(/\.([A-Za-z0-9_-]+)/g)) {
        el.classList.add(match[1]!);
      }
      if (root === null) root = el;
      else parent!.appendChild(el);
      parent = el;
    }
    if (!root) throw new Error(`empty selector: ${selector}`);
    return root;
  }

  function workspaceFallbackRow(label: string): HTMLElement {
    const row = document.createElement("div");
    row.dataset.focusFallback = WORKSPACE_FOCUS_FALLBACK;
    row.tabIndex = 0;
    row.textContent = label;
    return row;
  }

  it("moves focus to the new workspace's pane, not a trigger inside the grid", async () => {
    const terminal = mountFromSelector(ACTIVE_TERMINAL_FOCUS_SELECTOR);
    const pane = terminal.querySelector("textarea") as HTMLTextAreaElement;
    pane.setAttribute("aria-label", "new pane");
    const trigger = document.createElement("button");
    trigger.textContent = "old terminal";
    pane.parentElement!.insertBefore(trigger, pane);
    const row = workspaceFallbackRow("sidebar workspace");
    const host = document.createElement("div");
    host.append(terminal, row);
    document.body.append(host);
    try {
      trigger.focus();

      useDashboardStore.setState({
        workspaces: [makeWorkspace({ id: 9, name: "Release train" })],
        activeWorkspaceId: null,
      });
      const user = userEvent.setup();
      const { unmount } = renderPalette();
      await screen.findByPlaceholderText("Run a command, or find a session or agent…");
      await user.type(screen.getByPlaceholderText(/Run a command/), "release");
      await user.click(await screen.findByText("Release train"));

      await vi.waitFor(() => expect(pane).toHaveFocus());
      unmount();
      expect(trigger).not.toHaveFocus();
      expect(pane).toHaveFocus();
    } finally {
      host.remove();
    }
  });

  it("moves focus to the active workspace row when the grid has no pane to take it", async () => {
    const gridClass = ACTIVE_TERMINAL_FOCUS_SELECTOR.split(/\s+/)[0]!.replace(/^\./, "");
    const grid = document.createElement("div");
    grid.className = gridClass;
    const trigger = document.createElement("button");
    trigger.textContent = "old terminal";
    grid.append(trigger);
    const row = workspaceFallbackRow("sidebar workspace");
    const host = document.createElement("div");
    host.append(grid, row);
    document.body.append(host);
    try {
      trigger.focus();

      useDashboardStore.setState({
        workspaces: [makeWorkspace({ id: 9, name: "Release train" })],
        activeWorkspaceId: null,
      });
      const user = userEvent.setup();
      renderPalette();
      await screen.findByPlaceholderText("Run a command, or find a session or agent…");
      await user.type(screen.getByPlaceholderText(/Run a command/), "release");
      await user.click(await screen.findByText("Release train"));

      await vi.waitFor(() => expect(row).toHaveFocus());
    } finally {
      host.remove();
    }
  });

  // handleSelectWorkspace's setSidebarOpen(false) unmounts a mobile opener
  // that was outside the grid, so the dockview prediction says it survives.
  // The disconnect lands in the commit after the click; the deferred tick
  // has to notice and aim at the row instead of leaving focus on <body>.
  it("moves focus to the workspace row when the switch disconnects an opener outside the grid", async () => {
    const opener = document.createElement("button");
    opener.textContent = "mobile opener";
    const row = workspaceFallbackRow("sidebar workspace");
    document.body.append(opener, row);
    try {
      opener.focus();

      useDashboardStore.setState({
        workspaces: [makeWorkspace({ id: 9, name: "Release train" })],
        activeWorkspaceId: null,
      });
      let unmountPalette: () => void = () => {};
      const user = userEvent.setup();
      const view = renderPalette({
        onShowWorkspace: () => {
          // After this handler returns, same as React committing
          // setSidebarOpen(false) — not synchronously, or the survival
          // check would already see a disconnected node.
          queueMicrotask(() => opener.remove());
        },
        onClose: () => {
          queueMicrotask(() => unmountPalette());
        },
      });
      unmountPalette = view.unmount;
      await screen.findByPlaceholderText("Run a command, or find a session or agent…");
      await user.type(screen.getByPlaceholderText(/Run a command/), "release");
      await user.click(await screen.findByText("Release train"));

      await vi.waitFor(() => expect(row).toHaveFocus());
    } finally {
      row.remove();
      opener.remove();
    }
  });

  it("skips a visibility:hidden workspace row and lands on a shown one", async () => {
    const gridClass = ACTIVE_TERMINAL_FOCUS_SELECTOR.split(/\s+/)[0]!.replace(/^\./, "");
    const grid = document.createElement("div");
    grid.className = gridClass;
    const trigger = document.createElement("button");
    trigger.textContent = "old terminal";
    grid.append(trigger);
    const hidden = workspaceFallbackRow("hidden workspace");
    hidden.style.visibility = "hidden";
    const shown = workspaceFallbackRow("shown workspace");
    const host = document.createElement("div");
    host.append(grid, hidden, shown);
    document.body.append(host);
    try {
      trigger.focus();

      useDashboardStore.setState({
        workspaces: [makeWorkspace({ id: 9, name: "Release train" })],
        activeWorkspaceId: null,
      });
      const user = userEvent.setup();
      renderPalette();
      await screen.findByPlaceholderText("Run a command, or find a session or agent…");
      await user.type(screen.getByPlaceholderText(/Run a command/), "release");
      await user.click(await screen.findByText("Release train"));

      await vi.waitFor(() => expect(shown).toHaveFocus());
      expect(hidden).not.toHaveFocus();
    } finally {
      host.remove();
    }
  });

  it("restores focus after opening the task board, which does not move focus itself", async () => {
    render(<button>open palette</button>);
    const trigger = screen.getByText("open palette");
    trigger.focus();

    const user = userEvent.setup();
    const { unmount } = renderPalette();
    await user.click(await screen.findByText("Task board"));

    unmount();
    expect(trigger).toHaveFocus();
  });

  it("restores focus after opening a panel that does not take focus (GitHub)", async () => {
    render(<button>open palette</button>);
    const trigger = screen.getByText("open palette");
    trigger.focus();

    const user = userEvent.setup();
    const { unmount } = renderPalette();
    await user.type(await screen.findByPlaceholderText(/Run a command/), "github");
    await user.click(await screen.findByText(/^GitHub$/));

    unmount();
    expect(trigger).toHaveFocus();
  });

  it("does NOT restore focus when opening Settings, which focuses itself", async () => {
    render(<button>open palette</button>);
    const trigger = screen.getByText("open palette");
    trigger.focus();

    const user = userEvent.setup();
    const { unmount } = renderPalette();
    await user.type(await screen.findByPlaceholderText(/Run a command/), "github settings");
    await user.click(await screen.findByText("GitHub settings"));

    unmount();
    expect(trigger).not.toHaveFocus();
  });

  it("does NOT restore focus when opening a blank preview, which focuses its address bar", async () => {
    render(<button>open palette</button>);
    const trigger = screen.getByText("open palette");
    trigger.focus();

    const user = userEvent.setup();
    const { unmount } = renderPalette();
    await user.type(await screen.findByPlaceholderText(/Run a command/), "new preview tab");
    await user.click(await screen.findByText("Open browser: blank preview"));

    unmount();
    expect(trigger).not.toHaveFocus();
  });

  it("does NOT restore focus when opening a file by path, which focuses its path field", async () => {
    render(<button>open palette</button>);
    const trigger = screen.getByText("open palette");
    trigger.focus();

    const user = userEvent.setup();
    const { unmount } = renderPalette();
    await user.click(await screen.findByText(/Project: mullion/));
    await user.click(await screen.findByText("Open file by path"));

    unmount();
    expect(trigger).not.toHaveFocus();
  });

  it("traps Tab within the palette", async () => {
    const user = userEvent.setup();
    const { container } = renderPalette();
    await screen.findByRole("button", { name: /New session…/ });

    const dialog = container.querySelector(".cmd-palette") as HTMLElement;
    const focusable = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    );
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;

    last.focus();
    await user.tab();
    expect(first).toHaveFocus();

    first.focus();
    await user.tab({ shift: true });
    expect(last).toHaveFocus();
  });
});
