import { useState } from "react";
import { useFollowedCheckoutSession } from "./useFollowedCheckoutSession.js";

// What the right sidebar's Files and Source Control views are bound to: the
// focused session's own checkout (host + worktree), the project's default
// checkout, or the project's checkout on a named host. One choice for both
// views, so they never disagree about where they are looking.
export type CheckoutSelection =
  | { kind: "session" }
  | { kind: "default" }
  /** Source Control only: Files shows the project's default checkout for it. */
  | { kind: "host"; hostId: string };

export interface CheckoutChoice {
  /** The session whose checkout is focused, whether or not it is shown. */
  followedSessionId: number | null;
  selection: CheckoutSelection;
  onChange: (selection: CheckoutSelection) => void;
}

const FOLLOW: CheckoutSelection = { kind: "session" };

export function useCheckoutTarget(projectId: number | null): {
  /** The session the views are bound to; null = none (default or a named host). */
  checkoutSessionId: number | null;
  choice: CheckoutChoice;
} {
  const followedSessionId = useFollowedCheckoutSession(projectId);
  const [selection, setSelection] = useState<CheckoutSelection>(FOLLOW);
  const context = `${projectId}:${followedSessionId}`;
  const [lastContext, setLastContext] = useState(context);
  if (context !== lastContext) {
    // Another project, or following a different session: forget the choice.
    setLastContext(context);
    setSelection(FOLLOW);
  }
  return {
    checkoutSessionId: selection.kind === "session" ? followedSessionId : null,
    choice: { followedSessionId, selection, onChange: setSelection },
  };
}
