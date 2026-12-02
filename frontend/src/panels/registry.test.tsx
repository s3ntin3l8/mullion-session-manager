// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Suspense, useState } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { IDockviewPanelProps } from "dockview-react";
import { makePanelWrapper, components, KanbanBoardOverlay } from "./registry.js";
import type * as PanelUtilsModule from "../panelUtils.js";
import { useDashboardStore } from "../store/index.js";
import { makeSession, makeProject, makeTask } from "../test/fixtures.js";
import { resetStore } from "../test/resetStore.js";
import { ErrorBoundary } from "../ErrorBoundary.js";
import { useRetriableLazy } from "../lib/retriableLazy.js";
import { jsonResponse } from "../test/jsonResponse.js";

// Minimal stand-in for the dockview panel props every real wrapper receives
// — only `params` is read by makePanelWrapper itself; `api`/`containerApi`
// are supplied so the type checks, same "as unknown as" pattern PaneTab.test.tsx
// already uses for the same interface. `api` is a bare `{}` here — fine for
// every wrapper that never touches it, but components.timeline (below) reads
// `api.isActive`/`api.onDidActiveChange` through its own `extraProps`, so
// that one test builds its own richer `api` mock instead of using this one.
function makeProps<Params extends { [index: string]: unknown }>(
  params: Params,
): IDockviewPanelProps<Params> {
  return { params, api: {}, containerApi: {} } as unknown as IDockviewPanelProps<Params>;
}

interface CounterParams {
  label: string;
}

// A dummy panel that carries its own internal state (a counter) — used to
// prove the load-bearing part of the resetKey pattern: a crash-triggered
// remount must NOT preserve internal state, only the `params` a fresh mount
// is given.
function Counter({ params }: { params: CounterParams }) {
  const [count, setCount] = useState(0);
  return (
    <div>
      <span data-testid="label">{params.label}</span>
      <span data-testid="count">{count}</span>
      <button onClick={() => setCount((c) => c + 1)}>increment</button>
    </div>
  );
}

interface FlakyParams {
  shouldCrash: boolean;
}

// Throws whenever told to via `params.shouldCrash` — a prop, not a mutable
// closure flag, deliberately: React re-runs a throwing render an extra time
// internally (dev-mode's synchronous "recovery" pass) before handing the
// error to the boundary, and a self-resetting closure flag would make only
// the *first* of those two attempts throw, silently swallowing the error
// instead of reaching the boundary. Reading straight from `params` means
// both attempts see the same value, matching how a real crash (bad data, a
// thrown network error) would behave.
function StatefulFlaky({ params }: { params: FlakyParams }) {
  const [count, setCount] = useState(0);
  if (params.shouldCrash) {
    throw new Error("boom");
  }
  return (
    <div>
      <span data-testid="count">{count}</span>
      <button onClick={() => setCount((c) => c + 1)}>increment</button>
    </div>
  );
}

