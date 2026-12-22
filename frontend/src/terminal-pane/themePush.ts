// Telling a running program about the dashboard's theme, by writing into its
// PTY: the bytes shared by TerminalPane's theme-change push and the catch-up
// below (#1339).

import type { ITheme } from "@xterm/xterm";
import { useEffect, type MutableRefObject } from "react";
import { useDashboardStore } from "../store/index.js";
import type { ResolvedTheme } from "../store/index.js";
import { buildXtermTheme } from "../terminalTheme.js";

/**
 * OSC 10/11 SET plus the DEC `?997` "color scheme update" notification (issue
 * #99: tools like opencode react to the latter and re-query).
 */
export function themePushSequence(xtermTheme: ITheme, theme: ResolvedTheme): string {
  const dec997 = theme === "light" ? "\x1b[?997;2n" : "\x1b[?997;1n";
  return `\x1b]10;${xtermTheme.foreground}\x07\x1b]11;${xtermTheme.background}\x07${dec997}`;
}

/**
 * A session started headlessly never heard a theme change that happened before
 * a pane existed. Once per pane and session, as soon as the socket is open,
 * push the current theme if it differs from the one the session started with.
 * `heardRef` holds the session id already told (the theme-change push sets it
 * too, so the two never both send). An unknown starting theme sends nothing.
 */
export function useThemeCatchUp(opts: {
  sessionId: number;
  open: boolean;
  readOnly: boolean;
  wsRef: MutableRefObject<WebSocket | null>;
  heardRef: MutableRefObject<number | null>;
}): void {
  const { sessionId, open, readOnly, wsRef, heardRef } = opts;
  const theme = useDashboardStore((s) => s.theme);
  const colorScheme = useDashboardStore((s) => s.settings.terminal.colorScheme);
  // Both can arrive after the socket opens (a layout restored at page load).
  const settingsLoaded = useDashboardStore((s) => s.settingsLoaded);
  const startTheme = useDashboardStore(
    (s) => s.sessions.find((x) => x.id === sessionId)?.startTheme,
  );

  useEffect(() => {
    if (readOnly || !open || !settingsLoaded || !startTheme) return;
    if (heardRef.current === sessionId) return;
    const ws = wsRef.current;
    if (ws?.readyState !== WebSocket.OPEN) return;
    heardRef.current = sessionId;
    if (startTheme === theme) return;
    const sequence = themePushSequence(buildXtermTheme(colorScheme, theme), theme);
    ws.send(new TextEncoder().encode(sequence));
  }, [readOnly, open, settingsLoaded, startTheme, theme, colorScheme, sessionId, wsRef, heardRef]);
}
