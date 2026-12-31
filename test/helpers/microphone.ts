// A browser terminal pane, as services/microphone.ts sees one.
import { EventEmitter } from "node:events";
import type { SocketData, SocketLike } from "../../src/services/socket-channel.js";

export function fakePane() {
  const states: string[] = [];
  const pane = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    states,
    send: (data: SocketData) => void states.push(JSON.parse(String(data)).state),
    close: () => void pane.emit("close"),
    say: (message: object) =>
      void pane.emit("message", Buffer.from(JSON.stringify(message)), false),
  });
  return pane as typeof pane & SocketLike;
}
