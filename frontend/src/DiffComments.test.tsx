// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChangesSection } from "./git/ChangesSection.js";
import { FileChanges } from "./session-row/FileChanges.js";
import { useDashboardStore } from "./store/index.js";
import { useDiffCommentsStore } from "./store/diffComments.js";
import { api } from "./api/index.js";
import type * as ApiModule from "./api/index.js";
import { makeProject, makeSession } from "./test/fixtures.js";

vi.mock("./api/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getProjectGitFileDiff: vi.fn(),
      getSessionGitFileDiff: vi.fn(),
      queuePrompt: vi.fn(),
    },
  };
});
const m = vi.mocked(api);

const PATCH = [
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -1,3 +1,3 @@",
  " one",
  "-two",
  "+TWO",
  " three",
  "@@ -20,1 +20,1 @@",
  " twenty",
].join("\n");

const agent = (id: number, name: string, extra = {}) =>
  makeSession({ id, projectId: 1, name, cwd: "/repo", canQueuePrompts: true, ...extra });

function seed(
  sessions = [agent(1, "alpha"), agent(2, "beta")],
  activePanelId: string | null = null,
) {
  useDashboardStore.setState({
    projects: [makeProject({ id: 1, cwd: "/repo", hostId: "local" })],
    sessions,
    activePanelId,
    gitStatuses: {
      1: {
        branch: "main",
        hash: "abc",
        ahead: 0,
        behind: 0,
        files: [
          { path: "a.ts", status: "M" },
          { path: "b.ts", status: "M" },
        ],
        isClean: false,
        hasConflicts: false,
      },
    },
    sessionGitStatuses: {},
    gitProblems: {},
    toasts: [],
  } as never);
}

const user = () => userEvent.setup();
const line = (name: RegExp) => screen.getByRole("button", { name });

async function openFile(u: ReturnType<typeof user>, file: string) {
  await u.click(screen.getByTitle(file));
  await screen.findByRole("button", { name: /Line 1: [-+ ]?one/ });
}

beforeEach(() => {
  useDiffCommentsStore.setState({ byCheckout: {}, sending: {} });
  m.getProjectGitFileDiff.mockResolvedValue({ patch: PATCH } as never);
  m.queuePrompt.mockResolvedValue({} as never);
  seed();
});
afterEach(() => vi.clearAllMocks());

function renderChanges() {
  return render(<ChangesSection projectId={1} onEditFile={vi.fn()} />);
}

async function comment(u: ReturnType<typeof user>, lineName: RegExp, text: string) {
  await u.click(line(lineName));
  await u.type(screen.getByRole("textbox", { name: /Comment on/ }), text);
  await u.click(screen.getByRole("button", { name: "Add comment" }));
}

