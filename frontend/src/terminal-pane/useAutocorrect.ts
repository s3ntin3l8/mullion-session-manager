import { useEffect, type RefObject } from "react";
import type { Terminal } from "@xterm/xterm";
import { useDashboardStore } from "../store/index.js";

/**
 * Lets an Android keyboard apply its corrections in an agent's session, where
 * prose is typed. xterm turns them off, which stays right for a shell. Android
 * only: lib/imeInput.ts sends its corrections on, while iOS reports them as an
 * edit (`insertReplacementText`) that never reaches the terminal. Call it after
 * the effect that opens the terminal.
 */
export function useAutocorrect(termRef: RefObject<Terminal | null>, sessionId: number): void {
  // Empty for a shell, and until the session's first live status arrives.
  const isAgent = useDashboardStore((s) =>
    s.sessions.some((x) => x.id === sessionId && x.hookEmits.length > 0),
  );
  useEffect(() => {
    const on = isAgent && /Android/.test(navigator.userAgent);
    termRef.current?.textarea?.setAttribute("autocorrect", on ? "on" : "off");
  }, [termRef, sessionId, isAgent]);
}
