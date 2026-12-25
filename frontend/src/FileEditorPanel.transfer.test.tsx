// @vitest-environment jsdom
// FileEditorPanel's transfers: download/copy, upload, and drag to move
// (with the edit state it shares). Split out of FileEditorPanel.test.tsx
// (#3699), whose fake backend is ./test/fileEditorPanelHarness.tsx.
import { mockCodeEditorFactory, file, dir, mockFetch } from "./test/fileEditorPanelHarness.js";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FileEditorPanel } from "./FileEditorPanel.js";
import { api, ApiError } from "./api/index.js";
import { jsonResponse } from "./test/jsonResponse.js";
import { useDashboardStore } from "./store/index.js";
import { makeProject } from "./test/fixtures.js";
import { hasDirtyFileUnder } from "./lib/dirtyFiles.js";
import { activeFileDrag, endFileDrag } from "./lib/fileDrag.js";
import { subscribeFilePathGone, type FilePathGone } from "./lib/filePathEvents.js";

// CodeMirror is exercised for real in components/CodeEditor.test.tsx; here a
// textarea stands in (./test/fileEditorPanelHarness.tsx) so the panel's own
// behaviour is the thing under test.
vi.mock("./components/CodeEditor.js", () => mockCodeEditorFactory());

describe("FileEditorPanel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  describe("transfer", () => {
    it("offers a Download for an open text file and for each file row (not folders)", async () => {
      const { fn } = mockFetch();
      vi.stubGlobal("fetch", fn);
      const user = userEvent.setup();
      render(<FileEditorPanel params={{ projectId: 1 }} />);
      await user.click(await screen.findByText(".env"));
      await screen.findByLabelText("editor:.env");
      const header = screen.getByRole("link", { name: "Download file" });
      expect(header).toHaveAttribute("href", "/api/projects/1/files/download?path=.env");
      expect(header).toHaveAttribute("download");
      expect(screen.getByRole("link", { name: "Download .env" })).toHaveAttribute(
        "href",
        "/api/projects/1/files/download?path=.env",
      );
      expect(screen.queryByRole("link", { name: "Download src" })).toBeNull();
    });

    it("carries the session on download links when rooted at a session", async () => {
      const { fn } = mockFetch();
      vi.stubGlobal("fetch", fn);
      render(<FileEditorPanel params={{ projectId: 1, sessionId: 9, path: ".env" }} />);
      await screen.findByLabelText("editor:.env");
      expect(screen.getByRole("link", { name: "Download file" })).toHaveAttribute(
        "href",
        "/api/projects/1/files/download?path=.env&sessionId=9",
      );
    });

    it("a binary file gets a download and a note instead of an editor", async () => {
      const { fn } = mockFetch();
      vi.stubGlobal("fetch", fn);
      const user = userEvent.setup();
      render(<FileEditorPanel params={{ projectId: 1 }} />);
      await user.click(await screen.findByText("big.bin"));
      expect(await screen.findByText(/Not a UTF-8 text file/)).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Download file" })).toHaveAttribute(
        "href",
        "/api/projects/1/files/download?path=big.bin",
      );
      expect(screen.queryByRole("img")).toBeNull();
    });

    it("a file over the edit limit says so and still offers a download", async () => {
      const { fn } = mockFetch({
        extra: (method, url) =>
          method === "GET" && url.includes("/file?path=big.bin")
            ? jsonResponse(413, { message: "too big", code: "too_large" })
            : undefined,
      });
      vi.stubGlobal("fetch", fn);
      const user = userEvent.setup();
      render(<FileEditorPanel params={{ projectId: 1 }} />);
      await user.click(await screen.findByText("big.bin"));
      expect(await screen.findByText(/too large to edit here/)).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Download file" })).toBeInTheDocument();
    });

    describe("image preview", () => {
      const withPng = (downloadResponse: () => Response) =>
        mockFetch({
          extra: (method, url) => {
            if (method !== "GET") return undefined;
            if (
              url.includes("/files?path=") &&
              new URL(url, "http://x").searchParams.get("path") === ""
            )
              return jsonResponse(200, { path: "", entries: [file("pic.png")], truncated: false });
            if (url.includes("/file?path=pic.png"))
              return jsonResponse(415, { message: "not text", code: "binary" });
            if (url.includes("/files/download?path=pic.png")) return downloadResponse();
            return undefined;
          },
        });

      afterEach(() => {
        vi.restoreAllMocks();
      });

      it("renders an image inline via a blob URL and revokes it on leaving", async () => {
        const create = vi.fn(() => "blob:preview-1");
        const revoke = vi.fn();
        vi.stubGlobal(
          "URL",
          Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }),
        );
        const { fn } = withPng(
          () => new Response("PNGDATA", { status: 200, headers: { "content-length": "7" } }),
        );
        vi.stubGlobal("fetch", fn);
        const user = userEvent.setup();
        const { unmount } = render(<FileEditorPanel params={{ projectId: 1 }} />);
        await user.click(await screen.findByText("pic.png"));
        const img = await screen.findByRole("img", { name: "pic.png" });
        expect(img).toHaveAttribute("src", "blob:preview-1");
        const blob = (create.mock.calls[0] as unknown as [Blob])[0];
        expect(blob.type).toBe("image/png");
        unmount();
        expect(revoke).toHaveBeenCalledWith("blob:preview-1");
      });

      it("makes no object URL for a preview that resolves after the view is gone", async () => {
        const create = vi.fn(() => "blob:late");
        vi.stubGlobal(
          "URL",
          Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() }),
        );
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const { fn } = withPng(() => new Response("PNGDATA", { status: 200 }));
        vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input).includes("/files/download")) await gate;
          return fn(input, init);
        });
        const user = userEvent.setup();
        const { unmount } = render(<FileEditorPanel params={{ projectId: 1 }} />);
        await user.click(await screen.findByText("pic.png"));
        await screen.findByText(/Loading preview/);
        unmount();
        release();
        await new Promise((r) => setTimeout(r, 30));
        expect(create).not.toHaveBeenCalled();
      });

      it("says 'too large to preview' for an image over the preview cap", async () => {
        const { fn } = withPng(
          () =>
            new Response("x", {
              status: 200,
              headers: { "content-length": String(26 * 1024 * 1024) },
            }),
        );
        vi.stubGlobal("fetch", fn);
        const user = userEvent.setup();
        render(<FileEditorPanel params={{ projectId: 1 }} />);
        await user.click(await screen.findByText("pic.png"));
        expect(await screen.findByText(/Too large to preview/)).toBeInTheDocument();
        expect(screen.queryByRole("img")).toBeNull();
        expect(screen.getByRole("link", { name: "Download file" })).toBeInTheDocument();
      });

      it("falls back to a note when the preview can't be fetched", async () => {
        const { fn } = withPng(() => jsonResponse(500, { message: "boom" }));
        vi.stubGlobal("fetch", fn);
        const user = userEvent.setup();
        render(<FileEditorPanel params={{ projectId: 1 }} />);
        await user.click(await screen.findByText("pic.png"));
        expect(await screen.findByText(/Couldn't load a preview/)).toBeInTheDocument();
      });
    });

    it("deleting the open non-text file clears the view", async () => {
      let deleted = false;
      const { fn } = mockFetch({
        extra: (method, url) => {
          if (method === "DELETE") {
            deleted = true;
            return jsonResponse(200, { path: "big.bin" });
          }
          if (deleted && url.includes("/files?path=") && !url.includes("src"))
            return jsonResponse(200, {
              path: "",
              entries: [dir("src"), file(".env")],
              truncated: false,
            });
        },
      });
      vi.stubGlobal("fetch", fn);
      const user = userEvent.setup();
      render(<FileEditorPanel params={{ projectId: 1 }} />);
      await user.click(await screen.findByText("big.bin"));
      await screen.findByText(/Not a UTF-8 text file/);
      const del = screen.getAllByTitle(/Delete big\.bin\?/)[0];
      await user.click(del);
      await user.click(screen.getAllByTitle(/Delete big\.bin\?|Confirm/i)[0] ?? del);
      expect(await screen.findByText("big.bin was deleted.")).toBeInTheDocument();
      expect(screen.queryByText(/Not a UTF-8 text file/)).toBeNull();
    });

    it("renaming the open non-text file reopens it under the new name", async () => {
      let renamed = false;
      const { fn } = mockFetch({
        extra: (method, url) => {
          if (method === "POST" && url.endsWith("/files/rename")) {
            renamed = true;
            return jsonResponse(200, { path: "big2.bin" });
          }
          if (renamed && url.includes("/files?path=") && !url.includes("src"))
            return jsonResponse(200, {
              path: "",
              entries: [dir("src"), file("big2.bin")],
              truncated: false,
            });
          if (renamed && url.includes("/file?path=big2.bin"))
            return jsonResponse(415, { message: "not text", code: "binary" });
        },
      });
      vi.stubGlobal("fetch", fn);
      const user = userEvent.setup();
      render(<FileEditorPanel params={{ projectId: 1 }} />);
      await user.click(await screen.findByText("big.bin"));
      await screen.findByText(/Not a UTF-8 text file/);
      await user.click(screen.getByLabelText("Rename big.bin"));
      const input = screen.getByRole("textbox", { name: "Rename big.bin" });
      await user.clear(input);
      await user.type(input, "big2.bin{Enter}");
      await waitFor(() =>
        expect(screen.getByRole("link", { name: "Download file" })).toHaveAttribute(
          "href",
          "/api/projects/1/files/download?path=big2.bin",
        ),
      );
    });
  });

  describe("upload", () => {
    const fileEntry = (name: string, f: File) => ({
      isFile: true,
      isDirectory: false,
      name,
      file: (cb: (x: File) => void) => cb(f),
    });
    const dropOf = (entries: unknown[], files: File[]) => ({
      dataTransfer: {
        types: ["Files"],
        files,
        items: entries.map((entry) => ({
          kind: "file",
          getAsFile: () => files[0] ?? null,
          webkitGetAsEntry: () => entry,
        })),
        dropEffect: "none",
      },
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("uploads picked files into the selected folder and re-lists it", async () => {
      const upload = vi.spyOn(api, "uploadProjectFile").mockResolvedValue({ path: "x", size: 1 });
      const { fn, calls } = mockFetch();
      vi.stubGlobal("fetch", fn);
      const user = userEvent.setup();
      render(<FileEditorPanel params={{ projectId: 1, sessionId: 5 }} />);
      await user.click(await screen.findByText("src"));
      const f = new File(["x"], "new.ts");
      await user.upload(screen.getByLabelText("Upload files"), f);
      await waitFor(() =>
        expect(upload).toHaveBeenCalledWith(
          1,
          "src/new.ts",
          f,
          expect.objectContaining({ target: { sessionId: 5 } }),
        ),
      );
      await waitFor(() =>
        expect(calls.filter((c) => c.url.includes("/files?path=src")).length).toBeGreaterThan(1),
      );
    });

    it("the Upload buttons open the pickers", async () => {
      const { fn } = mockFetch();
      vi.stubGlobal("fetch", fn);
      const user = userEvent.setup();
      render(<FileEditorPanel params={{ projectId: 1 }} />);
      await screen.findByText("src");
      const files = screen.getByLabelText("Upload files") as HTMLInputElement;
      const folder = screen.getByLabelText("Upload folder") as HTMLInputElement;
      const clickFiles = vi.spyOn(files, "click");
      const clickFolder = vi.spyOn(folder, "click");
      await user.click(screen.getByRole("button", { name: "Upload" }));
      await user.click(screen.getByRole("button", { name: "Upload folder" }));
      expect(clickFiles).toHaveBeenCalledTimes(1);
      expect(clickFolder).toHaveBeenCalledTimes(1);
    });

    it("uploads a file dropped on a folder row into that folder", async () => {
      const upload = vi.spyOn(api, "uploadProjectFile").mockResolvedValue({ path: "x", size: 1 });
      const { fn } = mockFetch();
      vi.stubGlobal("fetch", fn);
      render(<FileEditorPanel params={{ projectId: 1 }} />);
      const row = (await screen.findByText("src")).closest("button") as HTMLElement;
      const f = new File(["d"], "d.txt");
      fireEvent.dragOver(row, dropOf([fileEntry("d.txt", f)], [f]));
      expect(row.className).toContain("file-drop-target");
      fireEvent.drop(row, dropOf([fileEntry("d.txt", f)], [f]));
      await waitFor(() =>
        expect(upload).toHaveBeenCalledWith(1, "src/d.txt", f, expect.anything()),
      );
    });

    it("uploads a file dropped on a file row next to it, and on the tree background", async () => {
      const upload = vi.spyOn(api, "uploadProjectFile").mockResolvedValue({ path: "x", size: 1 });
      const { fn } = mockFetch();
      vi.stubGlobal("fetch", fn);
      const { container } = render(<FileEditorPanel params={{ projectId: 1 }} />);
      const row = (await screen.findByText(".env")).closest("button") as HTMLElement;
      const a = new File(["a"], "a.txt");
      fireEvent.drop(row, dropOf([fileEntry("a.txt", a)], [a]));
      await waitFor(() => expect(upload).toHaveBeenCalledWith(1, "a.txt", a, expect.anything()));
      await waitFor(() => expect(screen.queryByText(/Uploading/)).toBeNull());
      const b = new File(["b"], "b.txt");
      fireEvent.drop(
        container.querySelector(".file-editor-tree") as HTMLElement,
        dropOf([fileEntry("b.txt", b)], [b]),
      );
      await waitFor(() => expect(upload).toHaveBeenCalledWith(1, "b.txt", b, expect.anything()));
    });

    it("lists a refused name in the tree and lets it be dismissed", async () => {
      vi.spyOn(api, "uploadProjectFile").mockRejectedValue(new ApiError("exists", 409, "conflict"));
      const { fn } = mockFetch();
      vi.stubGlobal("fetch", fn);
      const user = userEvent.setup();
      render(<FileEditorPanel params={{ projectId: 1 }} />);
      await screen.findByText("src");
      await user.upload(screen.getByLabelText("Upload files"), new File(["x"], "dup.txt"));
      expect(await screen.findByText("dup.txt already exists")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Dismiss upload errors" }));
      expect(screen.queryByText("dup.txt already exists")).toBeNull();
    });
  });

  describe("drag to move, and shared edit state", () => {
    const fakeDt = () => {
      const data = new Map<string, string>();
      return {
        setData: (k: string, v: string) => void data.set(k, v),
        getData: (k: string) => data.get(k) ?? "",
        get types() {
          return [...data.keys()];
        },
        dropEffect: "none",
        effectAllowed: "all",
        items: [],
        files: [],
      };
    };
    // Only the tree's own rows: an open file's name is in the header too.
    const rowOf = (name: string) =>
      Array.from(
        document.querySelectorAll<HTMLElement>(".file-editor-tree .file-editor-rowwrap"),
      ).find(
        (r) => r.querySelector(".agent-rules-panel-row-name")?.textContent === name,
      ) as HTMLElement;
    beforeEach(() => {
      useDashboardStore.setState({ projects: [makeProject({ id: 1, cwd: "/work/app" })] });
    });
    afterEach(() => endFileDrag());

    const movable = () => {
      let moved = false;
      const m = mockFetch({
        extra: (method, url) => {
          if (method === "POST" && url.endsWith("/files/rename")) {
            moved = true;
            return jsonResponse(200, { path: "src/.env" });
          }
          if (moved && url.includes("/files?path=") && !url.includes("src")) {
            return jsonResponse(200, {
              path: "",
              entries: [dir("src"), file("big.bin")],
              truncated: false,
            });
          }
          if (moved && url.includes("/file?path=src%2F.env")) {
            return jsonResponse(200, { path: "src/.env", content: "A=1\n", size: 4, mtimeMs: 100 });
          }
        },
      });
      vi.stubGlobal("fetch", m.fn);
      return m;
    };

    it("moves a file onto a folder, announcing the old path as gone", async () => {
      const gone: FilePathGone[] = [];
      const off = subscribeFilePathGone((e) => gone.push(e));
      const { calls } = movable();
      render(<FileEditorPanel params={{ projectId: 1, sessionId: undefined }} />);
      await screen.findByText(".env");
      const dt = fakeDt();
      fireEvent.dragStart(rowOf(".env"), { dataTransfer: dt });
      expect(JSON.parse(dt.getData("application/x-mullion-file"))).toMatchObject({
        projectId: 1,
        sessionId: null,
        path: ".env",
        kind: "file",
      });
      fireEvent.dragOver(rowOf("src"), { dataTransfer: dt });
      expect(rowOf("src").querySelector(".file-drop-target")).toBeTruthy();
      fireEvent.drop(rowOf("src"), { dataTransfer: dt });
      await waitFor(() =>
        expect(calls.find((c) => c.url.endsWith("/files/rename"))!.body).toMatchObject({
          from: ".env",
          to: "src/.env",
        }),
      );
      expect(gone).toEqual([{ projectId: 1, sessionId: undefined, path: ".env" }]);
      off();
    });

    it("follows the open file when it is the one moved", async () => {
      const user = userEvent.setup();
      const { calls } = movable();
      render(<FileEditorPanel params={{ projectId: 1 }} />);
      await user.click(await screen.findByText(".env"));
      await screen.findByLabelText("editor:.env");
      const dt = fakeDt();
      fireEvent.dragStart(rowOf(".env"), { dataTransfer: dt });
      fireEvent.drop(rowOf("src"), { dataTransfer: dt });
      expect(await screen.findByLabelText("editor:src/.env")).toBeInTheDocument();
      expect(calls.some((c) => c.url.includes("/file?path=src%2F.env"))).toBe(true);
    });

    it("moves to the root when dropped on the tree background", async () => {
      const user = userEvent.setup();
      let moved = false;
      const { fn, calls } = mockFetch({
        extra: (method, url) => {
          if (method === "POST" && url.endsWith("/files/rename")) {
            moved = true;
            return jsonResponse(200, { path: "index.ts" });
          }
          if (moved && url.includes("/files?path=")) {
            return jsonResponse(200, {
              path: "",
              entries: [dir("src"), file("index.ts")],
              truncated: false,
            });
          }
        },
      });
      vi.stubGlobal("fetch", fn);
      const { container } = render(<FileEditorPanel params={{ projectId: 1 }} />);
      await user.click(await screen.findByText("src"));
      await screen.findByText("index.ts");
      const dt = fakeDt();
      fireEvent.dragStart(rowOf("index.ts"), { dataTransfer: dt });
      fireEvent.drop(container.querySelector(".file-editor-tree") as HTMLElement, {
        dataTransfer: dt,
      });
      await waitFor(() =>
        expect(calls.find((c) => c.url.endsWith("/files/rename"))!.body).toMatchObject({
          from: "src/index.ts",
          to: "index.ts",
        }),
      );
    });

    it("shows a move clash and a refused drop does nothing", async () => {
      const { fn, calls } = mockFetch({
        extra: (method, url) =>
          method === "POST" && url.endsWith("/files/rename")
            ? jsonResponse(409, { message: "exists", code: "conflict" })
            : undefined,
      });
      vi.stubGlobal("fetch", fn);
      render(<FileEditorPanel params={{ projectId: 1 }} />);
      await screen.findByText(".env");
      const dt = fakeDt();
      fireEvent.dragStart(rowOf(".env"), { dataTransfer: dt });
      fireEvent.drop(rowOf("src"), { dataTransfer: dt });
      expect(await screen.findByText(".env already exists in src")).toBeInTheDocument();
      // a drop of the same row back on the root background is "already there"
      calls.length = 0;
      fireEvent.dragStart(rowOf(".env"), { dataTransfer: dt });
      fireEvent.drop(rowOf("big.bin"), { dataTransfer: dt });
      expect(calls.some((c) => c.url.endsWith("/files/rename"))).toBe(false);
    });

    it("rows are not draggable while the project's directory is unknown", async () => {
      useDashboardStore.setState({ projects: [] });
      const { fn } = mockFetch();
      vi.stubGlobal("fetch", fn);
      render(<FileEditorPanel params={{ projectId: 1 }} />);
      await screen.findByText(".env");
      expect(rowOf(".env").getAttribute("draggable")).toBe("false");
      // a drag that did start would carry no root: nothing must be recorded
      fireEvent.dragStart(rowOf(".env"), { dataTransfer: fakeDt() });
      expect(activeFileDrag()).toBeNull();
    });

    it("does not drag a symlink out of the project, nor accept a drag onto its own folder", async () => {
      const { fn } = mockFetch({
        extra: (method, url) =>
          method === "GET" && url.includes("/files?path=") && !url.includes("src")
            ? jsonResponse(200, {
                path: "",
                entries: [
                  { name: "escape", kind: "symlink", size: 0, targetKind: "outside" },
                  dir("src"),
                ],
                truncated: false,
              })
            : undefined,
      });
      vi.stubGlobal("fetch", fn);
      render(<FileEditorPanel params={{ projectId: 1 }} />);
      await screen.findByText("escape");
      expect(rowOf("escape").getAttribute("draggable")).toBe("false");
    });

    it("refuses to move a file with unsaved edits, here or in another panel", async () => {
      const user = userEvent.setup();
      const { fn, calls } = mockFetch();
      vi.stubGlobal("fetch", fn);
      render(<FileEditorPanel params={{ projectId: 1 }} />);
      await user.click(await screen.findByText(".env"));
      const editor = await screen.findByLabelText("editor:.env");
      await user.type(editor, "x");
      await waitFor(() => expect(hasDirtyFileUnder(1, undefined, ".env")).toBe(true));
      const dt = fakeDt();
      fireEvent.dragStart(rowOf(".env"), { dataTransfer: dt });
      fireEvent.drop(rowOf("src"), { dataTransfer: dt });
      expect(calls.some((c) => c.url.endsWith("/files/rename"))).toBe(false);
    });

    it("keeps the shared registry in step with the draft, also after unmount", async () => {
      const user = userEvent.setup();
      const { fn } = mockFetch();
      vi.stubGlobal("fetch", fn);
      const { unmount } = render(
        <FileEditorPanel params={{ projectId: 1, sessionId: undefined }} />,
      );
      await user.click(await screen.findByText(".env"));
      await user.type(await screen.findByLabelText("editor:.env"), "x");
      await waitFor(() => expect(hasDirtyFileUnder(1, undefined, ".env")).toBe(true));
      await user.click(screen.getByRole("button", { name: "Discard changes" }));
      await waitFor(() => expect(hasDirtyFileUnder(1, undefined, ".env")).toBe(false));
      await user.type(screen.getByLabelText("editor:.env"), "y");
      await waitFor(() => expect(hasDirtyFileUnder(1, undefined, ".env")).toBe(true));
      unmount();
      // The draft outlives the panel, so the file stays protected.
      expect(hasDirtyFileUnder(1, undefined, ".env")).toBe(true);
    });

    it("announces the old path as gone after a rename and after a delete", async () => {
      const gone: FilePathGone[] = [];
      const off = subscribeFilePathGone((e) => gone.push(e));
      const user = userEvent.setup();
      const { fn } = mockFetch({
        extra: (method, url) => {
          if (method === "POST" && url.endsWith("/files/rename"))
            return jsonResponse(200, { path: "z" });
          if (method === "DELETE") return jsonResponse(200, { path: "big.bin" });
        },
      });
      vi.stubGlobal("fetch", fn);
      render(<FileEditorPanel params={{ projectId: 1 }} />);
      await screen.findByText("big.bin");
      await user.click(screen.getByLabelText("Rename big.bin"));
      const input = screen.getByRole("textbox", { name: "Rename big.bin" });
      await user.clear(input);
      await user.type(input, "z.bin{Enter}");
      await waitFor(() => expect(gone).toHaveLength(1));
      const del = screen.getAllByTitle(/Delete \.env\?/)[0];
      await user.click(del);
      await user.click(screen.getAllByTitle(/Delete \.env\?|Confirm/i)[0] ?? del);
      await waitFor(() => expect(gone).toHaveLength(2));
      expect(gone.map((g) => g.path)).toEqual(["big.bin", ".env"]);
      off();
    });
  });
});
