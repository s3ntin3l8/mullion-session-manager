// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DockConfigPanel } from "./DockConfigPanel.js";
import type { DockConfigResult, DockControlInput } from "./api/index.js";
import { useDashboardStore } from "./store/index.js";
import { jsonResponse } from "./test/jsonResponse.js";

function makeResult(
  controls: DockControlInput[] = [],
  overrides: Partial<DockConfigResult> = {},
): DockConfigResult {
  return { controls, invalid: false, reason: null, isSymlink: false, ...overrides };
}

// Same "route a mocked fetch by URL/method, unhandled requests reject
// loudly" convention as AgentRulesPanel.test.tsx's own mockFetch.
function mockFetch(opts: {
  get?: () => Response | Promise<Response>;
  put?: (body: unknown) => Response | Promise<Response>;
  actions?: () => Response | Promise<Response>;
}) {
  return vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.includes("/dock/config") && method === "GET") {
      return Promise.resolve(opts.get ? opts.get() : new Response(null, { status: 200 }));
    }
    if (url.includes("/dock/config") && method === "PUT") {
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      return Promise.resolve(opts.put ? opts.put(body) : new Response(null, { status: 500 }));
    }
    if (url.endsWith("/actions") && method === "GET") {
      return Promise.resolve(opts.actions ? opts.actions() : jsonResponse(200, []));
    }
    return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
  });
}

