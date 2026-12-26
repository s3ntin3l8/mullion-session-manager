// @vitest-environment jsdom
// The Files view on the project's checkout on another host (#4552).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FilesSidebarView } from "./FilesSidebarView.js";
import { FileEditorPanel, type FileEditorPanelParams } from "../FileEditorPanel.js";
import { useCheckoutTarget } from "../hooks/useCheckoutTarget.js";
import { useTreeUploads } from "../hooks/useTreeUploads.js";
import { hasDirtyFileUnder } from "../lib/dirtyFiles.js";
import { closeFilePanelsUnder, filePanelId, openFileOnlyPanel } from "../panelUtils.js";
import { droppedPathTarget, resolveDroppedPath } from "../terminal-pane/resolve-dropped-path.js";
import { checkMove } from "../lib/fileTreeMove.js";
import { fileHostName } from "../lib/checkoutContext.js";
import { useDashboardStore } from "../store/index.js";
import { jsonResponse } from "../test/jsonResponse.js";
import { makeHost, makeProject, makeSession } from "../test/fixtures.js";
import { pickDropdownOption } from "../test/dropdown.js";
import { resetStore } from "../test/resetStore.js";
import { renderHook } from "@testing-library/react";

vi.mock("../components/CodeEditor.js", () => ({
  CodeEditor: (p: { value: string; ariaLabel: string; onChange: (v: string) => void }) => (
    <textarea
      aria-label={p.ariaLabel}
      value={p.value}
      onChange={(e) => p.onChange(e.target.value)}
    />
  ),
}));

interface Call {
  method: string;
  url: URL;
  body: Record<string, unknown> | undefined;
}

let calls: Call[] = [];
let listError: string | null = null;

const hostOf = (c: Call) => c.url.searchParams.get("hostId") ?? (c.body?.hostId as string | null);

function respond(c: Call): Response {
  const path = c.url.pathname;
  const host = hostOf(c) ?? "local";
  if (path.endsWith("/git-status")) {
    return jsonResponse(200, {
      branch: "main",
      hash: "abc",
      ahead: 0,
      behind: 0,
      files: [{ path: `${host}.txt`, status: "M" }],
      isClean: false,
      hasConflicts: false,
    });
  }
  if (path.endsWith("/files")) {
    if (listError && host === "mac") return jsonResponse(502, { message: listError });
    return jsonResponse(200, {
      path: "",
      entries: [{ name: `${host}.txt`, kind: "file", size: 1 }],
      truncated: false,
    });
  }
  if (path.endsWith("/file/stat")) return jsonResponse(200, { size: 4, mtimeMs: 1 });
  if (path.endsWith("/file") && c.method === "GET") {
    return jsonResponse(200, {
      path: c.url.searchParams.get("path"),
      content: host,
      size: 4,
      mtimeMs: 1,
    });
  }
  return jsonResponse(200, { path: "x", size: 1, mtimeMs: 2 });
}

function seed(mac: Partial<ReturnType<typeof makeHost>> = {}) {
  resetStore({
    projects: [
      makeProject({ id: 1, name: "proj", cwd: "/repo", hostCwds: { mac: "/srv/app" } } as never),
    ],
    sessions: [],
    hosts: [
      makeHost({ id: "local", name: "Primary", health: "online" }),
      makeHost({ id: "mac", name: "macbook", health: "online", ...mac }),
    ],
    refreshGitStatuses: vi.fn().mockResolvedValue(undefined),
  } as never);
}

