// Issue #1117 — who gets whose audio (services/microphone.ts), and the real
// recorder, run as a session's CLI runs it, fed over /ws/terminal. The
// `sessions.microphone` op's refusals are tested with the control socket.
import { describe, it, expect, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import type { FastifyInstance } from "fastify";
import {
  createControlSocketPtyMock,
  createRealSession,
  mockControlSocketChildProcess,
  TEST_TOKEN,
  useControlSocketApp,
  waitUntil,
} from "../helpers/control-socket.js";
import { joinMicrophonePane, microphoneOrAsk } from "../../src/services/microphone.js";
import type { SocketChannel } from "../../src/services/socket-channel.js";
import { fakePane } from "../helpers/microphone.js";

const ptyMock = createControlSocketPtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockControlSocketChildProcess(await importOriginal<typeof ChildProcess>()),
);
const { spawn: realSpawn } = await vi.importActual<typeof ChildProcess>("node:child_process");
const { buildApp } = await import("../../src/app.js");

function fakeRecorder() {
  const closeListeners: Array<() => void> = [];
  const recorder = {
    bufferedAmount: 0,
    send: vi.fn(),
    on: (_event: "close", listener: () => void) => void closeListeners.push(listener),
    close: vi.fn(() => closeListeners.forEach((listener) => listener())),
  };
  return recorder;
}

const audioFrame = { type: "microphone-audio", b64: "AAAA" };

/** A sharing pane with a recorder reading from it. */
function recording() {
  const app = { pty: {} } as unknown as FastifyInstance;
  const first = fakePane();
  joinMicrophonePane(app, 1, first);
  first.say({ type: "microphone-share", on: true });
  const recorder = fakeRecorder();
  microphoneOrAsk(app, 1)!.record(recorder as unknown as SocketChannel);
  return { app, first, recorder };
}

describe("microphone sharing", () => {
  it("hands over to a second sender, whose audio alone is then heard", () => {
    const { app, first, recorder } = recording();
    const second = fakePane();
    joinMicrophonePane(app, 1, second);
    second.say(audioFrame);
    expect(recorder.send).not.toHaveBeenCalled();

    second.say({ type: "microphone-share", on: true });
    first.say(audioFrame);
    first.say({ type: "microphone-share", on: false });
    second.say(audioFrame);
    expect(recorder.send).toHaveBeenCalledTimes(1);
    expect(first.states).toEqual(["recording", "idle"]);
    expect(second.states).toEqual(["recording"]);
  });

  it("drops audio for a reader with more than two seconds unsent", () => {
    const { first, recorder } = recording();
    recorder.bufferedAmount = 90_000;
    first.say(audioFrame);
    expect(recorder.send).not.toHaveBeenCalled();
    recorder.bufferedAmount = 80_000;
    first.say(audioFrame);
    expect(recorder.send).toHaveBeenCalledWith(Buffer.from([0, 0, 0]));
  });

  it("ends the recording when sharing stops, and records nothing after", () => {
    const { app, first, recorder } = recording();
    first.say({ type: "microphone-share", on: false });
    expect(recorder.close).toHaveBeenCalled();
    expect(first.states).toEqual(["recording", "idle"]);
    expect(microphoneOrAsk(app, 1)).toBeNull();
    expect(first.states.at(-1)).toBe("wanted");
  });
});

describe("the recorder, end to end", () => {
  const { start } = useControlSocketApp(buildApp, ptyMock);
  const hooks = fileURLToPath(new URL("../../src/hooks/mic-bin/", import.meta.url));

  /** A listening app, a session, and that session's open terminal pane. */
  async function openPane() {
    const app = await start();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { sessionId, hookToken } = await createRealSession(app, ptyMock);
    const pty = ptyMock.spawnedPtys.at(-1)!;
    const { port } = app.server.address() as { port: number };
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal?sessionId=${sessionId}`, {
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    const states: string[] = [];
    ws.on("message", (data, isBinary) => {
      const text = String(data);
      if (!isBinary && text.startsWith('{"type":"microphone"')) states.push(JSON.parse(text).state);
    });
    await new Promise((resolve) => ws.once("open", resolve));
    const say = (message: object) => ws.send(JSON.stringify(message));
    /** Resolves once the server has read the share. */
    const share = async () => {
      say({ type: "microphone-share", on: true });
      say({ type: "resize", cols: 100, rows: 30 });
      await waitUntil(() => pty.resizeSpy.mock.calls.length > 0);
    };

    function record() {
      // Windows has no `exec` that replaces the shell, so a signal would stop
      // only `sh`: start the Node half directly there (the feature is Linux's).
      const [file, args] =
        process.platform === "win32"
          ? [process.execPath, [`${hooks}microphone-recorder.mjs`]]
          : ["sh", [`${hooks}arecord`, ..."-f S16_LE -r 16000 -c 1 -t raw -q -".split(" ")]];
      const child = realSpawn(file, args, {
        env: {
          ...process.env,
          MULLION_SOCKET_PATH: app.pty.controlSocketPath,
          MULLION_SESSION_ID: String(sessionId),
          MULLION_HOOK_TOKEN: hookToken,
          MULLION_FORWARDER_NODE: process.execPath,
        },
      });
      const output: Buffer[] = [];
      let errors = "";
      child.stdout!.on("data", (chunk: Buffer) => output.push(chunk));
      child.stderr!.on("data", (chunk: Buffer) => (errors += chunk.toString()));
      const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
      return { child, exited, output: () => Buffer.concat(output), errors: () => errors };
    }

    return { ws, pty, states, say, share, record };
  }

  it("delivers a shared microphone's bytes to the recorder, and survives its kill", async () => {
    const pane = await openPane();
    await pane.share();

    const recorder = pane.record();
    await waitUntil(() => pane.states.includes("recording"), 15_000);
    const audio = Buffer.from(Array.from({ length: 3200 }, (_, i) => i % 256));
    pane.say({ type: "microphone-audio", b64: audio.toString("base64") });
    await waitUntil(() => recorder.output().length >= audio.length, 15_000);
    expect(recorder.output()).toEqual(audio);
    expect(pane.pty.writeSpy).not.toHaveBeenCalled();

    recorder.child.kill("SIGINT");
    await recorder.exited;
    await waitUntil(() => pane.states.includes("idle"), 15_000);
    expect(pane.states).toEqual(["recording", "idle"]);
    pane.ws.close();
  }, 60_000);

  it("fails a recorder when nobody shares, and ends it when sharing stops", async () => {
    const pane = await openPane();

    const refused = pane.record();
    expect(await refused.exited).toBe(1);
    expect(refused.errors()).toContain("no browser is sharing a microphone");
    await waitUntil(() => pane.states.includes("wanted"), 15_000);

    await pane.share();
    const recorder = pane.record();
    await waitUntil(() => pane.states.includes("recording"), 15_000);
    pane.ws.close();
    expect(await recorder.exited).toBe(1);
    expect(recorder.errors()).toContain("stopped sharing");
  }, 60_000);
});
