// Issue #1117 — carries a browser's microphone to the recorder a session's own
// CLI starts (src/hooks/mic-bin/). One browser pane per session may share; its
// audio goes to that session's open `sessions.microphone` streams and nowhere
// else. Nothing here stores, logs or buffers audio.
import type { FastifyInstance } from "fastify";
import type { SocketChannel, SocketData, SocketLike } from "./socket-channel.js";
import type { MicrophoneStateMessage, TerminalWSMessage } from "../shared/ws-protocol.js";

/** Two seconds of 16 kHz 16-bit mono, as the base64 that is queued on a stream. */
const MAX_UNSENT_BYTES = Math.ceil((2 * 16_000 * 2 * 4) / 3);

interface SessionMicrophone {
  panes: Set<SocketLike>;
  sender: SocketLike | null;
  recorders: Set<SocketChannel>;
}

// Keyed on app.pty, which every encapsulated plugin instance shares.
const registry = new WeakMap<object, Map<number, SessionMicrophone>>();

function microphonesOf(app: FastifyInstance): Map<number, SessionMicrophone> {
  const map = registry.get(app.pty) ?? new Map<number, SessionMicrophone>();
  registry.set(app.pty, map);
  return map;
}

function sendState(socket: SocketLike, state: MicrophoneStateMessage["state"]): void {
  if (socket.readyState !== socket.OPEN) return;
  const message: MicrophoneStateMessage = { type: "microphone", state };
  socket.send(JSON.stringify(message));
}

/** The microphone frame a browser sent, if this text frame is one. */
export function parseMicrophoneFrame(data: SocketData, isBinary: boolean) {
  if (isBinary) return null;
  let message: TerminalWSMessage | null;
  try {
    message = JSON.parse(String(data)) as TerminalWSMessage | null;
  } catch {
    return null;
  }
  return message?.type === "microphone-share" || message?.type === "microphone-audio"
    ? message
    : null;
}

/** Hands the microphone to `next` (null: nobody), telling a live recording. */
function setSender(mic: SessionMicrophone, next: SocketLike | null): void {
  const previous = mic.sender;
  mic.sender = next;
  if (mic.recorders.size === 0 || previous === next) return;
  if (previous) sendState(previous, "idle");
  if (next) sendState(next, "recording");
  else for (const recorder of mic.recorders) recorder.close();
}

/** Registers one browser terminal pane of `sessionId` and reads its frames. */
export function joinMicrophonePane(
  app: FastifyInstance,
  sessionId: number,
  socket: SocketLike,
): void {
  const microphones = microphonesOf(app);
  const mic = microphones.get(sessionId) ?? {
    panes: new Set<SocketLike>(),
    sender: null,
    recorders: new Set<SocketChannel>(),
  };
  microphones.set(sessionId, mic);
  mic.panes.add(socket);
  socket.on("message", (data, isBinary) => {
    const frame = parseMicrophoneFrame(data, isBinary);
    if (!frame) return;
    if (frame.type === "microphone-share") {
      if (frame.on) setSender(mic, socket);
      else if (mic.sender === socket) setSender(mic, null);
    } else if (mic.sender === socket && typeof frame.b64 === "string") {
      const pcm = Buffer.from(frame.b64, "base64");
      for (const recorder of mic.recorders) {
        // A slow reader loses audio rather than growing a queue.
        if (recorder.bufferedAmount <= MAX_UNSENT_BYTES) recorder.send(pcm);
      }
    }
  });
  socket.on("close", () => {
    mic.panes.delete(socket);
    if (mic.sender === socket) setSender(mic, null);
    if (mic.panes.size === 0) microphones.delete(sessionId);
  });
}

/** The pane sharing with `sessionId`, or null after asking every open pane
 * for one. */
export function microphoneOrAsk(
  app: FastifyInstance,
  sessionId: number,
): { record: (recorder: SocketChannel) => void } | null {
  const mic = microphonesOf(app).get(sessionId);
  if (!mic?.sender) {
    for (const pane of mic?.panes ?? []) sendState(pane, "wanted");
    return null;
  }
  return {
    record: (recorder) => {
      mic.recorders.add(recorder);
      recorder.on("close", () => {
        mic.recorders.delete(recorder);
        if (mic.recorders.size === 0 && mic.sender) sendState(mic.sender, "idle");
      });
      sendState(mic.sender!, "recording");
    },
  };
}
