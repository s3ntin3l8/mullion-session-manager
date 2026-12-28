// @vitest-environment jsdom
// A file read that returns late or fails must not take over the buffer.
import { mockCodeEditorFactory, mockFetch } from "./test/fileEditorPanelHarness.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FileEditorPanel } from "./FileEditorPanel.js";
import { jsonResponse } from "./test/jsonResponse.js";

vi.mock("./components/CodeEditor.js", () => mockCodeEditorFactory());

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Opens `.env`; `hold` then keeps the next read of `path` pending until answered. */
async function openEnv() {
  let held: { path: string; response: Promise<Response> } | undefined;
  let mtimeMs = 100;
  const { fn } = mockFetch({
    extra: (method, url) => {
      if (url.includes("/file/stat")) return jsonResponse(200, { mtimeMs, size: 4 });
      if (method !== "GET" || !held || !url.includes(`/file?path=${held.path}`)) return undefined;
      const { response } = held;
      held = undefined;
      return response as unknown as Response;
    },
  });
  vi.stubGlobal("fetch", fn);
  render(<FileEditorPanel params={{ projectId: 1 }} />);
  fireEvent.click(await screen.findByText(".env"));
  await screen.findByLabelText("editor:.env");
  const hold = (path: string) => {
    let answer!: (r: Response) => void;
    held = { path, response: new Promise<Response>((resolve) => (answer = resolve)) };
    return (r: Response) => act(async () => answer(r));
  };
  /** The file changes on disk and the panel starts its background reload. */
  const reload = async () => {
    const answer = hold(".env");
    mtimeMs = 200;
    // Fired until the read is issued: the panel may not be listening yet, and
    // typing before that read would raise a conflict instead.
    await waitFor(() => {
      if (held) window.dispatchEvent(new Event("focus"));
      expect(held).toBeUndefined();
    });
    return answer;
  };
  return { hold, reload };
}

const editor = () => screen.getByLabelText("editor:.env");
const type = (value: string) => fireEvent.change(editor(), { target: { value } });
const down = () => jsonResponse(503, { message: "Host down" });

describe("a file read that returns after the user typed", () => {
  it.each([
    ["succeeds", () => jsonResponse(200, { path: "big.bin", content: "B", size: 1, mtimeMs: 1 })],
    ["fails", down],
  ])("keeps the edited file when opening another one %s", async (_, response) => {
    const { hold } = await openEnv();
    const answer = hold("big.bin");
    fireEvent.click(screen.getByText("big.bin"));
    type("mine");
    await answer(response());

    expect(
      await screen.findByText("big.bin was not opened because of unsaved changes."),
    ).toBeVisible();
    expect(editor()).toHaveValue("mine");
  });

  it("keeps the text when a background reload fails", async () => {
    const { reload } = await openEnv();
    const answer = await reload();
    type("mine");
    await answer(down());

    expect(await screen.findByText("Host down")).toBeVisible();
    expect(editor()).toHaveValue("mine");
  });

  it("keeps the old content when a reload of a clean buffer fails", async () => {
    const { reload } = await openEnv();
    await (
      await reload()
    )(down());

    expect(await screen.findByText("Host down")).toBeVisible();
    expect(editor()).toHaveValue("A=1\n");
  });

  it("lets a file that turned binary replace a clean buffer", async () => {
    const { reload } = await openEnv();
    await (
      await reload()
    )(jsonResponse(415, { message: "not text", code: "binary" }));

    expect(await screen.findByText(/Not a UTF-8 text file/)).toBeVisible();
    expect(screen.queryByLabelText("editor:.env")).toBeNull();
  });
});
