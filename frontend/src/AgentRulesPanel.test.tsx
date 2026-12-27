// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AgentRulesPanel } from "./AgentRulesPanel.js";
import type { AgentRuleTarget } from "./api/index.js";
import { jsonResponse } from "./test/jsonResponse.js";

function makeTarget(overrides: Partial<AgentRuleTarget> = {}): AgentRuleTarget {
  return {
    id: "claude-code:project",
    agent: "claude-code",
    agentLabel: "Claude Code",
    scope: "project",
    fileName: "CLAUDE.md",
    absolutePath: "/repo/CLAUDE.md",
    exists: false,
    size: null,
    mtimeMs: null,
    status: null,
    content: null,
    truncated: false,
    isSymlink: false,
    ...overrides,
  };
}

const CODEX_AGENTS = makeTarget({
  id: "codex:project",
  agent: "codex",
  agentLabel: "Codex",
  fileName: "AGENTS.md",
  absolutePath: "/repo/AGENTS.md",
  exists: true,
  size: 20,
  mtimeMs: 1,
  status: "shadowed",
  content: "base rules",
});

const CODEX_OVERRIDE = makeTarget({
  id: "codex:project:override",
  agent: "codex",
  agentLabel: "Codex",
  fileName: "AGENTS.override.md",
  absolutePath: "/repo/AGENTS.override.md",
  exists: true,
  size: 24,
  mtimeMs: 2,
  status: "active",
  content: "override rules",
});

// Routes a mocked fetch by URL/method — unhandled requests reject loudly,
// same "trap for unexpected requests" convention as the Source Control tests's own
// mockFetch.
function mockFetch(opts: {
  list?: () => Response | Promise<Response>;
  write?: (body: unknown) => Response | Promise<Response>;
  del?: () => Response | Promise<Response>;
}) {
  return vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.includes("/agent-rules") && method === "GET") {
      return Promise.resolve(opts.list ? opts.list() : new Response(null, { status: 200 }));
    }
    if (url.includes("/agent-rules/") && method === "PUT") {
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      return Promise.resolve(opts.write ? opts.write(body) : new Response(null, { status: 500 }));
    }
    if (url.includes("/agent-rules/") && method === "DELETE") {
      return Promise.resolve(opts.del ? opts.del() : new Response(null, { status: 204 }));
    }
    return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
  });
}