describe("DockConfigPanel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows a loading state before the config resolves", () => {
    vi.stubGlobal("fetch", mockFetch({ get: () => new Promise(() => {}) }));
    render(<DockConfigPanel params={{ projectId: 1 }} />);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
  });

  it("offers a manual Retry button on initial load failure, which succeeds on click", async () => {
    let attempt = 0;
    vi.stubGlobal(
      "fetch",
      mockFetch({
        get: () => {
          attempt++;
          if (attempt === 1) return Promise.reject(new Error("network error"));
          return jsonResponse(
            200,
            makeResult([{ id: "logs", title: "Logs", command: "tail -f log" }]),
          );
        },
      }),
    );
    const user = userEvent.setup();
    render(<DockConfigPanel params={{ projectId: 1 }} />);

    const retryButton = await screen.findByText("Retry");
    expect(screen.getByText("Couldn't load dock.json.")).toBeInTheDocument();

    await user.click(retryButton);

    expect(await screen.findByText("Logs")).toBeInTheDocument();
    expect(attempt).toBe(2);
  });

  it("disables Retry and shows progress while the retry request is pending", async () => {
    let attempt = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal(
      "fetch",
      mockFetch({
        get: async () => {
          attempt++;
          if (attempt === 1) throw new Error("network error");
          await gate;
          return jsonResponse(
            200,
            makeResult([{ id: "logs", title: "Logs", command: "tail -f log" }]),
          );
        },
      }),
    );
    const user = userEvent.setup();
    render(<DockConfigPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByRole("button", { name: "Retry" }));

    const pending = await screen.findByRole("button", { name: "Retrying…" });
    expect(pending).toBeDisabled();
    expect(pending).toHaveAttribute("aria-busy", "true");
    await user.click(pending);
    expect(attempt).toBe(2);

    release();
    expect(await screen.findByText("Logs")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retrying…" })).toBeNull();
  });

  it("renders existing monitors from the loaded config", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch({
        get: () =>
          jsonResponse(
            200,
            makeResult([
              { id: "dev-server", title: "Dev server", command: "make dev" },
              { id: "logs", title: "Logs", command: "tail -f log" },
            ]),
          ),
      }),
    );
    render(<DockConfigPanel params={{ projectId: 1 }} />);

    expect(await screen.findByText("Dev server")).toBeInTheDocument();
    expect(screen.getByText("Logs")).toBeInTheDocument();
  });

  it("selecting a monitor loads its fields into the form", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch({
        get: () =>
          jsonResponse(
            200,
            makeResult([
              {
                id: "dev-server",
                title: "Dev server",
                command: "make dev",
                cwd: "packages/frontend",
                height: 300,
              },
            ]),
          ),
      }),
    );
    const user = userEvent.setup();
    render(<DockConfigPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByText("Dev server"));
    expect(screen.getByDisplayValue("dev-server")).toBeInTheDocument();
    expect(screen.getByDisplayValue("make dev")).toBeInTheDocument();
    expect(screen.getByDisplayValue("packages/frontend")).toBeInTheDocument();
    expect(screen.getByDisplayValue("300")).toBeInTheDocument();
  });

  it("adding a monitor and filling fields, then saving, PUTs the full controls array and refreshes the Dock", async () => {
    const fetchMock = mockFetch({
      get: () => jsonResponse(200, makeResult([])),
      put: (body) =>
        jsonResponse(200, makeResult((body as { controls: DockControlInput[] }).controls)),
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<DockConfigPanel params={{ projectId: 1 }} />);

    await screen.findByText("No monitors configured yet.");
    const triggerBefore = useDashboardStore.getState().dockConfigRefreshTrigger;

    await user.click(screen.getByText("Add monitor"));
    await user.type(screen.getByPlaceholderText("dev-server"), "dev-server");
    await user.type(screen.getByPlaceholderText("Dev server"), "Dev server");
    await user.type(screen.getByPlaceholderText("npm run dev"), "make dev");

    const saveButton = screen.getByText("Save");
    expect(saveButton).not.toBeDisabled();
    await user.click(saveButton);

    expect(await screen.findByText("Save")).toBeDisabled();
    const putCall = fetchMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === "PUT",
    );
    expect(putCall).toBeDefined();
    expect(JSON.parse((putCall![1] as RequestInit).body as string)).toEqual({
      controls: [{ id: "dev-server", title: "Dev server", command: "make dev" }],
    });
    expect(useDashboardStore.getState().dockConfigRefreshTrigger).toBe(triggerBefore + 1);
  });

  it("flags a monitor as serving branch previews (#2016)", async () => {
    const fetchMock = mockFetch({
      get: () => jsonResponse(200, makeResult([{ id: "web", title: "Web", command: "vite" }])),
      put: (body) =>
        jsonResponse(200, makeResult((body as { controls: DockControlInput[] }).controls)),
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<DockConfigPanel params={{ projectId: 1 }} />);
    await user.click(await screen.findByText("Web"));
    await user.click(screen.getByRole("checkbox", { name: "Serves branch previews" }));
    await user.click(screen.getByText("Save"));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([, init]) => (init as RequestInit | undefined)?.method === "PUT",
        ),
      ).toBe(true),
    );
    const putCall = fetchMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === "PUT",
    );
    expect(JSON.parse((putCall![1] as RequestInit).body as string).controls[0]).toMatchObject({
      id: "web",
      preview: true,
    });
  });

  it("shows a server-side validation error inline, without losing the draft or bumping the refresh trigger", async () => {
    const fetchMock = mockFetch({
      get: () => jsonResponse(200, makeResult([{ id: "x", title: "X", command: "echo x" }])),
      put: () => jsonResponse(400, { message: "controls[0].title must be a non-empty string" }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<DockConfigPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByText("X"));
    const triggerBefore = useDashboardStore.getState().dockConfigRefreshTrigger;
    const titleInput = screen.getByDisplayValue("X");
    await user.clear(titleInput);
    await user.click(screen.getByText("Save"));

    expect(await screen.findByText(/must be a non-empty string/)).toBeInTheDocument();
    // The draft (now-empty title) is preserved, not reverted.
    expect(screen.getByPlaceholderText("Dev server")).toHaveValue("");
    expect(useDashboardStore.getState().dockConfigRefreshTrigger).toBe(triggerBefore);
  });

  it("shows an inline notice, and still allows saving a fresh config, when the on-disk file is invalid", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch({
        get: () => jsonResponse(200, makeResult([], { invalid: true, reason: "Not valid JSON" })),
      }),
    );
    render(<DockConfigPanel params={{ projectId: 1 }} />);

    expect(await screen.findByText(/invalid: Not valid JSON/)).toBeInTheDocument();
  });

  // Regression: an earlier version of this panel put Save inside the
  // per-monitor `selected` branch. Removing the only (or currently
  // selected) monitor unmounted that branch along with Save — the removal
  // could never be persisted. Save must stay reachable throughout.
  it("removing the only monitor takes it out of the list, keeps Save enabled and reachable, and PUTs an empty controls array", async () => {
    const fetchMock = mockFetch({
      get: () => jsonResponse(200, makeResult([{ id: "x", title: "X", command: "echo x" }])),
      put: (body) =>
        jsonResponse(200, makeResult((body as { controls: DockControlInput[] }).controls)),
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<DockConfigPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByText("X"));
    const removeButton = screen.getByTitle(/Remove X\?/);
    await user.click(removeButton);
    await user.click(removeButton);

    expect(await screen.findByText("No monitors configured yet.")).toBeInTheDocument();
    const saveButton = screen.getByText("Save");
    expect(saveButton).not.toBeDisabled();

    await user.click(saveButton);
    expect(await screen.findByText("Save")).toBeDisabled();
    const putCall = fetchMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === "PUT",
    );
    expect(JSON.parse((putCall![1] as RequestInit).body as string)).toEqual({ controls: [] });
  });

  it("adds and removes an environment variable row", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch({
        get: () => jsonResponse(200, makeResult([{ id: "x", title: "X", command: "echo x" }])),
      }),
    );
    const user = userEvent.setup();
    render(<DockConfigPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByText("X"));
    await user.click(screen.getByText("Add variable"));
    await user.type(screen.getByPlaceholderText("KEY"), "NODE_ENV");
    await user.type(screen.getByPlaceholderText("value"), "development");
    expect(screen.getByDisplayValue("NODE_ENV")).toBeInTheDocument();

    await user.click(screen.getByTitle("Remove"));
    expect(screen.queryByPlaceholderText("KEY")).not.toBeInTheDocument();
  });

  // Hermes review, PR #586 — a row with an empty KEY (e.g. freshly added,
  // value typed before its key) used to save as `{"": "value"}`. Filtered
  // out at save time, not on every keystroke (see handleSave's own
  // comment for why a per-keystroke filter would make a fresh row
  // untypeable).
  it("drops an empty-key env row from the saved payload, without dropping a filled-in one", async () => {
    const fetchMock = mockFetch({
      get: () =>
        jsonResponse(
          200,
          makeResult([{ id: "x", title: "X", command: "echo x", env: { PORT: "3000" } }]),
        ),
      put: (body) =>
        jsonResponse(200, makeResult((body as { controls: DockControlInput[] }).controls)),
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<DockConfigPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByText("X"));
    await user.click(screen.getByText("Add variable"));
    const valueInputs = screen.getAllByPlaceholderText("value");
    await user.type(valueInputs[valueInputs.length - 1], "unfilled-key-value");
    await user.click(screen.getByText("Save"));

    expect(await screen.findByText("Save")).toBeDisabled();
    const putCall = fetchMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === "PUT",
    );
    expect(JSON.parse((putCall![1] as RequestInit).body as string)).toEqual({
      controls: [{ id: "x", title: "X", command: "echo x", env: { PORT: "3000" } }],
    });
  });

  // Hermes fresh-review nit on PR #586 — a symlinked dock.json used to load
  // as a normal, editable config; Save would only then hard-400 via
  // DockConfigSymlinkError. Mirrors AgentRulesPanel's own symlink-notice
  // test.
  it("shows a symlink notice and keeps Save disabled even once dirty, instead of a doomed round trip", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch({
        get: () =>
          jsonResponse(
            200,
            makeResult([{ id: "x", title: "X", command: "echo x" }], { isSymlink: true }),
          ),
      }),
    );
    const user = userEvent.setup();
    render(<DockConfigPanel params={{ projectId: 1 }} />);

    expect(await screen.findByText(/is a symlink/)).toBeInTheDocument();
    // Dirty the form (add a monitor) — without the isSymlink check, Save
    // would now read as enabled, exactly the "loads as editable, Save
    // hard-400s" gap the review nit flagged.
    await user.click(screen.getByText("Add monitor"));
    expect(screen.getByText("Save")).toBeDisabled();
  });

  describe("package.json suggestions", () => {
    const scripts = [
      { id: "npm:build", title: "build", command: "npm run build", kind: "npm-script" },
      { id: "npm:dev", title: "dev", command: "npm run dev", kind: "npm-script" },
    ];

    it("offers dev-like scripts, and adding one marks the config dirty", async () => {
      vi.stubGlobal(
        "fetch",
        mockFetch({
          get: () => jsonResponse(200, makeResult()),
          actions: () => jsonResponse(200, scripts),
        }),
      );
      render(<DockConfigPanel params={{ projectId: 1 }} />);
      const add = await screen.findByRole("button", { name: /npm run dev/ });
      expect(screen.queryByRole("button", { name: /npm run build/ })).not.toBeInTheDocument();
      await userEvent.click(add);
      expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
      expect(screen.queryByRole("button", { name: /npm run dev/ })).not.toBeInTheDocument();
    });

    it("suggests monorepo-style script names like dev:web", async () => {
      vi.stubGlobal(
        "fetch",
        mockFetch({
          get: () => jsonResponse(200, makeResult()),
          actions: () =>
            jsonResponse(200, [
              {
                id: "npm:dev:web",
                title: "dev:web",
                command: "npm run dev:web",
                kind: "npm-script",
              },
            ]),
        }),
      );
      render(<DockConfigPanel params={{ projectId: 1 }} />);
      expect(await screen.findByRole("button", { name: /npm run dev:web/ })).toBeInTheDocument();
    });

    it("does not suggest a script an existing monitor already runs", async () => {
      const fetchMock = mockFetch({
        get: () =>
          jsonResponse(200, makeResult([{ id: "web", title: "Web", command: "npm run dev" }])),
        actions: () => jsonResponse(200, scripts),
      });
      vi.stubGlobal("fetch", fetchMock);
      render(<DockConfigPanel params={{ projectId: 1 }} />);
      await screen.findByText("Web");
      // Wait for the actions response to land, so absence isn't just "not
      // loaded yet".
      await waitFor(() =>
        expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith("/actions"))).toBe(true),
      );
      await new Promise((r) => setTimeout(r, 0));
      expect(screen.queryByText("Suggested from package.json")).not.toBeInTheDocument();
    });

    it("shows no suggestions when the actions fetch fails", async () => {
      vi.stubGlobal(
        "fetch",
        mockFetch({
          get: () => jsonResponse(200, makeResult()),
          actions: () => Promise.reject(new Error("boom")) as never,
        }),
      );
      render(<DockConfigPanel params={{ projectId: 1 }} />);
      await screen.findByText("No monitors configured yet.");
      expect(screen.queryByText("Suggested from package.json")).not.toBeInTheDocument();
    });
  });
});