describe("makePanelWrapper", () => {
  // The crash tests below deliberately throw inside a render — React and
  // ErrorBoundary.componentDidCatch both log that to console.error, which is
  // expected here, not a real failure. Silenced per-test rather than
  // globally so a genuinely unexpected console.error elsewhere still shows.
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it("passes params through to the wrapped component", () => {
    const Wrapped = makePanelWrapper<CounterParams>(Counter);
    render(<Wrapped {...makeProps({ label: "hello" })} />);
    expect(screen.getByTestId("label")).toHaveTextContent("hello");
  });

  it("shows the crashed-pane fallback on error, then a live remounted child after Reload", async () => {
    const user = userEvent.setup();
    const Wrapped = makePanelWrapper<FlakyParams>(StatefulFlaky);
    const { rerender } = render(<Wrapped {...makeProps({ shouldCrash: true })} />);

    expect(screen.getByText("This pane crashed")).toBeInTheDocument();
    expect(screen.queryByTestId("count")).not.toBeInTheDocument();

    // Fix the underlying cause (same idea as a retried fetch or corrected
    // state), then hit the boundary's own "Reload pane" — matches
    // ErrorBoundary.tsx's own documented contract: a prop change alone does
    // NOT clear a caught error, only onReset()+its own state reset does.
    rerender(<Wrapped {...makeProps({ shouldCrash: false })} />);
    expect(screen.getByText("This pane crashed")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Reload pane" }));

    expect(screen.queryByText("This pane crashed")).not.toBeInTheDocument();
    expect(screen.getByTestId("count")).toBeInTheDocument();
  });

  it("does not carry internal state across a crash-triggered remount", async () => {
    const user = userEvent.setup();
    const Wrapped = makePanelWrapper<FlakyParams>(StatefulFlaky);
    const { rerender } = render(<Wrapped {...makeProps({ shouldCrash: false })} />);

    await user.click(screen.getByRole("button", { name: "increment" }));
    await user.click(screen.getByRole("button", { name: "increment" }));
    expect(screen.getByTestId("count")).toHaveTextContent("2");

    // The already-mounted instance (still holding count=2) starts throwing
    // on its next render — same as a real runtime bug surfacing mid-session.
    rerender(<Wrapped {...makeProps({ shouldCrash: true })} />);
    expect(screen.getByText("This pane crashed")).toBeInTheDocument();

    rerender(<Wrapped {...makeProps({ shouldCrash: false })} />);
    await user.click(screen.getByRole("button", { name: "Reload pane" }));

    // Fresh mount under the bumped resetKey — internal useState count is
    // back to 0, not carried over from before the crash.
    expect(screen.getByTestId("count")).toHaveTextContent("0");
  });

  it("wraps the panel in Suspense with the shared fallback when suspense: true", () => {
    // Suspense only fires when a child actually suspends; here we just
    // assert the non-suspended (already-resolved) path renders normally —
    // the fallback itself reuses LazyPanelFallback, kept private to this
    // module (not worth exporting purely to assert its exact markup).
    const Wrapped = makePanelWrapper<CounterParams>(Counter, { suspense: true });
    render(<Wrapped {...makeProps({ label: "suspended-ok" })} />);
    expect(screen.getByTestId("label")).toHaveTextContent("suspended-ok");
  });

  it("passes extraProps derived from the dockview panel props through to the component", () => {
    function WithExtra({ params, extra }: { params: CounterParams; extra: string }) {
      return (
        <div>
          <span data-testid="label">{params.label}</span>
          <span data-testid="extra">{extra}</span>
        </div>
      );
    }
    const Wrapped = makePanelWrapper<CounterParams, { extra: string }>(WithExtra, {
      extraProps: () => ({ extra: "derived" }),
    });
    render(<Wrapped {...makeProps({ label: "hi" })} />);
    expect(screen.getByTestId("extra")).toHaveTextContent("derived");
  });
});

// Workspace-autosave rate-limit-storm fix — TerminalPanelWrapper's own
// onTitleChange throttles OSC title updates (issue #69's live-title
// feature ticks roughly once a second while an agent is "thinking", and
// dockview-core feeds a panel's title change into the same emitter that
// backs onDidLayoutChange — see registry.tsx's own OSC_TITLE_THROTTLE_MS
// comment for the full trace). TerminalPane itself is covered elsewhere
// (its own test file) and reaches for xterm/browser APIs jsdom doesn't
// implement — mocked here the same way DockMonitor.test.tsx's own comment
// explains, capturing the onTitleChange callback this wrapper passes down
// so tests can drive it directly, like a real OSC event stream would.
let capturedOnTitleChange: ((title: string) => void) | null = null;
let capturedOnOpenFile: ((path: string, line?: number) => void) | null = null;
vi.mock("../TerminalPane.js", () => ({
  TerminalPane: (props: {
    onTitleChange?: (title: string) => void;
    onOpenFile?: (path: string, line?: number) => void;
  }) => {
    capturedOnTitleChange = props.onTitleChange ?? null;
    capturedOnOpenFile = props.onOpenFile ?? null;
    return <div data-testid="terminal-pane" />;
  },
}));

// Only the file-editor opener is replaced; the rest of panelUtils stays real.
const openFileEditorPanelMock = vi.fn();
const openExternalFilePanelMock = vi.fn();
vi.mock("../panelUtils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof PanelUtilsModule>()),
  openFileEditorPanel: (...args: unknown[]) => openFileEditorPanelMock(...args),
  openExternalFilePanel: (...args: unknown[]) => openExternalFilePanelMock(...args),
}));

