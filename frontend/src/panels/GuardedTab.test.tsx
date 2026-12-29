// @vitest-environment jsdom
// The file editor's own tab, in a real dockview: its close routes must ask
// before unsaved edits are thrown away.
import { mockCodeEditorFactory, mockFetch } from "../test/fileEditorPanelHarness.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DockviewReact, type DockviewApi } from "dockview-react";
import { components, tabComponents, defaultTabComponent } from "./registry.js";
import { DiscardDraftDialog } from "../ui/DiscardDraftDialog.js";
import { getDraft } from "../lib/fileDrafts.js";

vi.mock("../components/CodeEditor.js", () => mockCodeEditorFactory());

const PANEL = "file-editor-1";

async function openEditor() {
  vi.stubGlobal("fetch", mockFetch().fn);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  // jsdom lays nothing out, and a zero-size slot reads as scrolled out of the
  // strip, which hides the close button.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 19, 19));
  let api!: DockviewApi;
  render(
    <>
      <DockviewReact
        components={components}
        tabComponents={tabComponents}
        defaultTabComponent={defaultTabComponent}
        onReady={(event) => {
          api = event.api;
          api.addPanel({
            id: PANEL,
            component: "file-editor",
            title: "Files: demo",
            params: { projectId: 1, path: ".env", mode: "editor" },
          });
        }}
      />
      <DiscardDraftDialog />
    </>,
  );
  await screen.findByLabelText("editor:.env");
  return api;
}

const closeButton = () => screen.getByRole("button", { name: "Close tab" });
const tab = () => screen.getByRole("tab", { name: /Files: demo/ });
// The space under the close button, beside dockview's own tab element.
const closeSlot = () => document.querySelector(".guarded-tab-slot")!;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a file editor's tab", () => {
  const routes = {
    "close button": async (user: ReturnType<typeof userEvent.setup>) => user.click(closeButton()),
    "middle click": async () => {
      fireEvent.pointerDown(closeSlot(), { button: 1 });
      fireEvent.pointerUp(closeSlot(), { button: 1 });
    },
    "Delete key": async () => fireEvent.keyDown(tab(), { key: "Delete" }),
  };

  it.each(Object.entries(routes))("asks on %s, and Cancel keeps the draft", async (_, close) => {
    const user = userEvent.setup();
    const api = await openEditor();
    await user.type(screen.getByLabelText("editor:.env"), "B=2");

    await act(async () => {
      await close(user);
    });
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(api.getPanel(PANEL)).toBeDefined();
    expect(getDraft(1, undefined, ".env")?.text).toBe("A=1\nB=2");

    await act(async () => {
      await close(user);
    });
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(api.getPanel(PANEL)).toBeUndefined());
    expect(getDraft(1, undefined, ".env")).toBeUndefined();
  });

  it("keeps the close button outside the tab and its list", async () => {
    await openEditor();
    const button = closeButton();
    expect(button.closest('[role="tab"], [role="tablist"]')).toBeNull();
    expect(button.closest(".dv-tabs-and-actions-container")).not.toBeNull();
  });

  it("counts the close button's slot, and the button over it, as hovering the tab", async () => {
    const user = userEvent.setup();
    await openEditor();
    const overlay = closeButton().parentElement!;

    await user.hover(closeSlot());
    expect(overlay).toHaveAttribute("data-hover");
    await user.hover(closeButton());
    expect(overlay).toHaveAttribute("data-hover");
    await user.unhover(closeButton());
    expect(overlay).not.toHaveAttribute("data-hover");
  });

  it("moves the close button with the pane to another group", async () => {
    const api = await openEditor();
    act(() => {
      api.addPanel({
        id: "other",
        component: "file-editor",
        title: "Other",
        position: { direction: "right" },
      });
    });
    act(() => api.getPanel(PANEL)!.api.moveTo({ group: api.getPanel("other")!.group }));
    const header = () => tab().closest(".dv-tabs-and-actions-container")!;
    await waitFor(() => expect(header().querySelectorAll(".guarded-tab-close")).toHaveLength(2));
  });

  it("shows the current title as the tab's tooltip", async () => {
    const api = await openEditor();
    const inner = screen.getByTestId("dockview-dv-default-tab");
    expect(inner).toHaveAttribute("title", "Files: demo");
    act(() => api.getPanel(PANEL)!.api.setTitle("Files: renamed"));
    expect(inner).toHaveAttribute("title", "Files: renamed");
  });

  it("focuses the neighbouring tab after a keyboard Discard", async () => {
    const user = userEvent.setup();
    const api = await openEditor();
    await user.type(screen.getByLabelText("editor:.env"), "B=2");
    act(() => {
      api.addPanel({ id: "other", component: "file-editor", title: "Other", inactive: true });
    });

    act(() => tab().focus());
    await user.keyboard("{Delete}");
    await user.click(await screen.findByRole("button", { name: "Discard" }));

    await waitFor(() => expect(api.getPanel(PANEL)).toBeUndefined());
    await waitFor(() => expect(screen.getByRole("tab", { name: /Other/ })).toHaveFocus());
  });

  it.each(Object.entries(routes))("closes a clean pane at once on %s", async (_, close) => {
    const user = userEvent.setup();
    const api = await openEditor();
    await act(async () => {
      await close(user);
    });
    await waitFor(() => expect(api.getPanel(PANEL)).toBeUndefined());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