describe("AgentRulesPanel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows a loading state before the list resolves", () => {
    vi.stubGlobal("fetch", mockFetch({ list: () => new Promise(() => {}) }));
    render(<AgentRulesPanel params={{ projectId: 1 }} />);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
  });

  // Issue #431, Hermes review on PR #458 — the initial "retrying…" copy
  // implied an automatic retry that never happened. A manual Retry button
  // both fixes the honesty gap and genuinely re-fetches.
  it("offers a manual Retry button on initial load failure, which succeeds on click", async () => {
    let attempt = 0;
    vi.stubGlobal(
      "fetch",
      mockFetch({
        list: () => {
          attempt++;
          if (attempt === 1) return Promise.reject(new Error("network error"));
          return jsonResponse(200, [CODEX_OVERRIDE]);
        },
      }),
    );
    const user = userEvent.setup();
    render(<AgentRulesPanel params={{ projectId: 1 }} />);

    const retryButton = await screen.findByText("Retry");
    expect(screen.getByText("Couldn't load agent rules.")).toBeInTheDocument();

    await user.click(retryButton);

    expect(await screen.findByText("AGENTS.override.md")).toBeInTheDocument();
    expect(attempt).toBe(2);
  });

  it("disables Retry and shows progress while the retry request is pending", async () => {
    let attempt = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal(
      "fetch",
      mockFetch({
        list: async () => {
          attempt++;
          if (attempt === 1) throw new Error("network error");
          await gate;
          return jsonResponse(200, [CODEX_OVERRIDE]);
        },
      }),
    );
    const user = userEvent.setup();
    render(<AgentRulesPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByRole("button", { name: "Retry" }));

    const pending = await screen.findByRole("button", { name: "Retrying…" });
    expect(pending).toBeDisabled();
    expect(pending).toHaveAttribute("aria-busy", "true");
    await user.click(pending);
    expect(attempt).toBe(2);

    release();
    expect(await screen.findByText("AGENTS.override.md")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retrying…" })).toBeNull();
  });

  it("groups targets by agent and marks a shadowed file distinctly from an active one", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch({ list: () => jsonResponse(200, [CODEX_AGENTS, CODEX_OVERRIDE]) }),
    );
    render(<AgentRulesPanel params={{ projectId: 1 }} />);

    expect(await screen.findByText("Codex")).toBeInTheDocument();
    expect(screen.getByText("AGENTS.md")).toBeInTheDocument();
    expect(screen.getByText("AGENTS.override.md")).toBeInTheDocument();
    // Both rows carry their own meta text distinguishing shadowed vs active.
    expect(screen.getByText(/Shadowed/)).toBeInTheDocument();
    expect(screen.getByText(/Active/)).toBeInTheDocument();
  });

  it("selecting a row loads its content into the editor and shows a shadowed notice", async () => {
    vi.stubGlobal("fetch", mockFetch({ list: () => jsonResponse(200, [CODEX_AGENTS]) }));
    const user = userEvent.setup();
    render(<AgentRulesPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByText("AGENTS.md"));
    expect(screen.getByDisplayValue("base rules")).toBeInTheDocument();
    expect(screen.getByText(/already wins/)).toBeInTheDocument();
  });

  it("saves edited content via PUT and reflects the updated target", async () => {
    const fetchMock = mockFetch({
      list: () => jsonResponse(200, [CODEX_OVERRIDE]),
      write: (body) =>
        jsonResponse(200, { ...CODEX_OVERRIDE, content: (body as { content: string }).content }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<AgentRulesPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByText("AGENTS.override.md"));
    const textarea = screen.getByDisplayValue("override rules");
    await user.clear(textarea);
    await user.type(textarea, "new content");

    const saveButton = screen.getByText("Save");
    expect(saveButton).not.toBeDisabled();
    await user.click(saveButton);

    expect(await screen.findByText("Save")).toBeDisabled();
    const putCall = fetchMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === "PUT",
    );
    expect(putCall).toBeDefined();
    expect(JSON.parse((putCall![1] as RequestInit).body as string)).toEqual({
      content: "new content",
      expectedMtimeMs: 2,
    });
  });

  // Issue #431, Hermes review on PR #458 — handleSave used to unconditionally
  // clear `dirty` once the round trip finished, even if the user had typed
  // MORE content in the meantime (a real possibility on a remote-hosted
  // project, where a save can take seconds) — silently marking those extra
  // keystrokes as "saved" when they weren't.
  it("keeps dirty (and Save enabled) if the draft changed again while a save was in flight", async () => {
    let resolveWrite: (res: Response) => void;
    const writePromise = new Promise<Response>((resolve) => {
      resolveWrite = resolve;
    });
    vi.stubGlobal(
      "fetch",
      mockFetch({
        list: () => jsonResponse(200, [CODEX_OVERRIDE]),
        write: () => writePromise,
      }),
    );
    const user = userEvent.setup();
    render(<AgentRulesPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByText("AGENTS.override.md"));
    const textarea = screen.getByDisplayValue("override rules");
    await user.type(textarea, " first edit");
    await user.click(screen.getByText("Save"));
    expect(screen.getByText("Saving…")).toBeInTheDocument();

    // More keystrokes land while the save is still in flight.
    await user.type(textarea, " more");

    resolveWrite!(jsonResponse(200, { ...CODEX_OVERRIDE, content: "override rules first edit" }));
    await screen.findByText("Save");

    // The extra " more" text was never sent, so Save must still be enabled.
    expect(screen.getByText("Save")).not.toBeDisabled();
    expect(screen.getByDisplayValue("override rules first edit more")).toBeInTheDocument();
  });

  // Issue #431, Hermes review on PR #458 (round 6) — handleDelete lacked the
  // same draftRef guard handleSave got; typing during a slow delete round
  // trip used to get silently wiped once the delete resolved.
  it("keeps the draft (doesn't wipe it) if the user kept typing while a delete was in flight", async () => {
    let resolveDelete: (res: Response) => void;
    const deletePromise = new Promise<Response>((resolve) => {
      resolveDelete = resolve;
    });
    vi.stubGlobal(
      "fetch",
      mockFetch({
        list: () => jsonResponse(200, [CODEX_OVERRIDE]),
        del: () => deletePromise,
      }),
    );
    const user = userEvent.setup();
    render(<AgentRulesPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByText("AGENTS.override.md"));
    const deleteButton = screen.getByTitle(/Delete AGENTS\.override\.md\?/);
    await user.click(deleteButton);
    await user.click(deleteButton);
    expect(screen.getByText("Deleting…")).toBeInTheDocument();

    const textarea = screen.getByDisplayValue("override rules");
    await user.type(textarea, " more edits");

    resolveDelete!(new Response(null, { status: 204 }));
    await screen.findByTitle(/Delete AGENTS\.override\.md\?/);

    expect(screen.getByDisplayValue("override rules more edits")).toBeInTheDocument();
  });

  it("deletes an existing file via DELETE, then refetches so the editor (and any sibling's shadow status) reflects the real post-delete state", async () => {
    // Issue #431, Hermes review on PR #458 — a client-side-only patch of
    // the deleted target used to leave a sibling's shadow status stale
    // (e.g. deleting AGENTS.override.md should flip the sibling AGENTS.md
    // row from "shadowed" back to "active", which only a real refetch can
    // reflect). Stateful list mock: the first GET (mount) returns both
    // targets with the override shadowing AGENTS.md; the second GET
    // (post-delete refetch) returns the override as gone and AGENTS.md now
    // active, exactly as the real backend would recompute it.
    let listCallCount = 0;
    vi.stubGlobal(
      "fetch",
      mockFetch({
        list: () => {
          listCallCount++;
          if (listCallCount === 1) {
            return jsonResponse(200, [CODEX_AGENTS, CODEX_OVERRIDE]);
          }
          return jsonResponse(200, [
            { ...CODEX_AGENTS, status: "active" },
            makeTarget({
              id: "codex:project:override",
              agent: "codex",
              agentLabel: "Codex",
              fileName: "AGENTS.override.md",
            }),
          ]);
        },
        del: () => new Response(null, { status: 204 }),
      }),
    );
    const user = userEvent.setup();
    render(<AgentRulesPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByText("AGENTS.override.md"));
    expect(screen.getByText(/Shadowed/)).toBeInTheDocument();
    // ConfirmButton (issue #431, Hermes review on PR #458) requires arming
    // before it fires — same "click again to confirm" pattern as
    // SessionRow's own end-session button.
    const deleteButton = screen.getByTitle(/Delete AGENTS\.override\.md\?/);
    await user.click(deleteButton);
    await user.click(deleteButton);

    expect(await screen.findByPlaceholderText(/doesn't exist yet/)).toBeInTheDocument();
    expect(listCallCount).toBe(2);
    // The sibling row, never directly touched by the delete, now shows the
    // refetched "Active" status instead of a stale "Shadowed".
    await user.click(screen.getByText("AGENTS.md"));
    expect(screen.getByText(/· Active/)).toBeInTheDocument();
  });

  it("shows an error message when saving fails, without losing the draft", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch({
        list: () => jsonResponse(200, [CODEX_OVERRIDE]),
        write: () => jsonResponse(400, { message: "Content is too large" }),
      }),
    );
    const user = userEvent.setup();
    render(<AgentRulesPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByText("AGENTS.override.md"));
    const textarea = screen.getByDisplayValue("override rules");
    await user.type(textarea, " more");
    await user.click(screen.getByText("Save"));

    expect(await screen.findByText("Content is too large")).toBeInTheDocument();
    expect(screen.getByDisplayValue("override rules more")).toBeInTheDocument();
  });

  // Issue #431, Hermes review on PR #458 — delete had no confirmation at
  // all; a single click must not fire it.
  it("requires arming before firing — a single click does not delete", async () => {
    const delSpy = vi.fn(() => new Response(null, { status: 204 }));
    vi.stubGlobal(
      "fetch",
      mockFetch({ list: () => jsonResponse(200, [CODEX_OVERRIDE]), del: delSpy }),
    );
    const user = userEvent.setup();
    render(<AgentRulesPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByText("AGENTS.override.md"));
    await user.click(screen.getByTitle(/Delete AGENTS\.override\.md\?/));
    expect(delSpy).not.toHaveBeenCalled();
  });

  // Issue #431, Hermes review on PR #458 — switching targets used to
  // silently discard an unsaved draft.
  it("blocks switching to another row while dirty, until Discard restores the saved draft", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch({ list: () => jsonResponse(200, [CODEX_AGENTS, CODEX_OVERRIDE]) }),
    );
    const user = userEvent.setup();
    render(<AgentRulesPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByText("AGENTS.md"));
    const textarea = screen.getByDisplayValue("base rules");
    await user.type(textarea, " edited");

    const otherRow = screen.getByText("AGENTS.override.md").closest("button")!;
    expect(otherRow).toBeDisabled();
    await user.click(otherRow);
    expect(screen.getByDisplayValue("base rules edited")).toBeInTheDocument();

    await user.click(screen.getByText("Discard"));
    expect(screen.getByDisplayValue("base rules")).toBeInTheDocument();
    expect(otherRow).not.toBeDisabled();
  });

  it("disables editing and shows a size notice for a truncated (too-large) file", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch({
        list: () =>
          jsonResponse(200, [
            makeTarget({
              exists: true,
              truncated: true,
              size: 600 * 1024,
              status: "active",
              content: null,
            }),
          ]),
      }),
    );
    const user = userEvent.setup();
    render(<AgentRulesPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByText("CLAUDE.md"));
    expect(screen.getByText(/too large to/)).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  // Issue #431, Hermes review on PR #458 — statTarget follows a symlink to
  // show its content, but writeAgentRule refuses to write through one; the
  // panel must not offer an edit whose Save is guaranteed to fail.
  it("shows a symlinked file's content read-only, with Save disabled", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch({
        list: () =>
          jsonResponse(200, [
            makeTarget({
              exists: true,
              status: "active",
              content: "real content on disk",
              isSymlink: true,
            }),
          ]),
      }),
    );
    const user = userEvent.setup();
    render(<AgentRulesPanel params={{ projectId: 1 }} />);

    await user.click(await screen.findByText("CLAUDE.md"));
    expect(screen.getByText(/is a symlink/)).toBeInTheDocument();
    const textarea = screen.getByDisplayValue("real content on disk");
    expect(textarea).toHaveAttribute("readonly");
    expect(screen.getByText("Save")).toBeDisabled();
  });

  it("keeps the draft after a 409, then Overwrite saves and Reload reads the disk", async () => {
    const sent: unknown[] = [];
    let onDisk = CODEX_OVERRIDE;
    vi.stubGlobal(
      "fetch",
      mockFetch({
        list: () => jsonResponse(200, [onDisk]),
        write: (body) => {
          sent.push((body as { expectedMtimeMs?: number }).expectedMtimeMs);
          return sent.at(-1) === undefined
            ? jsonResponse(200, { ...onDisk, mtimeMs: 9 })
            : jsonResponse(409, { message: "changed" });
        },
      }),
    );
    const user = userEvent.setup();
    render(<AgentRulesPanel params={{ projectId: 1 }} />);
    await user.click(await screen.findByText("AGENTS.override.md"));
    const box = screen.getByRole("textbox");
    await user.type(box, " mine");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText(/changed on disk/)).toBeInTheDocument();
    expect(box).toHaveValue("override rules mine");

    await user.click(screen.getByRole("button", { name: "Overwrite" }));
    await waitFor(() => expect(screen.queryByText(/changed on disk/)).toBeNull());
    expect(sent).toEqual([2, undefined]);

    await user.type(box, "!");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText(/changed on disk/);
    expect(sent.at(-1)).toBe(9);
    onDisk = { ...CODEX_OVERRIDE, content: "agent text", mtimeMs: 3 };
    await user.click(screen.getByRole("button", { name: "Reload from disk" }));
    await waitFor(() => expect(box).toHaveValue("agent text"));
    expect(screen.queryByText(/changed on disk/)).toBeNull();
  });
});