describe("TerminalPanelWrapper — OSC title throttling (workspace-autosave storm fix)", () => {
  beforeEach(() => {
    capturedOnTitleChange = null;
    resetStore();
    useDashboardStore.setState({
      sessions: [makeSession({ id: 1, projectId: 1, nameLocked: false })],
      projects: [makeProject({ id: 1, name: "demo" })],
    });
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function renderTerminalPanel(setTitle: ReturnType<typeof vi.fn>) {
    const props = {
      params: { sessionId: 1 },
      api: {
        setTitle,
        isActive: false,
        onDidActiveChange: () => ({ dispose: () => {} }),
      },
      containerApi: {},
    } as unknown as IDockviewPanelProps<{ sessionId: number }>;
    render(<components.terminal {...props} />);
  }

  it("an OSC title does not replace a task worker's task title", () => {
    useDashboardStore.setState({
      tasks: [makeTask({ id: 9, sessionId: 1, title: "Fix the login form" })],
    });
    const setTitle = vi.fn();
    renderTerminalPanel(setTitle);

    capturedOnTitleChange?.("✳ Thinking");

    // The tab already shows the task title, so the OSC title changes nothing.
    expect(setTitle).not.toHaveBeenCalledWith("✳ Thinking · demo");
    expect(setTitle).not.toHaveBeenCalled();
  });

  it("re-titles a numbered tab when the other session with its name goes away", () => {
    useDashboardStore.setState({
      sessions: [
        makeSession({ id: 0, projectId: 1, name: "claude" }),
        makeSession({ id: 1, projectId: 1, name: "claude" }),
      ],
    });
    const setTitle = vi.fn();
    renderTerminalPanel(setTitle);
    expect(setTitle).not.toHaveBeenCalled(); // the seeded title is the baseline

    act(() => {
      useDashboardStore.setState({
        sessions: [makeSession({ id: 1, projectId: 1, name: "claude" })],
      });
    });

    expect(setTitle).toHaveBeenLastCalledWith("claude");
  });

  it("applies the first OSC title immediately, with no delay", () => {
    const setTitle = vi.fn();
    renderTerminalPanel(setTitle);

    capturedOnTitleChange?.("first title");

    expect(setTitle).toHaveBeenCalledTimes(1);
    expect(setTitle).toHaveBeenCalledWith("first title · demo");
  });

  it("collapses a burst of titles inside the throttle window into one trailing apply carrying the latest", () => {
    const setTitle = vi.fn();
    renderTerminalPanel(setTitle);
    capturedOnTitleChange?.("first"); // leading-edge apply, starts the window
    setTitle.mockClear();

    capturedOnTitleChange?.("second");
    capturedOnTitleChange?.("third");
    capturedOnTitleChange?.("fourth");
    expect(setTitle).not.toHaveBeenCalled(); // still inside the 1s window

    vi.advanceTimersByTime(1000);

    expect(setTitle).toHaveBeenCalledTimes(1);
    expect(setTitle).toHaveBeenCalledWith("fourth · demo");
  });

  it("applies immediately again once the throttle window has elapsed", () => {
    const setTitle = vi.fn();
    renderTerminalPanel(setTitle);
    capturedOnTitleChange?.("first");
    setTitle.mockClear();
    vi.advanceTimersByTime(1000);

    capturedOnTitleChange?.("second");

    expect(setTitle).toHaveBeenCalledTimes(1);
    expect(setTitle).toHaveBeenCalledWith("second · demo");
  });

  it("never calls setTitle once the session is nameLocked (an explicit rename pins it)", () => {
    useDashboardStore.setState({
      sessions: [makeSession({ id: 1, projectId: 1, name: "pinned", nameLocked: true })],
    });
    const setTitle = vi.fn();
    renderTerminalPanel(setTitle);

    capturedOnTitleChange?.("ignored");
    vi.advanceTimersByTime(1000);

    expect(setTitle).not.toHaveBeenCalled();
  });
});

describe("TerminalPanelWrapper — onOpenFile (terminal path links -> file editor)", () => {
  const containerApi = { tag: "containerApi" };

  function mountTerminal(sessionOverrides: Record<string, unknown> = {}) {
    capturedOnOpenFile = null;
    openFileEditorPanelMock.mockClear();
    openExternalFilePanelMock.mockClear();
    resetStore();
    useDashboardStore.setState({
      sessions: [makeSession({ id: 1, projectId: 1, cwd: null, ...sessionOverrides })],
      projects: [makeProject({ id: 1, name: "demo", cwd: "/proj" })],
    });
    const props = {
      params: { sessionId: 1 },
      api: { setTitle: vi.fn(), isActive: false, onDidActiveChange: () => ({ dispose: () => {} }) },
      containerApi,
    } as unknown as IDockviewPanelProps<{ sessionId: number }>;
    render(<components.terminal {...props} />);
  }

  const lastCall = () => openFileEditorPanelMock.mock.calls.at(-1)!;

  it("opens a relative path at the project root (no session re-root)", () => {
    mountTerminal();
    capturedOnOpenFile!("src/a.ts");
    expect(openFileEditorPanelMock).toHaveBeenCalledTimes(1);
    const [api, projectId, , , target] = lastCall();
    expect(api).toBe(containerApi);
    expect(projectId).toBe(1);
    expect(target).toEqual({ path: "src/a.ts", sessionId: undefined });
  });

  it("normalises ./ prefixes and strips the root from an absolute path inside it", () => {
    mountTerminal();
    capturedOnOpenFile!("./src/a.ts");
    expect(lastCall()[4]).toMatchObject({ path: "src/a.ts" });
    capturedOnOpenFile!("/proj/src/b.ts");
    expect(lastCall()[4]).toMatchObject({ path: "src/b.ts" });
  });

  it("passes the line number through", () => {
    mountTerminal();
    capturedOnOpenFile!("src/a.ts", 42);
    expect(lastCall()[4]).toEqual({ path: "src/a.ts", sessionId: undefined, line: 42 });
  });

  it("roots at the session when it runs somewhere else (a worktree)", () => {
    mountTerminal({ cwd: "/elsewhere/feat-x/" });
    capturedOnOpenFile!("/elsewhere/feat-x/.env");
    expect(lastCall()[4]).toEqual({ path: ".env", sessionId: 1 });
  });

  it("opens ~/ and out-of-root absolute paths in the read-only external viewer", () => {
    mountTerminal();
    capturedOnOpenFile!("~/.claude/plans/p.md", 7);
    capturedOnOpenFile!("/etc/passwd.conf");
    expect(openFileEditorPanelMock).not.toHaveBeenCalled();
    expect(openExternalFilePanelMock).toHaveBeenCalledTimes(2);
    const [api, projectId, , , target] = openExternalFilePanelMock.mock.calls[0];
    expect(api).toBe(containerApi);
    expect(projectId).toBe(1);
    expect(target).toEqual({ path: "~/.claude/plans/p.md", line: 7 });
    expect(openExternalFilePanelMock.mock.calls[1][4]).toMatchObject({ path: "/etc/passwd.conf" });
  });

  it("opens an outside path from a worktree session without a session root", () => {
    mountTerminal({ cwd: "/elsewhere/feat-x/" });
    capturedOnOpenFile!("~/.claude/plans/p.md");
    expect(openExternalFilePanelMock.mock.calls[0][4]).toEqual({ path: "~/.claude/plans/p.md" });
  });

  it("ignores parent-relative paths and unknown sessions", () => {
    mountTerminal();
    capturedOnOpenFile!("../up/x.ts");
    expect(openFileEditorPanelMock).not.toHaveBeenCalled();
    expect(openExternalFilePanelMock).not.toHaveBeenCalled();

    useDashboardStore.setState({ sessions: [] });
    capturedOnOpenFile!("src/a.ts");
    capturedOnOpenFile!("~/x.md");
    expect(openFileEditorPanelMock).not.toHaveBeenCalled();
    expect(openExternalFilePanelMock).not.toHaveBeenCalled();
  });
});

describe("GitPanelRedirectWrapper — the retired dock Git panel", () => {
  function renderGitPanel(close: ReturnType<typeof vi.fn>, params: { projectId?: number }) {
    const containerApi = { getPanel: vi.fn(() => ({ api: { close } })) };
    const props = {
      params,
      api: { id: "git-7" },
      containerApi,
    } as unknown as IDockviewPanelProps<{ projectId?: number }>;
    render(<components.git {...props} />);
    return containerApi;
  }

  it("opens Source Control for the saved panel's project and closes itself on click", async () => {
    resetStore();
    const close = vi.fn();
    const containerApi = renderGitPanel(close, { projectId: 7 });
    expect(close).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: /open source control/i }));
    const s = useDashboardStore.getState();
    expect(s.rightSidebarView).toBe("git");
    expect(s.rightSidebarOpen).toBe(true);
    expect(s.rightSidebarProjectRequest?.projectId).toBe(7);
    expect(containerApi.getPanel).toHaveBeenCalledWith("git-7");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not throw when the panel is already gone or has no params", async () => {
    resetStore();
    const containerApi = { getPanel: vi.fn(() => undefined) };
    const props = {
      params: undefined,
      api: { id: "git-7" },
      containerApi,
    } as unknown as IDockviewPanelProps<{ projectId?: number }>;
    expect(() => render(<components.git {...props} />)).not.toThrow();
    await userEvent.click(screen.getByRole("button", { name: /open source control/i }));
    expect(useDashboardStore.getState().rightSidebarView).toBe("git");
  });
});

