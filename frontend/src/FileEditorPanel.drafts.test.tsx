// @vitest-environment jsdom
// Unsaved text outliving the panel, and everything that would throw it away
// (closing the pane, leaving or reloading the page).
import { mockCodeEditorFactory, mockFetch } from "./test/fileEditorPanelHarness.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FileEditorPanel, type FileEditorPanelParams } from "./FileEditorPanel.js";
import { DiscardDraftDialog } from "./ui/DiscardDraftDialog.js";
import { dropDraftsOutsideProjects, getDraft, requestClosePanel } from "./lib/fileDrafts.js";
import { __resetPostUpdateReloadForTests, reloadAfterUpdate } from "./postUpdateReload.js";
import { jsonResponse } from "./test/jsonResponse.js";

vi.mock("./components/CodeEditor.js", () => mockCodeEditorFactory());

const PANEL = "file-editor-1";
const PARAMS: FileEditorPanelParams = { projectId: 1, path: ".env", mode: "editor" };

function open(params = PARAMS) {
  return render(<FileEditorPanel params={params} panelId={PANEL} />);
}

async function typeIn(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.type(await screen.findByLabelText("editor:.env"), text);
}

/** Whether leaving the page would be stopped by the browser's prompt. */
function unloadBlocked(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

afterEach(() => {
  vi.unstubAllGlobals();
  __resetPostUpdateReloadForTests();
});

describe("unsaved file edits", () => {
  it("come back after the panel is torn down and restored (workspace switch)", async () => {
    const { fn } = mockFetch();
    vi.stubGlobal("fetch", fn);
    const user = userEvent.setup();
    const first = open();
    await typeIn(user, "B=2");
    first.unmount();

    open();
    expect(await screen.findByLabelText("editor:.env")).toHaveValue("A=1\nB=2");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("come back in a tree panel that had browsed to the file", async () => {
    const { fn } = mockFetch();
    vi.stubGlobal("fetch", fn);
    const user = userEvent.setup();
    const first = open({ projectId: 1 });
    await user.click(await screen.findByText(".env"));
    await typeIn(user, "B=2");
    first.unmount();

    open({ projectId: 1 });
    expect(await screen.findByLabelText("editor:.env")).toHaveValue("A=1\nB=2");
  });

  it("come back when another panel opens the file", async () => {
    const { fn } = mockFetch();
    vi.stubGlobal("fetch", fn);
    const user = userEvent.setup();
    const first = open();
    await typeIn(user, "B=2");
    first.unmount();

    render(<FileEditorPanel params={{ projectId: 1 }} panelId="file-editor-other" />);
    await user.click(await screen.findByText(".env"));
    expect(await screen.findByLabelText("editor:.env")).toHaveValue("A=1\nB=2");
  });

  it("keep their original mtime, and say so when the file changed meanwhile", async () => {
    let mtimeMs = 100;
    const { fn, calls } = mockFetch({
      extra: (method, url) =>
        method === "GET" && url.includes("/file/stat")
          ? jsonResponse(200, { mtimeMs, size: 4 })
          : undefined,
    });
    vi.stubGlobal("fetch", fn);
    const user = userEvent.setup();
    const first = open();
    await typeIn(user, "B=2");
    first.unmount();
    mtimeMs = 150;

    open();
    expect(await screen.findByText(/changed on disk since you opened it/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.find((c) => c.method === "PUT")?.body?.expectedMtimeMs).toBe(100);
  });

  it("are dropped by a save and by a discard", async () => {
    const { fn } = mockFetch();
    vi.stubGlobal("fetch", fn);
    const user = userEvent.setup();
    open();
    await typeIn(user, "B=2");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(getDraft(1, undefined, ".env")).toBeUndefined());

    await typeIn(user, "C");
    expect(getDraft(1, undefined, ".env")).toBeDefined();
    await user.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(getDraft(1, undefined, ".env")).toBeUndefined();
  });

  it("ask before the pane closes; Cancel keeps them, Discard drops them", async () => {
    const { fn } = mockFetch();
    vi.stubGlobal("fetch", fn);
    const user = userEvent.setup();
    const close = vi.fn();
    render(<DiscardDraftDialog />);
    open();
    await typeIn(user, "B=2");

    act(() => requestClosePanel({ id: PANEL, close }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(close).not.toHaveBeenCalled();
    expect(getDraft(1, undefined, ".env")?.text).toBe("A=1\nB=2");

    act(() => requestClosePanel({ id: PANEL, close }));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(getDraft(1, undefined, ".env")).toBeUndefined();
  });

  it("do not make a clean pane, or an unrelated one, ask", async () => {
    const { fn } = mockFetch();
    vi.stubGlobal("fetch", fn);
    const user = userEvent.setup();
    const close = vi.fn();
    render(<DiscardDraftDialog />);
    open();
    await screen.findByLabelText("editor:.env");
    act(() => requestClosePanel({ id: PANEL, close }));
    expect(close).toHaveBeenCalledTimes(1);

    await typeIn(user, "B");
    act(() => requestClosePanel({ id: "session-4", close }));
    expect(close).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("block leaving the page only while there are some", async () => {
    const { fn } = mockFetch();
    vi.stubGlobal("fetch", fn);
    const user = userEvent.setup();
    open();
    await screen.findByLabelText("editor:.env");
    expect(unloadBlocked()).toBe(false);
    await typeIn(user, "B");
    expect(unloadBlocked()).toBe(true);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(unloadBlocked()).toBe(false));
  });

  it("hold back the post-update reload until the save", async () => {
    const { fn } = mockFetch();
    vi.stubGlobal("fetch", fn);
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    const user = userEvent.setup();
    open();
    await typeIn(user, "B");

    reloadAfterUpdate();
    reloadAfterUpdate();
    expect(reload).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it("hold back the auth-expiry reload, and say how to save meanwhile", async () => {
    let signedIn = false;
    const { fn } = mockFetch({
      extra: (method) =>
        method === "PUT" && !signedIn
          ? ({ type: "opaqueredirect", status: 0, ok: false, headers: new Headers() } as Response)
          : undefined,
    });
    vi.stubGlobal("fetch", fn);
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    const user = userEvent.setup();
    open();
    await typeIn(user, "B");

    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/Sign in again in another tab/)).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();

    signedIn = true;
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(getDraft(1, undefined, ".env")).toBeUndefined());
    // The save renewed nothing to reload for.
    expect(reload).not.toHaveBeenCalled();
  });

  it("of a deleted project are dropped", async () => {
    const { fn } = mockFetch();
    vi.stubGlobal("fetch", fn);
    const user = userEvent.setup();
    open();
    await typeIn(user, "B");
    act(() => dropDraftsOutsideProjects([1]));
    expect(getDraft(1, undefined, ".env")).toBeDefined();
    act(() => dropDraftsOutsideProjects([2]));
    expect(getDraft(1, undefined, ".env")).toBeUndefined();
  });
});
