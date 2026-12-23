// @vitest-environment jsdom
// #1339 — a pane connecting to a session that started in the other theme
// pushes the current one once. Mocks as in TerminalPane.osc.test.tsx.

import { describe, it, expect, vi } from "vitest";

// IMPORT ORDER MATTERS: mocks before harness (see terminal-pane-mocks.ts).
import {
  mockApiFactory,
  mockRepaintRegistryFactory,
  mockInputRegistryFactory,
  mockXtermFactory,
  mockFitAddonFactory,
  mockWebglAddonFactory,
  mockUnicode11AddonFactory,
  mockSearchAddonFactory,
} from "./test/terminal-pane-mocks.js";

import { waitFor } from "@testing-library/react";
import { act } from "react";
import { useDashboardStore } from "./store/index.js";
import {
  renderPane,
  stubFakeWebSocket,
  fakeSocket,
  decodedOscSends,
  makeMinimalSession,
  setupTerminalPaneTestLifecycle,
} from "./test/terminal-pane-harness.js";

vi.mock("./api/index.js", () => mockApiFactory());
vi.mock("./terminalRepaintRegistry.js", () => mockRepaintRegistryFactory());
vi.mock("./terminalInputRegistry.js", () => mockInputRegistryFactory());
vi.mock("@xterm/xterm", () => mockXtermFactory());
vi.mock("@xterm/addon-fit", () => mockFitAddonFactory());
vi.mock("@xterm/addon-webgl", () => mockWebglAddonFactory());
vi.mock("@xterm/addon-unicode11", () => mockUnicode11AddonFactory());
vi.mock("@xterm/addon-search", () => mockSearchAddonFactory());

setupTerminalPaneTestLifecycle();

// Mounts in a light dashboard, then delivers the session list and the open.
async function mount(startTheme: "dark" | "light" | null, extra?: { readOnly?: boolean }) {
  stubFakeWebSocket(false);
  const view = renderPane({ theme: "light", ...extra });
  act(() => useDashboardStore.setState({ sessions: [makeMinimalSession({ id: 1, startTheme })] }));
  await waitFor(() => expect(fakeSocket._openHandlers.length).toBeGreaterThan(0));
  act(() => {
    fakeSocket.readyState = 1;
    for (const handler of fakeSocket._openHandlers) handler();
  });
  return view;
}

describe("TerminalPane theme catch-up", () => {
  it("pushes OSC 10/11 + DEC 997 once for a session started dark in a light dashboard", async () => {
    await mount("dark");
    expect(decodedOscSends()).toHaveLength(1);
    expect(decodedOscSends()[0]).toContain("\x1b[?997;2n");

    // Re-running the catch-up effect (a new colour scheme) does not push again.
    act(() => {
      useDashboardStore.setState((s) => ({
        settings: { ...s.settings, terminal: { ...s.settings.terminal, colorScheme: "dracula" } },
      }));
    });
    expect(decodedOscSends()).toHaveLength(1);
  });

  it.each(["light", null] as const)("sends nothing when the start theme is %s", async (start) => {
    await mount(start);
    expect(decodedOscSends()).toEqual([]);
  });

  it("sends nothing from a read-only pane", async () => {
    await mount("dark", { readOnly: true });
    expect(decodedOscSends()).toEqual([]);
  });
});
