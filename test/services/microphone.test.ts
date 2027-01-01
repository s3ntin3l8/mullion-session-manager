// Issue #1117 — who gets whose audio (services/microphone.ts), and the real
// recorder, run as a session's CLI runs it, fed over /ws/terminal. The
// `sessions.microphone` op's refusals are tested with the control socket.
import { describe, it, expect, vi, afterEach } from "vitest";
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
import { joinMicrophonePane, microphoneOf } from "../../src/services/microphone.js";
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

afterEach(() => void vi.useRealTimers());

/** Two panes of one session, the first typed in last, and a recording. */
function recording() {
  const app = { pty: {} } as unknown as FastifyInstance;
  const [typedIn, other] = [fakePane(), fakePane()];
  for (const pane of [typedIn, other]) joinMicrophonePane(app, 1, pane);
  typedIn.emit("message", Buffer.from(" "), true);
  const record = () => {
    const recorder = fakeRecorder();
    microphoneOf(app, 1)!.record(recorder as unknown as SocketChannel);
    return recorder;
  };
  return { typedIn, other, record, recorder: record() };
}

describe("the microphone of a session's browser", () => {
  it("asks the pane typed in last, and takes only its audio and its stop", () => {
    const { typedIn, other, record, recorder } = recording();
    expect([typedIn.states, other.states]).toEqual([["wanted"], []]);
    other.say(audioFrame);
    other.say({ type: "microphone-stop" });
    expect(recorder.send).not.toHaveBeenCalled();
    typedIn.say(audioFrame);
    expect(recorder.send).toHaveBeenCalledWith(Buffer.from([0, 0, 0]));

    typedIn.say({ type: "microphone-stop" });
    expect(recorder.close).toHaveBeenCalledTimes(1);
    // The next recording asks again.
    record();
    expect(typedIn.states).toEqual(["wanted", "idle", "wanted"]);
  });

  it("drops audio for a reader with more than two seconds unsent", () => {
    const { typedIn, recorder } = recording();
    recorder.bufferedAmount = 90_000;
    typedIn.say(audioFrame);
    expect(recorder.send).not.toHaveBeenCalled();
    recorder.bufferedAmount = 80_000;
    typedIn.say(audioFrame);
    expect(recorder.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["ends a recording that gets no audio for ten seconds", false],
    ["keeps one that got some", true],
  ])("%s", (_, answered) => {
    vi.useFakeTimers();
    const { typedIn, recorder } = recording();
    if (answered) typedIn.say(audioFrame);
    vi.advanceTimersByTime(10_000);
    expect(recorder.close).toHaveBeenCalledTimes(answered ? 0 : 1);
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

    return { ws, pty, states, say, record };
  }

  it("delivers the microphone's bytes to the recorder, and survives its kill", async () => {
    const pane = await openPane();
    const recorder = pane.record();
    await waitUntil(() => pane.states.includes("wanted"), 15_000);
    const audio = Buffer.from(Array.from({ length: 3200 }, (_, i) => i % 256));
    pane.say({ type: "microphone-audio", b64: audio.toString("base64") });
    await waitUntil(() => recorder.output().length >= audio.length, 15_000);
    expect(recorder.output()).toEqual(audio);
    expect(pane.pty.writeSpy).not.toHaveBeenCalled();

    recorder.child.kill("SIGINT");
    await recorder.exited;
    await waitUntil(() => pane.states.includes("idle"), 15_000);
    expect(pane.states).toEqual(["wanted", "idle"]);
    pane.ws.close();
  }, 60_000);

  it("ends the recorder when the browser goes away, and refuses one without a browser", async () => {
    const pane = await openPane();
    const recorder = pane.record();
    await waitUntil(() => pane.states.includes("wanted"), 15_000);
    pane.ws.close();
    expect(await recorder.exited).toBe(1);
    expect(recorder.errors()).toContain("sent no microphone, or stopped");

    const refused = pane.record();
    expect(await refused.exited).toBe(1);
    expect(refused.errors()).toContain("not open in any browser");
  }, 60_000);
});
