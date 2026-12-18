// @vitest-environment jsdom
// Issue #3997 — the subagent conversation view, opened from a chip.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api, ApiError, type SubagentTranscriptPage, type SubagentInfo } from "../api/index.js";
import { Chips } from "./Chips.js";

const SUBAGENT: SubagentInfo = {
  agentId: "agent-1",
  agentType: "code-reviewer",
  startedAt: Date.now() - 60_000,
  endedAt: null,
  summary: "Reviewed it.",
  fileChanges: 1,
  toolFailures: 0,
  eventCount: 1,
  hasTranscript: true,
};

function page(over: Partial<SubagentTranscriptPage> = {}): SubagentTranscriptPage {
  return {
    entries: [
      { seq: 1, role: "user", text: "Review the diff", ts: null },
      { seq: 2, role: "assistant", text: "<b>Looks</b> fine", ts: null },
      { seq: 3, role: "tool", text: "Read a.ts", ts: null, truncated: true },
    ],
    nextSeq: 3,
    more: false,
    file: "f1",
    ...over,
  };
}

// Chip expand state is a module-level Set keyed by session, so each test gets its own id.
let sessionId = 100;

function renderChips(subagent: SubagentInfo = SUBAGENT) {
  return render(
    <Chips
      sessionId={sessionId}
      showSubagentsRow
      subagents={[subagent]}
      showBackgroundTasksRow={false}
      outstandingBackgroundTasks={[]}
    />,
  );
}

async function openView() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /code-reviewer/ }));
  await user.click(screen.getByRole("button", { name: "View conversation" }));
  return user;
}

let getTranscript: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  sessionId++;
  localStorage.clear();
  getTranscript = vi.spyOn(api, "getSubagentTranscript");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SubagentTranscript", () => {
  it("offers the view only when a transcript is available", async () => {
    const user = userEvent.setup();
    renderChips({ ...SUBAGENT, hasTranscript: false });
    await user.click(screen.getByRole("button", { name: /code-reviewer/ }));
    expect(screen.queryByRole("button", { name: "View conversation" })).toBeNull();
  });

  it("shows loading, then entries as text, not HTML", async () => {
    let release!: (p: SubagentTranscriptPage) => void;
    getTranscript.mockReturnValue(new Promise((resolve) => (release = resolve)));
    renderChips();
    await openView();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText("Loading conversation…")).toBeTruthy();
    release(page());
    expect(await screen.findByText("Review the diff")).toBeTruthy();
    expect(screen.getByText("<b>Looks</b> fine")).toBeTruthy();
    expect(document.querySelector(".subagent-transcript-text b")).toBeNull();
    expect(screen.getByText("(shortened)")).toBeTruthy();
    expect(getTranscript).toHaveBeenCalledWith(sessionId, "agent-1", 0);
  });

  it("loads more from the cursor and appends", async () => {
    getTranscript
      .mockResolvedValueOnce(page({ more: true, nextSeq: 3 }))
      .mockResolvedValueOnce(
        page({ entries: [{ seq: 4, role: "assistant", text: "Done", ts: null }], nextSeq: 4 }),
      );
    renderChips();
    const user = await openView();
    await user.click(await screen.findByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Done")).toBeTruthy();
    expect(screen.getByText("Review the diff")).toBeTruthy();
    expect(getTranscript).toHaveBeenLastCalledWith(sessionId, "agent-1", 3);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("refreshes a running subagent from the cursor; a finished one has no refresh", async () => {
    getTranscript
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(
        page({ entries: [{ seq: 4, role: "assistant", text: "Newer", ts: null }], nextSeq: 4 }),
      );
    renderChips();
    const user = await openView();
    await screen.findByText("Review the diff");
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("Newer")).toBeTruthy();
    cleanup();
    sessionId++;

    getTranscript.mockResolvedValue(page());
    renderChips({ ...SUBAGENT, endedAt: Date.now() - 1000 });
    // A finished subagent sits behind the "done" toggle.
    await userEvent.setup().click(screen.getByRole("button", { name: /1 done/ }));
    await openView();
    await screen.findByText("Review the diff");
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
  });

  it("restarts from the top when the transcript file changed", async () => {
    getTranscript
      .mockResolvedValueOnce(page({ more: true }))
      .mockResolvedValueOnce(page({ file: "f2", entries: [], nextSeq: 0 }))
      .mockResolvedValueOnce(
        page({
          file: "f2",
          entries: [{ seq: 1, role: "user", text: "Fresh start", ts: null }],
          nextSeq: 1,
        }),
      );
    renderChips();
    const user = await openView();
    await user.click(await screen.findByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Fresh start")).toBeTruthy();
    expect(screen.queryByText("Review the diff")).toBeNull();
  });

  it("shows the empty and error states, and retries", async () => {
    getTranscript
      .mockResolvedValueOnce(page({ entries: [], nextSeq: 0 }))
      .mockRejectedValueOnce(new ApiError("this subagent has no readable transcript", 404))
      .mockResolvedValueOnce(page());
    renderChips();
    await openView();
    expect(await screen.findByText("Nothing here yet.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText(/no readable transcript/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Review the diff")).toBeTruthy();
  });

  it("keeps what was read when a later page fails", async () => {
    getTranscript
      .mockResolvedValueOnce(page({ more: true }))
      .mockRejectedValueOnce(new Error("boom"));
    renderChips();
    const user = await openView();
    await user.click(await screen.findByRole("button", { name: "Load more" }));
    expect(await screen.findByText("boom")).toBeTruthy();
    expect(screen.getByText("Review the diff")).toBeTruthy();
  });

  it("closes on Escape and returns focus to the control that opened it", async () => {
    getTranscript.mockResolvedValue(page());
    renderChips();
    const user = await openView();
    await screen.findByText("Review the diff");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "View conversation" }));
  });

  it("renders outside the container it was opened from, and keeps focus on Load more while busy", async () => {
    getTranscript.mockResolvedValueOnce(page({ more: true }));
    const { container } = renderChips();
    const user = await openView();
    const dialog = await screen.findByRole("dialog");
    expect(container.contains(dialog)).toBe(false);
    let release: (p: SubagentTranscriptPage) => void = () => {};
    getTranscript.mockReturnValueOnce(new Promise((r) => (release = r)));
    const more = await screen.findByRole("button", { name: "Load more" });
    await user.click(more);
    const busy = screen.getByRole("button", { name: "Loading…" });
    expect(busy.hasAttribute("disabled")).toBe(false);
    expect(busy.getAttribute("aria-disabled")).toBe("true");
    release(page({ entries: [], more: false }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Loading…" })).toBeNull());
  });
});
