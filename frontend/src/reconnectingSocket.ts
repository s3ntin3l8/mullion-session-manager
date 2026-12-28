// A WebSocket that reopens itself after any drop, with capped exponential
// backoff (500ms -> 8s), until close() is called. Shared by /ws/tasks
// (tasksClient.ts) and /ws/github (store/slices/github.ts).
const RECONNECT_BASE_DELAY_MS = 500;
const RECONNECT_MAX_DELAY_MS = 8000;

export interface ReconnectingSocket {
  /** The current socket, which may be connecting or already closed. */
  socket: () => WebSocket;
  /** Stops reconnecting and closes the current connection, if any. */
  close: () => void;
  isOpen: () => boolean;
  /** Skips the backoff wait, if a reconnect is waiting for one. */
  reconnectNow: () => void;
}

export interface ReconnectingSocketHandlers {
  /** `reopened` is true when this open follows a drop. */
  onOpen: (socket: WebSocket, reopened: boolean) => void;
  /** Text frames only. */
  onMessage: (data: string) => void;
  onDrop?: () => void;
}

export function connectReconnectingSocket(
  path: string,
  handlers: ReconnectingSocketHandlers,
): ReconnectingSocket {
  let ws: WebSocket;
  let destroyed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let dropped = false;

  function connect(): void {
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${protocol}//${location.host}${path}`);
    ws = socket;

    socket.addEventListener("open", () => {
      if (destroyed || socket !== ws) return;
      reconnectAttempt = 0;
      const reopened = dropped;
      dropped = false;
      handlers.onOpen(socket, reopened);
    });

    socket.addEventListener("message", (event) => {
      if (destroyed || socket !== ws) return;
      if (typeof event.data === "string") handlers.onMessage(event.data);
    });

    // No "error" listener: a failed socket always emits "close" too.
    socket.addEventListener("close", () => {
      if (destroyed || socket !== ws) return;
      dropped = true;
      handlers.onDrop?.();
      const delay = Math.min(
        RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempt,
        RECONNECT_MAX_DELAY_MS,
      );
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    });
  }

  connect();

  return {
    socket: () => ws,
    close: () => {
      destroyed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      if (ws.readyState !== WebSocket.CLOSED) ws.close();
    },
    isOpen: () => ws.readyState === WebSocket.OPEN,
    reconnectNow: () => {
      if (!reconnectTimer) return;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      reconnectAttempt = 0;
      connect();
    },
  };
}
