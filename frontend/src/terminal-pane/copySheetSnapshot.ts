import type { Terminal } from "@xterm/xterm";
import { scrollbackSnapshot } from "../lib/terminalBufferText.js";
import { useDashboardStore } from "../store/index.js";

// The snapshot CopyModeSheet shows — shared by all three ways in (key-bar
// Copy button, touch long-press, Find bar's "view as text"). What the text
// holds is scrollbackSnapshot's job (lib/terminalBufferText.ts).
//
// The title follows it: the historical "Select text to copy" header on the
// normal screen is unchanged; on the alternate screen it is "Scrollback"
// when there is history behind the program and "Current screen" when there
// is only the screen. `titleOverride` exists for the Find bar, whose button
// promises "scrollback" outright — kept even on a normal screen, but not
// when all there is to show is the current screen.
//
// `conversationSessionId` is set when the sheet should also offer the agent's
// own conversation (#4383): the program is on the alternate screen, where the
// terminal keeps no history of its own, and the agent writes a transcript.
//
// It also takes focus off the terminal before the sheet opens. The sheet's
// focus trap hands focus back to whatever had it when it closes, and handing
// it back to the terminal's input would raise the on-screen keyboard again.
export function copySheetSnapshot(
  term: Terminal,
  sessionId: number,
  titleOverride?: string,
): { text: string; title: string; conversationSessionId: number | undefined } {
  term.blur();
  const { text, screenOnly } = scrollbackSnapshot(term);
  const alternate = term.buffer.active.type === "alternate";
  const session = useDashboardStore.getState().sessions.find((s) => s.id === sessionId);
  return {
    text,
    title: screenOnly
      ? "Current screen"
      : (titleOverride ?? (alternate ? "Scrollback" : "Select text to copy")),
    conversationSessionId: alternate && session?.hasTranscript === true ? sessionId : undefined,
  };
}