describe("GitHubPanelRedirectWrapper — the retired grid GitHub panel", () => {
  it("opens the GitHub sidebar view for the saved panel's project and closes itself", async () => {
    resetStore();
    const close = vi.fn();
    const containerApi = { getPanel: vi.fn(() => ({ api: { close } })) };
    const props = {
      params: { projectId: 7 },
      api: { id: "github-7" },
      containerApi,
    } as unknown as IDockviewPanelProps<{ projectId?: number }>;
    render(<components.github {...props} />);
    await userEvent.click(screen.getByRole("button", { name: /open github/i }));
    const s = useDashboardStore.getState();
    expect(s.rightSidebarView).toBe("github");
    expect(s.rightSidebarOpen).toBe(true);
    expect(containerApi.getPanel).toHaveBeenCalledWith("github-7");
    expect(close).toHaveBeenCalledTimes(1);
  });
});

// React 19's lazyInitializer (react/cjs/react.production.js) latches a
// rejected dynamic import forever — the SAME lazy() payload re-throws the
// identical cached error on every subsequent render, with zero new network
// requests. Every real lazy-loaded panel wrapper (KanbanBoardOverlay,
// BrowserPanelWrapper, BrowserPaneWrapper, plus App.tsx's Settings modal)
// now builds its `lazy()` via useRetriableLazy, keyed on the same resetKey
// "Reload pane" already bumps, instead of a module-level `lazy()`
// singleton — this proves that pattern actually lets a retried import
// succeed, using a harness component that mirrors those wrappers' exact
// ErrorBoundary+Suspense+useRetriableLazy shape without depending on a real
// (heavy, always-succeeding-in-jsdom) module import.
describe("useRetriableLazy — 'Reload pane' can recover from a rejected dynamic import", () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it("recovers once Reload pane rebuilds the lazy() payload and the retried import resolves", async () => {
    const user = userEvent.setup();
    let attempt = 0;
    const loader = vi.fn(() => {
      attempt += 1;
      if (attempt === 1) {
        return Promise.reject(new Error("Failed to fetch dynamically imported module"));
      }
      return Promise.resolve({ default: () => <div data-testid="loaded">loaded</div> });
    });

    function LazyHarness() {
      const [resetKey, setResetKey] = useState(0);
      const Lazy = useRetriableLazy(loader, resetKey);
      return (
        <ErrorBoundary onReset={() => setResetKey((k) => k + 1)}>
          <Suspense fallback={<div data-testid="loading" />}>
            {/* Same intentional new-identity-per-resetKey reasoning as the
                real wrappers this harness mirrors — see registry.tsx's own
                comments on this. */}
            {/* eslint-disable-next-line react-hooks/static-components */}
            <Lazy key={resetKey} />
          </Suspense>
        </ErrorBoundary>
      );
    }

    render(<LazyHarness />);

    expect(await screen.findByText("This pane crashed")).toBeInTheDocument();
    expect(screen.queryByTestId("loaded")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Reload pane" }));

    // A second, distinct loader() call is the load-bearing assertion here —
    // without this fix (a module-level `lazy()` singleton reused across the
    // remount), the payload's cached Rejected status would re-throw
    // synchronously and the loader would never be called again.
    expect(await screen.findByTestId("loaded")).toBeInTheDocument();
    expect(loader).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("This pane crashed")).not.toBeInTheDocument();
  });

  it("shares one resolved payload across sibling mounts of the same loader, on the happy path", async () => {
    const loader = vi.fn(() =>
      Promise.resolve({ default: () => <div data-testid="loaded">loaded</div> }),
    );

    function LazyHarness() {
      const Lazy = useRetriableLazy(loader, 0);
      return (
        <Suspense fallback={<div data-testid="loading" />}>
          {/* Same intentional new-identity-per-resetKey reasoning as the
              other harness above. */}
          {/* eslint-disable-next-line react-hooks/static-components */}
          <Lazy />
        </Suspense>
      );
    }

    const { unmount } = render(<LazyHarness />);
    expect(await screen.findByTestId("loaded")).toBeInTheDocument();
    expect(loader).toHaveBeenCalledTimes(1);
    unmount();

    // A second, independent mount of the SAME loader — e.g. opening a
    // second browser pane after the first has already resolved. Without a
    // cache shared across instances (keyed by loader identity), this would
    // build a brand-new lazy() payload and briefly re-suspend even though
    // the module is already loaded — the loading fallback (and a second
    // loader() call) would show up here.
    render(<LazyHarness />);
    expect(screen.getByTestId("loaded")).toBeInTheDocument();
    expect(screen.queryByTestId("loading")).not.toBeInTheDocument();
    expect(loader).toHaveBeenCalledTimes(1);
  });
});

