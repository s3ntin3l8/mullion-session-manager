// Shares this browser's microphone with a session, for the dictation of the CLI
// running in it (issue #4681; services/microphone.ts is the server half). Not to
// be confused with useVoiceDictation.ts, which turns speech into text here.
import { useCallback, useEffect, useRef, useState } from "react";
import type { MicrophoneStateMessage, TerminalWSMessage } from "../../../src/shared/ws-protocol.js";
import { commandModelCli } from "../models/modelCatalogs.js";
import { useDashboardStore } from "../store/index.js";
import { isSecureContextForDictation, voiceErrorMessage } from "./support.js";
import type { VoiceErrorCode } from "./types.js";

const ERROR_MS = 5000;
const WANTED_MS = 20_000;

export type HostMicrophoneState = "off" | "shared" | "sending";

function send(ws: WebSocket, message: TerminalWSMessage): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function errorCode(err: unknown): VoiceErrorCode {
  const name = (err as { name?: unknown } | null)?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "permission-denied";
  return name === "NotFoundError" ? "no-microphone" : "unknown";
}

export function useHostMicrophone(
  sessionId: number,
  wsRef: { readonly current: WebSocket | null },
  inputAffordances: boolean,
) {
  const enabled = useDashboardStore((s) => s.settings.terminal.voice.hostMicrophone);
  const session = useDashboardStore((s) => s.sessions.find((x) => x.id === sessionId));
  const host = useDashboardStore((s) => s.hosts.find((h) => h.id === session?.resolvedHostId));
  const cli = session?.command ? commandModelCli(session.command) : null;
  const available =
    inputAffordances &&
    enabled &&
    (cli === "claude-code" || cli === "agy") &&
    session?.status !== "killed" &&
    session?.status !== "exited" &&
    (host?.platform ?? host?.capacity?.platform) === "linux" &&
    isSecureContextForDictation();

  const [state, setState] = useState<HostMicrophoneState>("off");
  const [wantedFor, setWantedFor] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Releases the current attempt, granted or still pending. Its identity is
  // how an await that returns late learns that sharing ended meanwhile.
  const releaseRef = useRef<(() => void) | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const recordingRef = useRef(false);

  const stop = useCallback(() => {
    const release = releaseRef.current;
    if (!release) return;
    releaseRef.current = null;
    recordingRef.current = false;
    release();
    if (socketRef.current) send(socketRef.current, { type: "microphone-share", on: false });
    socketRef.current = null;
    setState("off");
  }, []);

  const share = useCallback(async () => {
    const ws = wsRef.current;
    if (releaseRef.current || ws?.readyState !== WebSocket.OPEN) return;
    let stream: MediaStream | undefined;
    let context: AudioContext | undefined;
    const release = () => {
      stream?.getTracks().forEach((track) => track.stop());
      context?.close().catch(() => {});
    };
    releaseRef.current = release;
    setError(null);
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (releaseRef.current !== release) return release();
      // The browser resamples the microphone to the context's rate.
      context = new AudioContext({ sampleRate: 16_000 });
      await context.audioWorklet.addModule("/mic-worklet.js");
      if (releaseRef.current !== release) return release();
      const worklet = new AudioWorkletNode(context, "mullion-mic", {
        channelCount: 1,
        channelCountMode: "explicit",
      });
      worklet.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
        if (!recordingRef.current || releaseRef.current !== release) return;
        const b64 = btoa(String.fromCharCode(...new Uint8Array(event.data)));
        send(ws, { type: "microphone-audio", b64 });
      };
      context.createMediaStreamSource(stream).connect(worklet);
      worklet.connect(context.destination);
      void context.resume();
      // An unplugged device or a permission revoked in the browser.
      stream.getAudioTracks()[0]?.addEventListener("ended", stop);
      socketRef.current = ws;
      send(ws, { type: "microphone-share", on: true });
      setWantedFor(null);
      setState("shared");
    } catch (err) {
      release();
      if (releaseRef.current !== release) return;
      releaseRef.current = null;
      setError(voiceErrorMessage(errorCode(err)));
    }
  }, [wsRef, stop]);

  const onServerState = useCallback(
    (next: MicrophoneStateMessage["state"]) => {
      if (next === "wanted") {
        setWantedFor(sessionId);
      } else if (socketRef.current) {
        recordingRef.current = next === "recording";
        setState(next === "recording" ? "sending" : "shared");
      }
    },
    [sessionId],
  );

  // Pane closing or switching session, and a condition no longer met (the
  // button that would stop it is gone then).
  useEffect(() => stop, [sessionId, stop]);
  useEffect(() => {
    if (!available) stop();
  }, [available, stop]);

  useEffect(() => {
    if (error === null) return;
    const timer = setTimeout(() => setError(null), ERROR_MS);
    return () => clearTimeout(timer);
  }, [error]);
  useEffect(() => {
    if (wantedFor === null) return;
    const timer = setTimeout(() => setWantedFor(null), WANTED_MS);
    return () => clearTimeout(timer);
  }, [wantedFor]);

  return {
    available,
    state,
    wanted: available && wantedFor === sessionId,
    error,
    share,
    stop,
    onServerState,
  };
}
