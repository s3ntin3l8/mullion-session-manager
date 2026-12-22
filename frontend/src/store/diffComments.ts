import { create } from "zustand";
import type { DiffComment } from "../lib/diffComments.js";

// Pending review comments (issue #3981), keyed by checkout (lib/checkoutSharing.ts).
// Its own small store rather than a dashboard slice: a comment is a draft that
// must outlive a file's diff being closed and the Git view being left for
// another, and is deliberately not persisted across a reload.

interface DiffCommentsState {
  byCheckout: Record<string, DiffComment[]>;
  /** Checkouts with a send in flight: shared, so two mounted bars cannot both send. */
  sending: Record<string, boolean>;
  setSending: (key: string, sending: boolean) => void;
  add: (key: string, comment: DiffComment) => void;
  edit: (key: string, id: string, text: string) => void;
  remove: (key: string, id: string) => void;
  /** Drops exactly these comments: ones added while a send was in flight stay. */
  removeMany: (key: string, ids: readonly string[]) => void;
}

const NONE: DiffComment[] = [];

export const useDiffCommentsStore = create<DiffCommentsState>((set) => {
  const update = (key: string, fn: (list: DiffComment[]) => DiffComment[]) =>
    set((s) => {
      const next = fn(s.byCheckout[key] ?? NONE);
      const byCheckout = { ...s.byCheckout };
      if (next.length === 0) delete byCheckout[key];
      else byCheckout[key] = next;
      return { byCheckout };
    });
  return {
    byCheckout: {},
    sending: {},
    setSending: (key, sending) =>
      set((s) => {
        const next = { ...s.sending };
        if (sending) next[key] = true;
        else delete next[key];
        return { sending: next };
      }),
    add: (key, comment) => update(key, (l) => [...l, comment]),
    edit: (key, id, text) => update(key, (l) => l.map((c) => (c.id === id ? { ...c, text } : c))),
    remove: (key, id) => update(key, (l) => l.filter((c) => c.id !== id)),
    removeMany: (key, ids) => update(key, (l) => l.filter((c) => !ids.includes(c.id))),
  };
});

export function useDiffComments(key: string | null): DiffComment[] {
  return useDiffCommentsStore((s) => (key === null ? NONE : (s.byCheckout[key] ?? NONE)));
}

export function useDiffCommentsSending(key: string | null): boolean {
  return useDiffCommentsStore((s) => key !== null && s.sending[key] === true);
}