// The harness test above proves useRetriableLazy itself; this one proves the
// actual production wiring — components.browserPane, i.e. BrowserPaneWrapper
// as registered for real — recovers too, so a future revert back to a bare
// module-level `lazy()` in registry.tsx would break this test.
//
// Mocking "../BrowserPaneHost.js" (the module the Browser wrapper lazy-loads
// since #3371) with a THROWING GETTER (rather than a
// rejecting import()) is what makes a controllable reject-once-then-succeed
// possible here: loadBrowserPaneHost's
// `.then((m) => ({ default: m.BrowserPaneHost }))` reads `m.BrowserPaneHost`
// on every call, so a getter that throws on its first
// access turns that `.then()` handler's promise rejection into exactly what
// lazy() sees from a real "Failed to fetch dynamically imported module"
// network failure — with no way to actually make jsdom's import() itself
// reject on demand.
let browserPaneImportAttempts = 0;
vi.mock("../BrowserPaneHost.js", () => ({
  get BrowserPaneHost() {
    browserPaneImportAttempts += 1;
    if (browserPaneImportAttempts === 1) {
      throw new Error("Failed to fetch dynamically imported module");
    }
    return () => <div data-testid="browser-pane-loaded" />;
  },
}));

describe("components.browserPane — 'Reload pane' recovers the real registered panel", () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    browserPaneImportAttempts = 0;
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it("recovers after Reload pane once the retried import resolves", async () => {
    const user = userEvent.setup();
    const BrowserPaneWrapper = components.browserPane;
    render(<BrowserPaneWrapper {...makeProps({ sessionId: 1 })} />);

    expect(await screen.findByText("This pane crashed")).toBeInTheDocument();
    expect(browserPaneImportAttempts).toBe(1);

    await user.click(screen.getByRole("button", { name: "Reload pane" }));

    expect(await screen.findByTestId("browser-pane-loaded")).toBeInTheDocument();
    expect(browserPaneImportAttempts).toBe(2);
  });
});

