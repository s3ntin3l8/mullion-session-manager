// Issue #1117 — carries a browser's microphone to the recorder a session's own
// CLI starts (src/hooks/mic-bin/). A recording asks one browser pane of the
// session for its microphone; only that pane's audio is taken, and it goes to
// the session's open `sessions.microphone` streams and nowhere else. Nothing
// here stores, logs or buffers audio.
import type { FastifyInstance } from "fastify";
import type { SocketChannel, SocketData, SocketLike } from "./socket-channel.js";
import type { MicrophoneStateMessage, TerminalWSMessage } from "../shared/ws-protocol.js";

/** Two seconds of 16 kHz 16-bit mono, as the base64 that is queued on a stream. */
const MAX_UNSENT_BYTES = Math.ceil((2 * 16_000 * 2 * 4) / 3);

/** How long a recording waits for the first audio. */
const ANSWER_MS = 10_000;

interface SessionMicrophone {
  /** The one that sent terminal input last is the last one. */
  panes: Set<SocketLike>;
  /** The pane asked for its microphone; null while nothing records. */
  sender: SocketLike | null;
  recorders: Set<SocketChannel>;
  unanswered?: NodeJS.Timeout;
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
  return message?.type === "microphone-stop" || message?.type === "microphone-audio"
    ? message
    : null;
}

function endRecording(mic: SessionMicrophone): void {
  for (const recorder of [...mic.recorders]) recorder.close();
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
    if (isBinary) {
      mic.panes.delete(socket);
      mic.panes.add(socket);
      return;
    }
    const frame = parseMicrophoneFrame(data, isBinary);
    if (!frame || mic.sender !== socket) return;
    if (frame.type === "microphone-stop") endRecording(mic);
    else if (typeof frame.b64 === "string") {
      clearTimeout(mic.unanswered);
      const pcm = Buffer.from(frame.b64, "base64");
      for (const recorder of mic.recorders) {
        // A slow reader loses audio rather than growing a queue.
        if (recorder.bufferedAmount <= MAX_UNSENT_BYTES) recorder.send(pcm);
      }
    }
  });
  socket.on("close", () => {
    mic.panes.delete(socket);
    if (mic.sender === socket) endRecording(mic);
    if (mic.panes.size === 0) microphones.delete(sessionId);
  });
}

/** Records `sessionId`'s microphone, or null if no browser shows the session. */
export function microphoneOf(
  app: FastifyInstance,
  sessionId: number,
): { record: (recorder: SocketChannel) => void } | null {
  const mic = microphonesOf(app).get(sessionId);
  if (!mic) return null;
  return {
    record: (recorder) => {
      mic.recorders.add(recorder);
      recorder.on("close", () => {
        mic.recorders.delete(recorder);
        if (mic.recorders.size > 0 || !mic.sender) return;
        clearTimeout(mic.unanswered);
        sendState(mic.sender, "idle");
        mic.sender = null;
      });
      if (mic.sender) return;
      mic.sender = [...mic.panes].at(-1)!;
      mic.unanswered = setTimeout(endRecording, ANSWER_MS, mic);
      sendState(mic.sender, "wanted");
    },
  };
}