describe("commenting on diff lines", () => {
  it("adds a comment on one line and lists it with its range", async () => {
    const u = user();
    renderChanges();
    await openFile(u, "a.ts");
    await comment(u, /Line 1: [-+ ]?one/, "rename this");
    const bar = screen.getByRole("region", { name: "Pending review comments" });
    expect(within(bar).getByText("a.ts:1")).toBeTruthy();
    expect(within(bar).getByText("rename this")).toBeTruthy();
    expect(line(/Line 1: [-+ ]?one/).className).toContain("session-diff-line--commented");
  });

  it("extends to a range with shift-click, and removed lines use their old number", async () => {
    const u = user();
    renderChanges();
    await openFile(u, "a.ts");
    await u.click(line(/Removed line 2: [-+ ]?two/));
    await u.keyboard("{Shift>}");
    await u.click(line(/Line 2: [-+ ]?TWO/));
    await u.keyboard("{/Shift}");
    expect(screen.getByRole("textbox", { name: /Comment on a.ts:2$/ })).toBeTruthy();
    await u.type(screen.getByRole("textbox"), "swap");
    await u.click(screen.getByRole("button", { name: "Add comment" }));
    expect(screen.getByText("a.ts:2")).toBeTruthy();
    const quoted = useDiffCommentsStore.getState().byCheckout;
    expect(Object.values(quoted)[0][0].lines.map((l) => l.type)).toEqual(["del", "add"]);
  });

  it("never extends across a hunk boundary", async () => {
    const u = user();
    renderChanges();
    await openFile(u, "a.ts");
    await u.click(line(/Line 3: [-+ ]?three/));
    expect(screen.getByRole("button", { name: "Include the line below" })).toHaveProperty(
      "disabled",
      true,
    );
    await u.keyboard("{Shift>}");
    await u.click(line(/Line 20: [-+ ]?twenty/));
    await u.keyboard("{/Shift}");
    // The click started a fresh selection instead of spanning the gap.
    expect(screen.getByRole("textbox", { name: /Comment on a.ts:20$/ })).toBeTruthy();
  });

  it("works from the keyboard: arrows move, shift+arrow extends, Enter selects, Escape cancels", async () => {
    const u = user();
    renderChanges();
    await openFile(u, "a.ts");
    line(/Line 1: [-+ ]?one/).focus();
    await u.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(line(/Removed line 2: [-+ ]?two/));
    await u.keyboard("{Shift>}{ArrowDown}{/Shift}");
    // The range is built, with focus still on the diff; Enter goes to the comment.
    expect(screen.getByRole("textbox", { name: /Comment on a.ts:2$/ })).toBeTruthy();
    expect(document.activeElement).toBe(line(/Line 2: [-+ ]?TWO/));
    await u.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("textbox"));
    await u.keyboard("{Escape}");
    expect(screen.queryByRole("textbox")).toBeNull();
    // Back on the line the selection started from.
    expect(document.activeElement).toBe(line(/Removed line 2: [-+ ]?two/));
  });

  it("grows the range with the composer's line buttons (no modifier key needed)", async () => {
    const u = user();
    renderChanges();
    await openFile(u, "a.ts");
    await u.click(line(/Removed line 2: [-+ ]?two/));
    await u.click(screen.getByRole("button", { name: "Include the line above" }));
    await u.click(screen.getByRole("button", { name: "Include the line below" }));
    await u.type(screen.getByRole("textbox"), "x");
    await u.click(screen.getByRole("button", { name: "Add comment" }));
    expect(screen.getByText("a.ts:1-2")).toBeTruthy();
  });

  it("keeps comments when the file is closed, across files, and lets them be edited and removed", async () => {
    const u = user();
    renderChanges();
    await openFile(u, "a.ts");
    await comment(u, /Line 1: [-+ ]?one/, "first");
    await u.click(screen.getByTitle("a.ts")); // close the diff
    expect(screen.queryByRole("button", { name: /Line 1: [-+ ]?one/ })).toBeNull();
    await openFile(u, "b.ts");
    await comment(u, /Line 3: [-+ ]?three/, "second");
    expect(screen.getByText("2 comments to send")).toBeTruthy();

    await u.click(screen.getByRole("button", { name: "Edit comment on b.ts:3" }));
    const box = screen.getByRole("textbox", { name: /Edit comment on b.ts:3/ });
    await u.clear(box);
    await u.type(box, "second, reworded");
    await u.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByText("second, reworded")).toBeTruthy();

    await u.click(screen.getByRole("button", { name: "Remove comment on a.ts:1" }));
    expect(screen.queryByText("first")).toBeNull();
    expect(screen.getByText("1 comment to send")).toBeTruthy();
  });

  it("keeps keyboard focus after saving, cancelling and removing a comment", async () => {
    const u = user();
    renderChanges();
    await openFile(u, "a.ts");
    await comment(u, /Line 1: [-+ ]?one/, "first");
    await comment(u, /Line 3: [-+ ]?three/, "third");
    const editFirst = () => screen.getByRole("button", { name: /Edit comment on a.ts:1$/ });
    await u.click(editFirst());
    await u.keyboard("{Escape}");
    expect(document.activeElement).toBe(editFirst());
    await u.click(editFirst());
    await u.click(screen.getByRole("button", { name: "Save" }));
    expect(document.activeElement).toBe(editFirst());
    await u.click(screen.getByRole("button", { name: /Remove comment on a.ts:1$/ }));
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.getAttribute("aria-label")).toMatch(/a.ts:3$/);
  });

  it("does not turn a text selection (copying) into a comment", async () => {
    const u = user();
    renderChanges();
    await openFile(u, "a.ts");
    const spy = vi
      .spyOn(window, "getSelection")
      .mockReturnValue({ toString: () => "one" } as never);
    await u.click(line(/Line 1: [-+ ]?one/));
    spy.mockRestore();
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});

