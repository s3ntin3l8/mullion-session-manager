// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueuedPromptsModal } from "./QueuedPromptsModal.js";
import type { QueuedPrompt, Session } from "./api/index.js";
import { api } from "./api/index.js";
import {
  __resetQueuedPromptCountsForTests,
  getQueuedPromptCount,
} from "./lib/queuedPromptCounts.js";

vi.mock("./api/index.js", () => ({
  api: {
    listQueuedPrompts: vi.fn(),
    queuePrompt: vi.fn(),
    updateQueuedPrompt: vi.fn(),
    deleteQueuedPrompt: vi.fn(),
  },
}));

const BASE_SESSION = {
  id: 7,
  projectId: 1,
  name: "claude",
  command: "claude",
  status: "active",
  hookEmits: ["stop"],
} as unknown as Session;

function makePrompt(overrides: Partial<QueuedPrompt> = {}): QueuedPrompt {
  return {
    id: "m1",
    source: "human",
    text: "Run the tests",
    status: "queued",
    createdAt: Date.now() - 60_000,
    expiresAt: Date.now() + 86_400_000,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetQueuedPromptCountsForTests();
});

describe("QueuedPromptsModal", () => {
  it("lists waiting items, future notBefore time, source badge, and refusal/expiry reasons", async () => {
    const future = Date.now() + 15 * 60_000;
    vi.mocked(api.listQueuedPrompts).mockResolvedValue({
      messages: [
        makePrompt({ id: "m1", text: "Follow up on lint" }),
        makePrompt({ id: "m2", source: "system", text: "PR checks passed", notBefore: future }),
        makePrompt({
          id: "m3",
          status: "refused",
          text: "Old prompt",
          reason: "session ended",
        }),
        makePrompt({
          id: "m4",
          status: "expired",
          text: "Stale prompt",
          reason: "TTL exceeded",
        }),
      ],
    });

    render(<QueuedPromptsModal session={BASE_SESSION} onClose={vi.fn()} />);

    expect(await screen.findByText("Follow up on lint")).toBeInTheDocument();
    expect(screen.getByText("PR checks passed")).toBeInTheDocument();
    expect(screen.getByText("system")).toBeInTheDocument();
    expect(screen.getByText(/After /)).toBeInTheDocument();
    expect(screen.getByText("session ended")).toBeInTheDocument();
    expect(screen.getByText("TTL exceeded")).toBeInTheDocument();
    // The badge count syncs through an effect after the list renders: wait for it.
    await waitFor(() => expect(getQueuedPromptCount(BASE_SESSION.id)).toBe(2));
  });

  it("queues a new prompt via button and Ctrl+Enter and updates the count", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listQueuedPrompts).mockResolvedValue({ messages: [] });
    vi.mocked(api.queuePrompt)
      .mockResolvedValueOnce(makePrompt({ id: "n1", text: "First follow-up" }))
      .mockResolvedValueOnce(makePrompt({ id: "n2", text: "Second follow-up" }));

    render(<QueuedPromptsModal session={BASE_SESSION} onClose={vi.fn()} />);
    await screen.findByText("No prompts waiting.");

    const composer = screen.getByPlaceholderText("Write a follow-up prompt…");
    await user.type(composer, "First follow-up");
    await user.click(screen.getByRole("button", { name: "Queue" }));

    expect(await screen.findByText("First follow-up")).toBeInTheDocument();
    expect(api.queuePrompt).toHaveBeenCalledWith(BASE_SESSION.id, "First follow-up");
    await waitFor(() => expect(getQueuedPromptCount(BASE_SESSION.id)).toBe(1));

    await user.type(composer, "Second follow-up{Control>}{Enter}{/Control}");
    expect(await screen.findByText("Second follow-up")).toBeInTheDocument();
    await waitFor(() => expect(getQueuedPromptCount(BASE_SESSION.id)).toBe(2));
  });

  it("edits a queued item inline; Escape cancels edit without closing modal", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    vi.mocked(api.listQueuedPrompts).mockResolvedValue({
      messages: [makePrompt({ id: "m1", text: "Initial text" })],
    });
    vi.mocked(api.updateQueuedPrompt).mockResolvedValue(
      makePrompt({ id: "m1", text: "Updated text" }),
    );

    render(<QueuedPromptsModal session={BASE_SESSION} onClose={onClose} />);
    await screen.findByText("Initial text");

    await user.click(screen.getByRole("button", { name: "Edit prompt" }));
    screen.getByRole("textbox", { name: "Edit queued prompt" });
    await user.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText("Initial text")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit prompt" })).toHaveFocus();

    await user.click(screen.getByRole("button", { name: "Edit prompt" }));
    const editBox2 = screen.getByRole("textbox", { name: "Edit queued prompt" });
    await user.clear(editBox2);
    await user.type(editBox2, "Updated text");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Updated text")).toBeInTheDocument();
    expect(api.updateQueuedPrompt).toHaveBeenCalledWith(BASE_SESSION.id, "m1", "Updated text");
    expect(screen.getByRole("button", { name: "Edit prompt" })).toHaveFocus();
  });

  it("deletes a queued item and clears the waiting count", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listQueuedPrompts).mockResolvedValue({
      messages: [makePrompt({ id: "m1", text: "Remove me" })],
    });
    vi.mocked(api.deleteQueuedPrompt).mockResolvedValue(undefined);

    render(<QueuedPromptsModal session={BASE_SESSION} onClose={vi.fn()} />);
    await screen.findByText("Remove me");
    await waitFor(() => expect(getQueuedPromptCount(BASE_SESSION.id)).toBe(1));

    await user.click(screen.getByRole("button", { name: "Delete prompt" }));
    await waitFor(() => expect(screen.queryByText("Remove me")).not.toBeInTheDocument());
    expect(api.deleteQueuedPrompt).toHaveBeenCalledWith(BASE_SESSION.id, "m1");
    await waitFor(() => expect(getQueuedPromptCount(BASE_SESSION.id)).toBe(0));
    expect(screen.getByPlaceholderText("Write a follow-up prompt…")).toHaveFocus();
  });

  it("keeps a prompt queued while the initial list fetch is still in flight", async () => {
    const user = userEvent.setup();
    let resolveList!: (val: { messages: QueuedPrompt[] }) => void;
    vi.mocked(api.listQueuedPrompts).mockReturnValue(
      new Promise((resolve) => {
        resolveList = resolve;
      }),
    );
    vi.mocked(api.queuePrompt).mockResolvedValueOnce(makePrompt({ id: "new", text: "New item" }));

    render(<QueuedPromptsModal session={BASE_SESSION} onClose={vi.fn()} />);

    const composer = screen.getByPlaceholderText("Write a follow-up prompt…");
    await user.type(composer, "New item");
    await user.click(screen.getByRole("button", { name: "Queue" }));
    expect(await screen.findByText("New item")).toBeInTheDocument();

    resolveList({ messages: [makePrompt({ id: "old", text: "Old item" })] });
    expect(await screen.findByText("Old item")).toBeInTheDocument();
    expect(screen.getByText("New item")).toBeInTheDocument();
    await waitFor(() => expect(getQueuedPromptCount(BASE_SESSION.id)).toBe(2));
  });

  it("does not resurrect a prompt deleted while the initial list fetch is still in flight", async () => {
    const user = userEvent.setup();
    let resolveList!: (val: { messages: QueuedPrompt[] }) => void;
    vi.mocked(api.listQueuedPrompts).mockReturnValue(
      new Promise((resolve) => {
        resolveList = resolve;
      }),
    );
    const created = makePrompt({ id: "new", text: "New item" });
    vi.mocked(api.queuePrompt).mockResolvedValueOnce(created);
    vi.mocked(api.deleteQueuedPrompt).mockResolvedValueOnce(undefined);

    render(<QueuedPromptsModal session={BASE_SESSION} onClose={vi.fn()} />);

    const composer = screen.getByPlaceholderText("Write a follow-up prompt…");
    await user.type(composer, "New item");
    await user.click(screen.getByRole("button", { name: "Queue" }));
    expect(await screen.findByText("New item")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Delete prompt" }));
    await waitFor(() => expect(screen.queryByText("New item")).not.toBeInTheDocument());

    // Simulate the initial GET returning a snapshot taken between POST and DELETE.
    resolveList({ messages: [makePrompt({ id: "old", text: "Old item" }), created] });
    expect(await screen.findByText("Old item")).toBeInTheDocument();
    expect(screen.queryByText("New item")).not.toBeInTheDocument();
    await waitFor(() => expect(getQueuedPromptCount(BASE_SESSION.id)).toBe(1));
  });

  it("moves focus to Close when deleting a queued item in an ended session", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listQueuedPrompts).mockResolvedValue({
      messages: [makePrompt({ id: "m1", text: "Leftover prompt" })],
    });
    vi.mocked(api.deleteQueuedPrompt).mockResolvedValue(undefined);

    render(
      <QueuedPromptsModal session={{ ...BASE_SESSION, status: "killed" }} onClose={vi.fn()} />,
    );
    await screen.findByText("Leftover prompt");

    await user.click(screen.getByRole("button", { name: "Delete prompt" }));
    await waitFor(() => expect(screen.queryByText("Leftover prompt")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
  });

  it("does not overwrite a prompt edited while the initial list fetch is still in flight", async () => {
    const user = userEvent.setup();
    let resolveList!: (val: { messages: QueuedPrompt[] }) => void;
    vi.mocked(api.listQueuedPrompts).mockReturnValue(
      new Promise((resolve) => {
        resolveList = resolve;
      }),
    );
    const created = makePrompt({ id: "new", text: "New item" });
    const updated = makePrompt({ id: "new", text: "Edited text" });
    vi.mocked(api.queuePrompt).mockResolvedValueOnce(created);
    vi.mocked(api.updateQueuedPrompt).mockResolvedValueOnce(updated);

    render(<QueuedPromptsModal session={BASE_SESSION} onClose={vi.fn()} />);

    const composer = screen.getByPlaceholderText("Write a follow-up prompt…");
    await user.type(composer, "New item");
    await user.click(screen.getByRole("button", { name: "Queue" }));
    expect(await screen.findByText("New item")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Edit prompt" }));
    const editBox = screen.getByRole("textbox", { name: "Edit queued prompt" });
    await user.clear(editBox);
    await user.type(editBox, "Edited text");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Edited text")).toBeInTheDocument();

    // Simulate the initial GET returning a snapshot taken between POST and PATCH.
    resolveList({ messages: [makePrompt({ id: "old", text: "Old item" }), created] });
    expect(await screen.findByText("Old item")).toBeInTheDocument();
    expect(screen.getByText("Edited text")).toBeInTheDocument();
    expect(screen.queryByText("New item")).not.toBeInTheDocument();
    await waitFor(() => expect(getQueuedPromptCount(BASE_SESSION.id)).toBe(2));
  });

  it("focuses Close when opening the modal on an ended session", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    vi.mocked(api.listQueuedPrompts).mockResolvedValue({
      messages: [makePrompt({ id: "m1", text: "Leftover prompt" })],
    });

    render(
      <QueuedPromptsModal session={{ ...BASE_SESSION, status: "killed" }} onClose={onClose} />,
    );
    await screen.findByText("Leftover prompt");

    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows API errors and disables composer when session is ended", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listQueuedPrompts).mockResolvedValue({ messages: [] });
    vi.mocked(api.queuePrompt).mockRejectedValue(
      new Error("prompt delivery is not supported for this session's agent"),
    );

    const { rerender } = render(<QueuedPromptsModal session={BASE_SESSION} onClose={vi.fn()} />);
    await screen.findByText("No prompts waiting.");
    await user.type(screen.getByPlaceholderText("Write a follow-up prompt…"), "Hello");
    await user.click(screen.getByRole("button", { name: "Queue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "prompt delivery is not supported for this session's agent",
    );

    rerender(
      <QueuedPromptsModal session={{ ...BASE_SESSION, status: "killed" }} onClose={vi.fn()} />,
    );
    expect(screen.getByPlaceholderText("Write a follow-up prompt…")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Queue" })).toBeDisabled();
  });
});
