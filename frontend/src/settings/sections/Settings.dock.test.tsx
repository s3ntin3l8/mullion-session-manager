// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Settings } from "../../Settings.js";
import { useDashboardStore } from "../../store/index.js";
import { DEFAULT_SETTINGS } from "../../api/index.js";

// The sections are offered only once the settings are loaded (#4424).
beforeEach(() => useDashboardStore.setState({ settingsLoaded: true }));

describe("Settings -> Projects & previews -> previews", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let unexpectedCalls: string[];

  beforeEach(() => {
    unexpectedCalls = [];
    fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      // store.ts's updateSettings debounces a fire-and-forget PATCH
      // /api/settings SETTINGS_PATCH_DEBOUNCE_MS (400ms real time — this
      // suite doesn't use fake timers) after ANY toggle click below. That's
      // a legitimate, intentional side effect this file's tests don't
      // assert against, not something to flag as unexpected — and under
      // load (the full suite running many files/tests concurrently) the
      // real 400ms timer can fire AFTER the click's own test has already
      // returned, landing during a LATER test in this same file. Accepting
      // it here rather than recording it means that stale flush can never
      // fail an unrelated test's `unexpectedCalls` assertion, regardless of
      // how the two tests' timing happens to interleave.
      if (url === "/api/settings" && method === "PATCH") {
        return Promise.resolve(
          new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
        );
      }
      // The page's other two groups ask for these.
      if (url === "/api/projects/duplicates" || url === "/api/server-info") {
        return new Promise<Response>(() => {});
      }
      unexpectedCalls.push(`${method} ${url}`);
      return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    useDashboardStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        dock: {
          defaultWorktreeRefresh: false,
          autoDetectDevServer: "ask",
          dockerServices: true,
          autoAttachDockerLogs: false,
        },
      },
    });
  });

  afterEach(() => {
    expect(unexpectedCalls).toEqual([]);
    vi.unstubAllGlobals();
  });

  it.each([
    ["dock-worktree-refresh-toggle", "defaultWorktreeRefresh", false],
    ["dock-docker-services-toggle", "dockerServices", true],
    ["dock-docker-autoattach-toggle", "autoAttachDockerLogs", false],
  ] as const)("%s writes dock.%s, from %s", async (testId, key, stored) => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="dock" />);
    const toggle = await screen.findByTestId(testId);
    expect(toggle).toHaveAttribute("aria-pressed", String(stored));

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", String(!stored));
    expect(useDashboardStore.getState().settings.dock[key]).toBe(!stored);
  });

  // The selection used to be carried by the `.active` class alone, which said
  // nothing to a screen reader, so these are radios (issue #404).
  it("shows dev server detection as Ask and switches it to Off", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="dock" />);
    await screen.findByText("Detect dev servers in plain sessions");
    expect(screen.getByRole("radio", { name: "Ask" })).toHaveClass("active");

    await user.click(screen.getByRole("radio", { name: "Off" }));

    expect(screen.getByRole("radio", { name: "Off" })).toHaveClass("active");
    expect(useDashboardStore.getState().settings.dock.autoDetectDevServer).toBe("off");
  });

  // Issue #1881 — the Dock is hidden by tablet.css's `(pointer: coarse)`
  // block AND by mobile.css's phone-tier block, but this section offered its
  // Dock settings with no word about either. The palette's Dock command
  // says the same thing, from the same source.
  it("says why the Dock is unavailable under a coarse pointer", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query === "(pointer: coarse)",
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    render(<Settings onClose={vi.fn()} initialSection="dock" />);

    // The WHOLE note, not just its opening clause: the note promises the
    // settings still apply, and that second clause is the one a reader
    // needs to know before turning them off.
    const note = await screen.findByText(/The Dock is hidden while touch is the primary pointer/);
    expect(note).toHaveTextContent(
      "The Dock is hidden while touch is the primary pointer, so its Docker services and " +
        "log panes have nowhere to show. These settings still apply — the preview worktree " +
        "and dev-server ones work either way.",
    );
  });

  // A phone-tier window with a FINE pointer is hidden by mobile.css's own
  // phone-tier rule, so the pointer alone is not the predicate.
  it("says why the Dock is unavailable on the phone layout", async () => {
    useDashboardStore.setState({
      settings: { ...useDashboardStore.getState().settings, layoutMode: "phone" },
    });
    render(<Settings onClose={vi.fn()} initialSection="dock" />);

    const note = await screen.findByText(/The Dock is hidden on the phone layout/);
    expect(note).toHaveTextContent(
      "The Dock is hidden on the phone layout, so its Docker services and log panes have " +
        "nowhere to show. These settings still apply — the preview worktree and dev-server " +
        "ones work either way.",
    );
  });

  it("says nothing about the Dock where the Dock can be shown", async () => {
    render(<Settings onClose={vi.fn()} initialSection="dock" />);
    expect(await screen.findByText("Refresh worktree on agent commits")).toBeInTheDocument();
    expect(screen.queryByText(/The Dock is hidden/)).toBeNull();
  });
});