describe("sending the comments", () => {
  async function withComment(u: ReturnType<typeof user>) {
    renderChanges();
    await openFile(u, "a.ts");
    await comment(u, /Removed line 2: [-+ ]?two/, "keep it");
  }

  it("offers only live agents of this checkout, defaulting to the focused one", async () => {
    seed(
      [
        agent(1, "alpha"),
        agent(2, "beta"),
        agent(3, "elsewhere", { cwd: "/repo/.mullion-worktrees/x" }),
        agent(4, "remote", { resolvedHostId: "mac" }),
        agent(5, "gone", { status: "exited" }),
        agent(6, "plain shell", { canQueuePrompts: false }),
      ],
      "session-2",
    );
    await withComment(user());
    const select = screen.getByRole("combobox", { name: "Send to" }) as HTMLSelectElement;
    expect([...select.options].map((o) => o.text)).toEqual(["alpha", "beta"]);
    expect(select.value).toBe("2");
  });

  it("sends one message to the picked session and clears only after it is accepted", async () => {
    const u = user();
    let accept!: () => void;
    m.queuePrompt.mockReturnValue(new Promise((r) => (accept = () => r({} as never))) as never);
    await withComment(u);
    await u.selectOptions(screen.getByRole("combobox", { name: "Send to" }), "2");
    await u.click(screen.getByRole("button", { name: "Send 1 comment" }));
    expect(m.queuePrompt).toHaveBeenCalledTimes(1);
    const [id, text] = m.queuePrompt.mock.calls[0];
    expect(id).toBe(2);
    expect(text).toContain("a.ts:2 (removed)\n> [removed @2] two\n\nkeep it");
    // Still pending while the request is in flight.
    expect(screen.getByText("keep it")).toBeTruthy();
    accept();
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Pending review comments" })).toBeNull(),
    );
  });

  it("sends only once when two bars for the same checkout are mounted", async () => {
    const u = user();
    m.queuePrompt.mockReturnValue(new Promise(() => {}) as never);
    await withComment(u);
    render(<ChangesSection projectId={1} onEditFile={vi.fn()} />);
    const sends = screen.getAllByRole("button", { name: "Send 1 comment" });
    expect(sends).toHaveLength(2);
    await u.click(sends[0]);
    expect(m.queuePrompt).toHaveBeenCalledTimes(1);
    // The second bar sees the shared flag too, not just the one that was clicked.
    const sending = screen.getAllByRole("button", { name: /Sending/ });
    expect(sending).toHaveLength(2);
    for (const b of sending) expect((b as HTMLButtonElement).disabled).toBe(true);
    const edits = screen.getAllByRole("button", { name: /^Edit comment/ });
    expect(edits).toHaveLength(2);
    for (const b of edits) expect((b as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps every comment and says why when the API refuses", async () => {
    const u = user();
    m.queuePrompt.mockRejectedValue(new Error("Session is busy"));
    await withComment(u);
    await u.click(screen.getByRole("button", { name: "Send 1 comment" }));
    expect(await screen.findByText("Session is busy")).toBeTruthy();
    expect(screen.getByText("keep it")).toBeTruthy();
  });

  it("cannot send with nobody to send to", async () => {
    seed([agent(1, "exited", { status: "exited" })]);
    await withComment(user());
    expect(screen.getByRole("button", { name: "Send 1 comment" })).toHaveProperty("disabled", true);
    expect(screen.getByText(/nobody to send to/)).toBeTruthy();
  });

  it("refuses a message over 32 KiB and says so", async () => {
    const u = user();
    renderChanges();
    await openFile(u, "a.ts");
    await u.click(line(/Line 1: [-+ ]?one/));
    // Typing 33k characters one by one is slow; paste them.
    await u.click(screen.getByRole("textbox"));
    await u.paste("x".repeat(33 * 1024));
    await u.click(screen.getByRole("button", { name: "Add comment" }));
    expect(screen.getByRole("button", { name: "Send 1 comment" })).toHaveProperty("disabled", true);
    expect(screen.getByText(/Too large to send \(34 KiB; the limit is 32 KiB\)/)).toBeTruthy();
  });
});

describe("from a session row's file chips", () => {
  it("comments on the session's diff and shares the pending list with the Git view", async () => {
    const u = user();
    vi.mocked(api.getSessionGitFileDiff).mockResolvedValue({ patch: PATCH } as never);
    render(
      <FileChanges
        sessionId={1}
        fileChanges={[{ path: "a.ts", action: "modify", count: 1, lastSeq: 1 }]}
        hiddenFileChanges={[]}
      />,
    );
    await u.click(screen.getByTitle("a.ts"));
    await comment(u, /Line 1: [-+ ]?one/, "from the row");
    expect(screen.getByRole("region", { name: "Pending review comments" })).toBeTruthy();
    // Same checkout (the project's), so the Git view lists it too.
    render(<ChangesSection projectId={1} onEditFile={vi.fn()} />);
    expect(screen.getAllByText("from the row")).toHaveLength(2);
  });
});
