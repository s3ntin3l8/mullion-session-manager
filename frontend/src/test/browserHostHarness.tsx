import { vi } from "vitest";
import { act, render } from "@testing-library/react";
import type { DockviewPanelApi } from "dockview-react";
import { BrowserPaneHost } from "../BrowserPaneHost.js";
import type { BrowserHostComponent, BrowserHostParams } from "../BrowserPaneHost.js";

// The grid's Browser pane, mounted the way dockview mounts it. Shared by
// BrowserPaneHost.test.tsx and BrowserShell.handoff.test.tsx, which drive the same
// pane.

// A dockview panel api that merges params like dockview does and re-renders
// the pane with them, so a test sees what a saved layout would hold.
function makePanelApi(initialTitle: string) {
  let params: BrowserHostParams = {};
  let rerender: (() => void) | null = null;
  const api = {
    title: initialTitle,
    setTitle: vi.fn((t: string) => {
      api.title = t;
    }),
    close: vi.fn(),
    updateParameters: vi.fn((patch: Record<string, unknown>) => {
      const next: Record<string, unknown> = { ...params, ...patch };
      for (const [k, v] of Object.entries(patch)) if (v === undefined) delete next[k];
      params = next as BrowserHostParams;
      // Dockview re-renders the panel after the call returns, not inside it
      // (a write from an effect would otherwise re-enter React's commit).
      queueMicrotask(() => act(() => rerender?.()));
    }),
  };
  return {
    api,
    get params() {
      return params;
    },
    setParams(p: BrowserHostParams) {
      params = p;
    },
    bind(fn: () => void) {
      rerender = fn;
    },
  };
}

export function renderHost(component: BrowserHostComponent, params: BrowserHostParams, title = "") {
  const panel = makePanelApi(title);
  panel.setParams(params);
  const ui = () => (
    <BrowserPaneHost
      params={panel.params}
      api={panel.api as unknown as DockviewPanelApi}
      component={component}
    />
  );
  const result = render(ui());
  panel.bind(() => result.rerender(ui()));
  return { ...result, panel, rerender: () => result.rerender(ui()) };
}
