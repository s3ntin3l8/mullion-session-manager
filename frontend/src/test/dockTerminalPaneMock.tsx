// The stand-in the dock suites (the ones on ./dockMonitorHarness.tsx) mock
// TerminalPane with: `vi.mock("../TerminalPane.js", () => mockTerminalPaneFactory())`.
//
// Kept apart from the harness because the harness imports ../Dock.js, which
// imports TerminalPane: a suite imports THIS module before the harness, so by
// the time loading the harness runs the (hoisted) mock factory, the factory's
// binding is already initialized.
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