vi.mock("../DevicePane.js", () => ({
  DevicePane: () => <div data-testid="device-pane-loaded" />,
}));

describe("components.device (PR #1324)", () => {
  it("renders the device component", async () => {
    const DeviceWrapper = components.device;
    render(<DeviceWrapper {...makeProps({ deviceId: 1 })} />);
    expect(await screen.findByTestId("device-pane-loaded")).toBeInTheDocument();
  });
});

// Issue #1455 — the first production use of `extraProps` (MakePanelWrapperOptions,
// registry.tsx): the "timeline" panel registration threads dockview's own
// `api` down to SessionTimeline as `panelApi`, so it can mark its own
// sessions read while active. Renders the REAL SessionTimeline (not a mock)
// against a richer `api` than the shared `makeProps` helper's bare `api: {}`
// — SessionTimeline's own mark-read effect calls `panelApi.onDidActiveChange`
// unconditionally once `panelApi` is defined, which would throw against
// `makeProps`' bare object. See SessionTimeline.test.tsx's own
// "mark-read while active" describe block for coverage of the marking
// behavior itself; this test only proves the wiring reaches the component.
describe("components.timeline — panelApi wiring (issue #1455)", () => {
  beforeEach(() => {
    resetStore();
    useDashboardStore.setState({
      sessions: [makeSession({ id: 1, projectId: 1 })],
      projects: [makeProject({ id: 1, name: "demo" })],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          jsonResponse(200, { persistenceEnabled: false, events: [], nextCursor: null }),
        ),
      ),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("passes panelApi through to SessionTimeline, which subscribes to it", async () => {
    const TimelineWrapper = components.timeline;
    const onDidActiveChange = vi.fn(() => ({ dispose: vi.fn() }));
    const props = {
      params: { sessionIds: [1] },
      api: { isActive: true, onDidActiveChange },
      containerApi: {},
    } as unknown as IDockviewPanelProps<{ sessionIds: number[] }>;

    render(<TimelineWrapper {...props} />);

    // Only reachable if the real SessionTimeline actually received a
    // defined `panelApi` and called onDidActiveChange on it from its own
    // mark-read-while-active effect — proving the extraProps wiring
    // end-to-end, not just that some prop landed unused.
    expect(onDidActiveChange).toHaveBeenCalled();
    expect(await screen.findByText("No events yet.")).toBeInTheDocument();
  });
});

vi.mock("../UnifiedBoard.js", () => ({
  UnifiedBoard: () => <div data-testid="board" />,
  default: () => <div data-testid="board" />,
}));

describe("KanbanBoardOverlay", () => {
  const noop = () => {};
  it("renders as an absolute grid overlay", async () => {
    const { container } = render(<KanbanBoardOverlay onOpenSession={noop} onSessionEnded={noop} />);
    expect(container.querySelector(".kanban-board-overlay")).not.toBeNull();
  });
  // #2873 — axe `region`: the board's content has to sit inside a landmark.
  it("puts the board inside a named Tasks region", async () => {
    render(<KanbanBoardOverlay onOpenSession={noop} onSessionEnded={noop} />);
    const region = screen.getByRole("region", { name: "Tasks" });
    expect(await within(region).findByTestId("board")).toBeInTheDocument();
  });
});

// A saved layout can still name `task-detail`. That key is a redirect into
// the sidebar (#2963). The live pop-out is `task-popout` and renders the
// sidebar task detail, docked, so Back closes the panel.
vi.mock("../right-sidebar/TaskDetailView.js", () => ({
  TaskDetailView: ({
    taskId,
    onBack,
    docked,
  }: {
    taskId: number;
    onBack: () => void;
    docked?: boolean;
  }) => (
    <div>
      <span>{`task ${taskId}${docked ? " docked" : ""}`}</span>
      <button type="button" onClick={onBack}>
        Back
      </button>
    </div>
  ),
}));

describe("retired task-detail panel and the task pop-out", () => {
  function panelProps(id: string, taskId?: number) {
    const close = vi.fn();
    const props = {
      params: taskId === undefined ? {} : { taskId },
      api: { id },
      containerApi: {
        getPanel: (panelId: string) => (panelId === id ? { api: { close } } : undefined),
      },
    } as unknown as IDockviewPanelProps<{ taskId?: number }>;
    return { props, close };
  }

  it("keeps the pop-out on its own component", () => {
    expect(components["task-popout"]).not.toBe(components["task-detail"]);
  });

  it("opens the restored task in the sidebar and closes the panel", async () => {
    resetStore();
    const Redirect = components["task-detail"];
    const { props, close } = panelProps("task-detail-4", 4);
    render(<Redirect {...props} />);
    await userEvent.click(screen.getByRole("button", { name: "Open the task" }));
    expect(useDashboardStore.getState().selectedTaskId).toBe(4);
    expect(useDashboardStore.getState().rightSidebarView).toBe("tasks");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes a restored panel that names no task without opening one", async () => {
    resetStore();
    const Redirect = components["task-detail"];
    const { props, close } = panelProps("task-detail-junk");
    render(<Redirect {...props} />);
    await userEvent.click(screen.getByRole("button", { name: "Open the task" }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(useDashboardStore.getState().selectedTaskId).toBeNull();
  });

  it("renders the docked task detail, and Back closes the pop-out", async () => {
    const Popout = components["task-popout"];
    const { props, close } = panelProps("task-popout-4", 4);
    render(<Popout {...props} />);
    expect(screen.getByText("task 4 docked")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(close).toHaveBeenCalledTimes(1);
  });
});

// #3010 — one mounted terminal per session: while a session shows on the
// right half (800-1099px), the right half renders it and the grid's copy
// stands aside, so the pty is not resized by two viewers and the key bar
// has one input to address.
describe("TerminalPanelWrapper — the right half's session stands aside", () => {
  function renderPanel() {
    const props = {
      params: { sessionId: 1 },
      api: { setTitle: vi.fn(), isActive: false, onDidActiveChange: () => ({ dispose: () => {} }) },
      containerApi: {},
    } as unknown as IDockviewPanelProps<{ sessionId: number }>;
    return render(<components.terminal {...props} />);
  }

  beforeEach(() => {
    resetStore();
    useDashboardStore.setState({
      sessions: [makeSession({ id: 1, projectId: 1 })],
      projects: [makeProject({ id: 1, name: "demo" })],
      activeWorkspaceId: 4,
      foldHalves: {
        4: {
          right: ["session-1"],
          shownRight: "session-1",
          shownLeft: null,
          lastUsed: null,
          open: [],
        },
      },
      foldHalvesActive: true,
    });
  });

  it("renders no terminal while its session shows on the right half", () => {
    renderPanel();
    expect(screen.queryByTestId("terminal-pane")).toBeNull();
    expect(screen.getByText("Shown on the right half")).toBeInTheDocument();
  });

  it("renders the terminal in Tasks mode, where the right half shows no session", () => {
    useDashboardStore.setState({ viewMode: "kanban" });
    renderPanel();
    expect(screen.getByTestId("terminal-pane")).toBeInTheDocument();
    act(() => useDashboardStore.setState({ viewMode: "list" }));
    expect(screen.queryByTestId("terminal-pane")).toBeNull();
  });

  it("renders the terminal again once the halves are gone or the half is closed", () => {
    renderPanel();
    act(() => useDashboardStore.setState({ foldHalvesActive: false }));
    expect(screen.getByTestId("terminal-pane")).toBeInTheDocument();
    act(() =>
      useDashboardStore.setState({
        foldHalvesActive: true,
        foldHalves: {
          4: { right: ["session-1"], shownRight: null, shownLeft: null, lastUsed: null, open: [] },
        },
      }),
    );
    expect(screen.getByTestId("terminal-pane")).toBeInTheDocument();
  });
});
