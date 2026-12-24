import { useRef, useState } from "react";
import { BottomSheet } from "../ui/BottomSheet.js";
import { Segmented } from "../ui/primitives.js";
import { useCopyConversation, type CopyView } from "./useCopyConversation.js";

const VIEWS: Array<{ value: CopyView; label: string }> = [
  { value: "conversation", label: "Conversation" },
  { value: "screen", label: "Screen" },
];

// Touch has no way to select text inside xterm's canvas/DOM renderer, so
// "Copy" (key bar) or a long-press on the terminal opens this: the terminal's
// text in a read-only textarea, where the platform's own selection handles
// and copy menu work. Scrolled to the bottom on open (the most recent output
// is almost always what's wanted), with a Copy-all shortcut.
//
// TerminalPane supplies the text (lib/terminalBufferText.ts): the normal
// buffer's history and, while a program is on the alternate screen, the
// screen as it is now. The history is the only way to reach what a dialog is
// covering; a fullscreen program has none, only its screen. For an agent
// with a transcript, `conversationSessionId` adds its own conversation beside
// the screen (#4383, useCopyConversation.ts).
//
// Built on ui/BottomSheet.tsx (issue #1435). TerminalPane keeps it mounted
// and drives `open` (#3019), keeping the last text and title while it is
// closed, so the sheet leaves on the spring the way it came — a thrown
// drag-dismiss carries on out instead of stopping dead — with its content
// still in it. `open` defaults to true for a caller that mounts it per open.
export function CopyModeSheet({
  open = true,
  text,
  title,
  conversationSessionId,
  onClose,
}: {
  open?: boolean;
  text: string;
  // `undefined` keeps the historical "Select text to copy" header — the
  // sheet predates the scrollback case and a normal-screen session still
  // opens it for the same reason (touch has no in-xterm selection), so
  // that's the right default to preserve.
  title?: string;
  // The session whose conversation the sheet can show; unset shows `text` only.
  conversationSessionId?: number;
  onClose: () => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [copied, setCopied] = useState<"idle" | "done" | "failed">("idle");
  // Each open starts afresh: a reopen (even one that catches the sheet while
  // it leaves) must not still say "Copied" from the last one. Adjusted during
  // render when `open` turns true, React's pattern for state derived from a
  // prop change.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setCopied("idle");
  }

  const conversation = useCopyConversation({
    sessionId: conversationSessionId,
    open,
    screenText: text,
    textareaRef,
  });
  const shown = conversation.text;
  // "Copied" is about the text that was showing when it was tapped.
  const [copiedText, setCopiedText] = useState(shown);
  if (shown !== copiedText) {
    setCopiedText(shown);
    setCopied("idle");
  }

  const copyAll = () => {
    const write = navigator.clipboard?.writeText(shown);
    if (!write) {
      setCopied("failed");
      return;
    }
    write.then(
      () => setCopied("done"),
      () => setCopied("failed"),
    );
  };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      label="Copy terminal text"
      closeLabel="Close copy view"
      title={
        conversation.view === "conversation" ? "Conversation" : (title ?? "Select text to copy")
      }
      backdropClassName="copy-mode-backdrop"
      sheetClassName="copy-mode-sheet"
      backdropClose="press-release"
      initialFocusRef={textareaRef}
    >
      {conversation.available && (
        <div className="copy-mode-switch">
          <Segmented
            options={VIEWS}
            value={conversation.view}
            onChange={conversation.setView}
            ariaLabel="What to show"
          />
        </div>
      )}
      {conversation.note !== null && (
        <p className="copy-mode-note" role="status">
          {conversation.note}
        </p>
      )}
      {conversation.older && (
        <button
          type="button"
          className="copy-mode-btn copy-mode-older"
          onClick={conversation.loadOlder}
          disabled={conversation.loadingOlder}
        >
          {conversation.loadingOlder ? "Loading…" : "Load older"}
        </button>
      )}
      <textarea
        ref={textareaRef}
        className={conversation.view === "conversation" ? "copy-mode-text wrap" : "copy-mode-text"}
        readOnly
        value={shown}
        placeholder={conversation.loading ? "Loading the conversation…" : "Nothing to copy yet."}
        // Focused on open for the selection handles; "none" keeps a touch
        // device from raising its keyboard for it.
        inputMode="none"
        aria-label={conversation.view === "conversation" ? "Conversation text" : "Terminal text"}
        spellCheck={false}
      />
      <div className="copy-mode-actions">
        <button className="copy-mode-btn" onClick={copyAll} disabled={shown === ""}>
          {copied === "done" ? "Copied" : copied === "failed" ? "Copy failed" : "Copy all"}
        </button>
        <button className="copy-mode-btn" onClick={onClose}>
          Done
        </button>
      </div>
    </BottomSheet>
  );
}
