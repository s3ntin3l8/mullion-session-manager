import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { api } from "../api/index.js";
import type { SessionTranscriptTail } from "../api/sessions.js";
import { formatConversation } from "./conversationText.js";

export type CopyView = "conversation" | "screen";

const PAGE_SIZE = 50;

type Page = Pick<SessionTranscriptTail, "entries" | "file" | "older">;

interface State {
  view: CopyView;
  page: Page | null;
  loadingOlder: boolean;
  /** Why the conversation, or its older part, could not be read. */
  note: string | null;
  /** Bumped to read the newest page again. */
  attempt: number;
}

const INITIAL: State = {
  view: "conversation",
  page: null,
  loadingOlder: false,
  note: null,
  attempt: 0,
};

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

// The copy sheet's Conversation view (#4383): the newest page of the session's
// transcript, older pages on request, and what the textarea then shows. A
// `sessionId` of undefined means there is no such view, and the sheet shows
// `screenText` as it always has.
export function useCopyConversation({
  sessionId,
  open,
  screenText,
  textareaRef,
}: {
  sessionId: number | undefined;
  open: boolean;
  screenText: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const [state, setState] = useState<State>(INITIAL);
  // Each open starts afresh, adjusted during render like the sheet's own
  // "Copied" label. A close keeps the state, so the sheet leaves with its
  // content still in it.
  const [shownFor, setShownFor] = useState({ open, sessionId });
  if (shownFor.open !== open || shownFor.sessionId !== sessionId) {
    setShownFor({ open, sessionId });
    if (open) setState(INITIAL);
  }

  // A request is for one opening of one session: an answer that arrives after
  // the sheet closed, or for another session, is dropped.
  const request = useRef<object | null>(null);
  const { attempt } = state;
  useEffect(() => {
    if (!open || sessionId === undefined) return;
    const mine = {};
    request.current = mine;
    api.getSessionTranscript(sessionId, PAGE_SIZE).then(
      (page) => {
        if (request.current === mine) setState((s) => ({ ...s, page }));
      },
      (err: unknown) => {
        if (request.current !== mine) return;
        setState((s) => ({ ...s, view: "screen", note: reason(err) }));
      },
    );
    return () => {
      request.current = null;
    };
  }, [open, sessionId, attempt]);

  // Where the reader was when an older page was put in front of the text.
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const viewRef = useRef(state.view);
  useEffect(() => {
    viewRef.current = state.view;
  }, [state.view]);

  const available = sessionId !== undefined;
  const view: CopyView = available ? state.view : "screen";
  const conversation = view === "conversation";
  const text = conversation ? formatConversation(state.page?.entries ?? []) : screenText;

  // Scrolled to the newest text on every open and switch; after "Load older",
  // the text that was on screen stays where it was.
  useLayoutEffect(() => {
    if (!open) return;
    const el = textareaRef.current;
    if (!el) return;
    const held = anchor.current;
    anchor.current = null;
    if (!held) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    el.scrollTop = held.top + el.scrollHeight - held.height;
    // The button that was tapped may be gone now; keep focus in the sheet.
    el.focus({ preventScroll: true });
  }, [open, view, text, textareaRef]);

  const setView = (next: CopyView) => {
    anchor.current = null;
    setState((s) => {
      // Going back to a conversation that failed tries it again.
      const retry = next === "conversation" && s.page === null && s.view === "screen" && s.note;
      return {
        ...s,
        view: next,
        note: next === "conversation" ? null : s.note,
        attempt: retry ? s.attempt + 1 : s.attempt,
      };
    });
  };

  const loadOlder = () => {
    const page = state.page;
    const first = page?.entries[0];
    const mine = request.current;
    // No token: the sheet is closed, and no answer could be told from a stale one.
    if (sessionId === undefined || !page || !first || mine === null) return;
    setState((s) => ({ ...s, loadingOlder: true, note: null }));
    api.getSessionTranscript(sessionId, PAGE_SIZE, first.seq).then(
      (older) => {
        if (request.current !== mine) return;
        // The agent moved to another transcript: never join two conversations.
        if (older.file !== page.file) {
          setState((s) => ({ ...s, page: null, loadingOlder: false, attempt: s.attempt + 1 }));
          return;
        }
        const el = textareaRef.current;
        if (el && viewRef.current === "conversation" && older.entries.length > 0) {
          anchor.current = { height: el.scrollHeight, top: el.scrollTop };
        }
        setState((s) => ({
          ...s,
          loadingOlder: false,
          page: {
            file: page.file,
            older: older.older,
            entries: [...older.entries, ...page.entries],
          },
        }));
      },
      (err: unknown) => {
        if (request.current !== mine) return;
        // What is already loaded stays; only the older part is missing.
        setState((s) => ({ ...s, loadingOlder: false, note: reason(err) }));
      },
    );
  };

  // With nothing loaded the note explains the fallback to the screen; with a
  // conversation loaded it is about its older part, and belongs to that view.
  let note: string | null = null;
  if (available && state.note !== null) {
    if (state.page === null) {
      note = `Showing the screen. The conversation could not be read: ${state.note}`;
    } else if (conversation) {
      note = `Older messages could not be read: ${state.note}`;
    }
  }

  return {
    available,
    view,
    setView,
    text,
    note,
    loading: conversation && state.page === null,
    older: conversation && state.page?.older === true,
    loadingOlder: state.loadingOlder,
    loadOlder,
  };
}