beforeEach(() => {
  calls = [];
  listError = null;
  seed();
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => {
      const call: Call = {
        method: init?.method ?? "GET",
        url: new URL(input, "http://test"),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      return Promise.resolve(respond(call));
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const onOpenFile = vi.fn();

function Sidebar() {
  const { checkoutSessionId, choice } = useCheckoutTarget(1);
  return (
    <FilesSidebarView
      projectId={1}
      checkoutSessionId={checkoutSessionId}
      checkoutChoice={choice}
      actions={{ onOpenFile } as never}
    />
  );
}

const choose = (value: string) =>
  pickDropdownOption(screen.getByRole("combobox", { name: "Checkout" }), value);

const editor = (params: Partial<FileEditorPanelParams>, panelId = "p") => (
  <FileEditorPanel
    params={{ projectId: 1, path: "a.ts", mode: "editor", ...params }}
    panelId={panelId}
  />
);

const writes = () => calls.filter((c) => c.method !== "GET");

describe("Files view on another host", () => {
  it("sends the chosen host with the list, read and write requests", async () => {
    const user = userEvent.setup();
    render(<Sidebar />);
    await screen.findByText("local.txt");
    choose("host:mac");
    await screen.findByText("mac.txt");
    expect(screen.queryByText("local.txt")).toBeNull();
    expect(calls.some((c) => c.url.pathname.endsWith("/files") && hostOf(c) === "mac")).toBe(true);
    // The git marks are that host's.
    const row = screen.getByText("mac.txt").closest("button")!;
    await waitFor(() => expect(within(row).getByText("M")).toBeTruthy());

    await user.click(screen.getByText("mac.txt"));
    expect(onOpenFile).toHaveBeenLastCalledWith(1, "mac.txt", "mac");

    await user.click(screen.getByRole("button", { name: /^New file in/ }));
    await user.type(screen.getByPlaceholderText("New file in /"), "n.ts{Enter}");
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]!.body).toMatchObject({ path: "n.ts", create: true, hostId: "mac" });

    render(editor({ hostId: "mac" }));
    expect(await screen.findByDisplayValue("mac")).toBeTruthy();
    expect(calls.some((c) => c.url.pathname.endsWith("/file") && hostOf(c) === "mac")).toBe(true);
  });

  it("saves a file to the host it was opened from after the picker moved on", async () => {
    const user = userEvent.setup();
    render(<Sidebar />);
    await screen.findByText("local.txt");
    choose("host:mac");
    await user.click(await screen.findByText("mac.txt"));
    const [, path, hostId] = onOpenFile.mock.lastCall as [number, string, string];
    render(editor({ path, hostId }));
    const field = await screen.findByDisplayValue("mac");
    choose("default");
    await screen.findByText("local.txt");
    fireEvent.change(field, { target: { value: "edited" } });
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]!.body).toMatchObject({ path: "mac.txt", content: "edited", hostId: "mac" });
  });

  it.each([
    ["offline", { health: "offline" as const }],
    ["drained", { drained: true }],
  ])("asks nothing of a host that is %s and shows no other files", async (word, host) => {
    seed(host);
    render(<Sidebar />);
    await screen.findByText("local.txt");
    choose("host:mac");
    expect(
      await screen.findByText(`This checkout isn't available: Host macbook is ${word}`),
    ).toBeTruthy();
    expect(screen.queryByText("local.txt")).toBeNull();
    // A drop or a picked upload is not sent there either.
    const send = vi.fn();
    vi.stubGlobal("XMLHttpRequest", send);
    const dropped = { types: ["Files"], items: [], files: [new File(["x"], "u.txt")] };
    await act(async () => {
      fireEvent.drop(document.querySelector(".files-sidebar-view")!, { dataTransfer: dropped });
    });
    const inputs = document.querySelectorAll<HTMLInputElement>('input[type="file"]');
    const clicked = vi.spyOn(inputs[0]!, "click");
    await userEvent.click(screen.getByRole("button", { name: /more/i }));
    await userEvent.click(screen.getByRole("menuitem", { name: /^Upload files to/ }));
    expect(clicked).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(calls.some((c) => hostOf(c) === "mac")).toBe(false);
  });

  it("shows why a host's listing failed, never another checkout's files", async () => {
    listError = "ssh: connection refused";
    render(<Sidebar />);
    await screen.findByText("local.txt");
    choose("host:mac");
    expect(await screen.findByText(/isn't available: ssh: connection refused/)).toBeTruthy();
    expect(screen.queryByText("local.txt")).toBeNull();
  });

  it("uploads to the checkout the picker dialog was opened on", async () => {
    const tree = renderHook(
      (hostId: string | undefined) =>
        useTreeUploads({
          projectId: 1,
          hostId,
          dirs: {},
          expanded: new Set(),
          selectedDir: "",
          expandDir: vi.fn(),
          loadDir: vi.fn(),
          onTruncated: vi.fn(),
        }),
      { initialProps: "mac" },
    );
    const sent: string[] = [];
    vi.stubGlobal(
      "XMLHttpRequest",
      class {
        upload = {};
        status = 200;
        responseText = "{}";
        onload = () => {};
        open(_method: string, url: string) {
          sent.push(url);
        }
        setRequestHeader() {}
        send() {
          this.onload();
        }
      },
    );
    tree.result.current.pickUploadIn("", null);
    tree.rerender(undefined);
    const files = [new File(["x"], "u.txt")] as unknown as FileList;
    await act(async () => tree.result.current.pickFiles(files, { value: "" } as HTMLInputElement));
    expect(sent).toEqual([expect.stringContaining("hostId=mac")]);
  });
});

describe("editor panels across hosts", () => {
  it.each([
    ["the project's default checkout", {}, null],
    ["a session's checkout", { sessionId: 9 }, "9"],
  ])("opens a panel saved without a host in %s", async (_name, params, sessionId) => {
    render(editor(params));
    await screen.findByDisplayValue("local");
    const read = calls.find((c) => c.url.pathname.endsWith("/file"))!;
    expect(read.url.searchParams.get("hostId")).toBeNull();
    expect(read.url.searchParams.get("sessionId")).toBe(sessionId);
  });

  it("keeps unsaved edits of one path on two hosts apart", async () => {
    render(
      <>
        {editor({}, "one")}
        {editor({ hostId: "mac" }, "two")}
      </>,
    );
    const local = await screen.findByDisplayValue("local");
    const mac = await screen.findByDisplayValue("mac");
    fireEvent.change(mac, { target: { value: "draft" } });
    expect(hasDirtyFileUnder(1, "mac", "a.ts")).toBe(true);
    expect(hasDirtyFileUnder(1, undefined, "a.ts")).toBe(false);
    expect(local).toHaveValue("local");
  });

  it("has a panel id and a title of its own per host, closed separately", () => {
    const added: Array<{ id: string; title: string; params: unknown }> = [];
    const api = {
      panels: [] as unknown[],
      getPanel: () => undefined,
      addPanel: (o: never) => {
        added.push(o);
        return { api: { setActive: vi.fn(), maximize: vi.fn() }, group: {} };
      },
    } as never;
    const projects = [{ id: 1, name: "proj" }];
    const layout = { tier: "desktop" } as never;
    const state = useDashboardStore.getState();
    for (const checkout of [undefined, "mac"]) {
      openFileOnlyPanel(
        api,
        1,
        projects,
        layout,
        "a.ts",
        checkout,
        fileHostName(state, 1, checkout),
      );
    }
    expect(added.map((p) => p.title)).toEqual(["a.ts — proj (Primary)", "a.ts — proj (macbook)"]);
    expect(added[1]!.params).toMatchObject({ hostId: "mac" });
    expect(added[0]!.id).not.toBe(added[1]!.id);

    const closed: string[] = [];
    const panels = [undefined, "mac", 9].map((ref) => {
      const id = filePanelId(1, "a.ts", ref);
      return { id, api: { close: () => closed.push(id) } };
    });
    closeFilePanelsUnder({ panels } as never, 1, "a.ts", "mac");
    closeFilePanelsUnder({ panels } as never, 1, "a.ts");
    expect(closed).toEqual([filePanelId(1, "a.ts", "mac"), filePanelId(1, "a.ts")]);
  });

  it("names no host when the project has only one", () => {
    resetStore({ projects: [makeProject({ id: 1 })] } as never);
    expect(fileHostName(useDashboardStore.getState(), 1, undefined)).toBeNull();
  });
});

describe("one checkout bound two ways", () => {
  // The followed session runs on `mac` in the project's own directory there, so
  // its tree and the `mac` entry of the picker show the same files.
  const seedSession = (cwd = "/srv/app") =>
    useDashboardStore.setState({
      sessions: [makeSession({ id: 9, projectId: 1, cwd, resolvedHostId: "mac" })],
    });

  // The listing mock names its file after the host asked, "local" for a session.
  async function menuOf(name: string) {
    await userEvent.click(await screen.findByRole("button", { name: `Actions for ${name}` }));
    return ["Rename", "Delete"].map(
      (item) =>
        screen.getByRole("menuitem", { name: item }).getAttribute("aria-disabled") === "true",
    );
  }

  async function edit(params: Partial<FileEditorPanelParams>, content: string) {
    render(editor(params));
    fireEvent.change(await screen.findByDisplayValue(content), { target: { value: "draft" } });
  }

  const sidebar = (selection: "session" | "mac") => (
    <FilesSidebarView
      projectId={1}
      checkoutSessionId={selection === "session" ? 9 : null}
      checkoutChoice={{
        followedSessionId: 9,
        selection:
          selection === "session" ? { kind: "session" } : { kind: "host", hostId: selection },
        onChange: vi.fn(),
      }}
      actions={{ onOpenFile } as never}
    />
  );

  it("refuses to rename or delete in the host's tree a file edited through the session", async () => {
    seedSession();
    await edit({ sessionId: 9, path: "mac.txt" }, "local");
    render(sidebar("mac"));
    expect(await menuOf("mac.txt")).toEqual([true, true]);
  });

  it("refuses in the session's tree a file edited through the host", async () => {
    seedSession();
    await edit({ hostId: "mac", path: "local.txt" }, "mac");
    render(sidebar("session"));
    expect(await menuOf("local.txt")).toEqual([true, true]);
  });

  it("leaves a session in another directory alone", async () => {
    seedSession("/srv/app/.mullion-worktrees/feat");
    await edit({ sessionId: 9, path: "mac.txt" }, "local");
    render(sidebar("mac"));
    expect(await menuOf("mac.txt")).toEqual([false, false]);
  });

  it("refuses in the editor's own tree too", async () => {
    seedSession();
    await edit({ sessionId: 9, path: "mac.txt" }, "local");
    render(<FileEditorPanel params={{ projectId: 1, hostId: "mac" }} panelId="tree" />);
    for (const name of [/^Rename mac\.txt/, /^Delete mac\.txt/]) {
      expect(await screen.findByRole("button", { name })).toBeDisabled();
    }
  });
});

describe("dragging a file across hosts", () => {
  const project = makeProject({ id: 1, cwd: "/repo", hostCwds: { mac: "/srv/app" } } as never);
  const onMac = makeSession({ projectId: 1, cwd: null, resolvedHostId: "mac" } as never);

  it("is refused onto a terminal on another host", () => {
    expect(droppedPathTarget({ hostId: "local" }, onMac, project)).toMatchObject({ ok: false });
  });

  it("resolves against the terminal host's copy of the project", () => {
    const target = droppedPathTarget({ hostId: "mac" }, onMac, project);
    if (!target.ok) throw new Error(target.reason);
    expect(resolveDroppedPath({ projectId: 1, path: "a.ts", rootCwd: "/srv/app" }, target)).toBe(
      "a.ts",
    );
  });

  it("never moves between two hosts' trees", () => {
    const drag = { projectId: 1, sessionId: null, hostId: "mac", path: "d/a.ts" };
    expect(checkMove(drag, { projectId: 1, sessionId: null, hostId: "local" }, "").ok).toBe(false);
    expect(checkMove(drag, { projectId: 1, sessionId: null, hostId: "mac" }, "").ok).toBe(true);
  });
});