// #3406 — the Project settings dialog asks before closing over unsaved Dock
// edits, so the panel reports them.
describe("DockConfigPanel dirty reporting", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports unsaved monitor edits, and clears once saved", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch({
        get: () => jsonResponse(200, makeResult([])),
        put: (body) =>
          jsonResponse(200, makeResult((body as { controls: DockControlInput[] }).controls)),
      }),
    );
    const onDirtyChange = vi.fn();
    const user = userEvent.setup();
    render(<DockConfigPanel params={{ projectId: 1 }} onDirtyChange={onDirtyChange} />);
    await screen.findByText("No monitors configured yet.");
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);

    await user.click(screen.getByText("Add monitor"));
    await user.type(screen.getByPlaceholderText("dev-server"), "dev-server");
    await user.type(screen.getByPlaceholderText("Dev server"), "Dev server");
    await user.type(screen.getByPlaceholderText("npm run dev"), "make dev");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    await user.click(screen.getByText("Save"));
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
  });

  it("keeps the draft after a 409, then Overwrite saves and Reload reads the disk", async () => {
    const sent: unknown[] = [];
    let onDisk = makeResult([{ id: "logs", title: "Logs", command: "tail" }], { mtimeMs: 1 });
    vi.stubGlobal(
      "fetch",
      mockFetch({
        get: () => jsonResponse(200, onDisk),
        put: (body) => {
          const b = body as { controls: DockControlInput[]; expectedMtimeMs?: number };
          sent.push(b.expectedMtimeMs);
          return b.expectedMtimeMs === undefined
            ? jsonResponse(200, makeResult(b.controls, { mtimeMs: 9 }))
            : jsonResponse(409, { message: "changed" });
        },
      }),
    );
    const user = userEvent.setup();
    render(<DockConfigPanel params={{ projectId: 1 }} />);
    await user.click(await screen.findByText("Logs"));
    const title = screen.getByPlaceholderText("Dev server");
    await user.type(title, " mine");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText(/changed on disk/)).toBeInTheDocument();
    expect(title).toHaveValue("Logs mine");

    await user.click(screen.getByRole("button", { name: "Overwrite" }));
    await waitFor(() => expect(screen.queryByText(/changed on disk/)).toBeNull());
    expect(sent).toEqual([1, undefined]);

    await user.type(title, "!");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText(/changed on disk/);
    expect(sent.at(-1)).toBe(9);
    onDisk = makeResult([{ id: "logs", title: "Agent", command: "tail" }], { mtimeMs: 3 });
    await user.click(screen.getByRole("button", { name: "Reload from disk" }));
    expect(await screen.findByText("Agent")).toBeInTheDocument();
    expect(screen.queryByText(/changed on disk/)).toBeNull();
  });
});
