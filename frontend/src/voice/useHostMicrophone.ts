// Lends this browser's microphone to a session while the CLI running in it
// records for its own dictation (issue #4681; services/microphone.ts is the
// server half). Not to be confused with useVoiceDictation.ts, which turns
// speech into text here.
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { MicrophoneStateMessage, TerminalWSMessage } from "../../../src/shared/ws-protocol.js";
import { commandModelCli } from "../models/modelCatalogs.js";
import { useDashboardStore } from "../store/index.js";
import { isSecureContextForDictation, voiceErrorMessage } from "./support.js";
import type { VoiceErrorCode } from "./types.js";

const ERROR_MS = 5000;

/** "wanted": the CLI records, but this pane has to be clicked first. */
export type HostMicrophoneState = "off" | "wanted" | "recording";

function send(ws: WebSocket | null, message: TerminalWSMessage): void {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function errorCode(err: unknown): VoiceErrorCode {
  const name = (err as { name?: unknown } | null)?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "permission-denied";
  return name === "NotFoundError" ? "no-microphone" : "unknown";
}

export function useHostMicrophone(
  sessionId: number,
  wsRef: { readonly current: WebSocket | null },
  paneRef: RefObject<HTMLElement | null>,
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
  const [error, setError] = useState<string | null>(null);
  // Releases the current attempt, granted or still pending. Its identity is
  // how an await that returns late learns that the recording ended meanwhile.
  const releaseRef = useRef<(() => void) | null>(null);

  const release = useCallback(() => {
    releaseRef.current?.();
    releaseRef.current = null;
    setState("off");
  }, []);

  const stop = useCallback(() => {
    if (releaseRef.current) send(wsRef.current, { type: "microphone-stop" });
    release();
  }, [wsRef, release]);

  const start = useCallback(async () => {
    if (releaseRef.current) return;
    const ws = wsRef.current;
    let stream: MediaStream | undefined;
    let context: AudioContext | undefined;
    const end = () => {
      stream?.getTracks().forEach((track) => track.stop());
      context?.close().catch(() => {});
    };
    releaseRef.current = end;
    setError(null);
    setState("off");
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (releaseRef.current !== end) return end();
      // The browser resamples the microphone to the context's rate.
      context = new AudioContext({ sampleRate: 16_000 });
      await context.audioWorklet.addModule("/mic-worklet.js");
      if (releaseRef.current !== end) return end();
      const worklet = new AudioWorkletNode(context, "mullion-mic", {
        channelCount: 1,
        channelCountMode: "explicit",
      });
      worklet.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
        if (releaseRef.current !== end) return;
        const b64 = btoa(String.fromCharCode(...new Uint8Array(event.data)));
        send(ws, { type: "microphone-audio", b64 });
      };
      context.createMediaStreamSource(stream).connect(worklet);
      worklet.connect(context.destination);
      void context.resume();
      // An unplugged device or a permission revoked in the browser.
      stream.getAudioTracks()[0]?.addEventListener("ended", stop);
      setState("recording");
    } catch (err) {
      if (releaseRef.current !== end) return end();
      stop();
      setError(voiceErrorMessage(errorCode(err)));
    }
  }, [wsRef, stop]);

  const availableRef = useRef(available);
  useEffect(() => {
    availableRef.current = available;
  });
  const onServerState = useCallback(
    (next: MicrophoneStateMessage["state"]) => {
      if (next === "idle") return release();
      if (!availableRef.current) return send(wsRef.current, { type: "microphone-stop" });
      // A program in a session nobody is working in must not open it unasked.
      const focused = document.hasFocus() && paneRef.current?.contains(document.activeElement);
      if (focused) void start();
      else setState("wanted");
    },
    [wsRef, paneRef, release, start],
  );

  // Pane closing or switching session, and a condition no longer met.
  useEffect(() => stop, [sessionId, available, stop]);

  useEffect(() => {
    if (error === null) return;
    const timer = setTimeout(() => setError(null), ERROR_MS);
    return () => clearTimeout(timer);
  }, [error]);

  return { state, error, start, stop, onServerState };
}
