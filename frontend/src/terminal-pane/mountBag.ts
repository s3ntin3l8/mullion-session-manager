// Shared mutable locals of TerminalPane's mount effect (issue #2406).
//
// These are the effect's own `let`s — `ws`, `destroyed`, `reconnectAttempt`,
// `sessionExited`, the replay generations, the clamped cols/rows, the copy
// timers — gathered into one plain object so the extracted closure bodies can
// read and write them without turning them into refs. The effect creates the
// object where those locals were declared. Every remaining read and write in
// the effect uses `bag.*`. The settings-sync effect's refs (`termRef`,
// `prefsRef`, `wsRef`) are a different channel and are not this object.

export interface GridSize {
  cols: number;
  rows: number;
}

export interface MountBag {
  destroyed: boolean;
  ws: WebSocket | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempt: number;
  /** P13 — set when an `{type:"exited"}` frame arrives; survives reconnects. */
  sessionExited: boolean;
  connectionGeneration: number;
  replayCompleteGeneration: number;
  lastCols: number;
  lastRows: number;
  /** The server's MIN_TERMINAL_COLS/ROWS floor, once a geometry named or implied it. */
  floor: GridSize | null;
  /** The size the server last named on this connection. */
  serverGrid: GridSize | null;
  /** Whether the current size is the one this pane set (see mountSizing.ts). */
  owns: boolean;
  /** Sizes sent whose geometry echo has not arrived yet. */
  sent: GridSize[];
  copyToastTimer: ReturnType<typeof setTimeout> | null;
  copyFailedToastTimer: ReturnType<typeof setTimeout> | null;
}
