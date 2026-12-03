import { useEffect, useRef, useState } from "react";
import {
  WebCodecsVideoDecoder,
  BitmapVideoFrameRenderer,
  WebGLVideoFrameRenderer,
} from "@yume-chan/scrcpy-decoder-webcodecs";
import type { ScrcpyMediaStreamPacket } from "@yume-chan/scrcpy";
import { AndroidKeyEventMeta, ScrcpyVideoCodecId } from "@yume-chan/scrcpy";
import {
  CheckIcon,
  ChevronLeftIcon,
  CopyIcon,
  DeviceIcon,
  DownloadIcon,
  HomeIcon,
  PlayIcon,
  PowerIcon,
  RecentsIcon,
  RefreshIcon,
  RotateIcon,
  SpinnerIcon,
  StopIcon,
  VolumeDownIcon,
  VolumeUpIcon,
  WifiOffIcon,
} from "./ui/icons.js";
import { useDashboardStore } from "./store/index.js";
import { usePolling } from "./hooks/usePolling.js";
import { DEVICES_POLL_MS } from "./SidebarDevices.js";
import type { DevicePlatform } from "./api/index.js";
import { Spinner } from "./ui/Spinner.js";
import { devicesApi } from "./api/device.js";
import { keyboardEventToHidUsage } from "./deviceHidKeyMap.js";
import { STORAGE_KEYS, readString, writeString } from "./lib/persistedState.js";
import type { ExitedMessage } from "../../src/shared/ws-protocol.js";

export interface DevicePaneParams {
  deviceId: number;
  // Which platform's toolbar and input profile the pane uses, set by
  // openDevicePanel from the row it opened (#3540). Optional: a layout saved
  // before it existed has none, and the store row then decides alone.
  platform?: DevicePlatform;
}

type ConnectionStatus = "connecting" | "open" | "reconnecting" | "failed" | "unsupported";

// Wire framing routes/device.ts's own header documents: [1 byte type][1 byte
// flags][payload]. type 0 = configuration (SPS/PPS), 1 = data; flags bit0 =
// keyframe. Reconstructed here into the exact ScrcpyMediaStreamPacket shape
// @yume-chan/scrcpy-decoder-webcodecs' WebCodecsVideoDecoder.writable
// expects — see that package's own decoder.d.ts. No `pts` on the wire (the
// route's own comment explains why receive-time pacing is enough for a
// live, audio-less stream).
function decodeVideoFrame(data: ArrayBuffer): ScrcpyMediaStreamPacket | null {
  const bytes = new Uint8Array(data);
  if (bytes.length < 2) return null;
  const typeByte = bytes[0];
  const flagsByte = bytes[1];
  const payload = bytes.subarray(2);
  if (typeByte === 0) return { type: "configuration", data: payload };
  return { type: "data", keyframe: (flagsByte & 1) === 1, data: payload };
}

interface ErrorMessage {
  type: "error";
  message: string;
}
// Text the device copied to its own clipboard (routes/device.ts forwards
// scrcpy's device->host clipboard stream, live only — never replayed).
interface ClipboardMessage {
  type: "clipboard";
  text: string;
}
type DeviceControlMessage =
  ExitedMessage | ErrorMessage | ClipboardMessage | { type: "secure"; secure: boolean };

// One size/weight for every toolbar glyph — see ui/icons.tsx's note on why
// the old Unicode glyphs never lined up.
const TOOLBAR_ICON = { size: 18, strokeWidth: 1.8 } as const;

// AOSP KEYCODE_COPY / KEYCODE_CUT — what Ctrl/Cmd+C / +X map to on the device
// (the device's own selection owns the text; the host never sees it until
// the device's clipboard stream reports it back).
const KEYCODE_COPY = 278;
const KEYCODE_CUT = 277;

// scrcpy's own desktop client (keyboard_sdk.c's autocomplete_metastate) sets
// BOTH the specific Left/Right bit for whichever key was held AND the
// generic bit, since some apps check one and some the other. We don't
// distinguish left/right Ctrl or Shift here (KeyboardEvent doesn't give us a
// reliable side for a chord), so default to the Left variant — true for most
// keyboards, and functionally identical to Right for every app that only
// checks the generic bit.
//
// Both ctrlKey and metaKey (Cmd on a Mac keyboard) map to this SAME Android
// Ctrl bitmask: Android keyboard shortcuts (Ctrl+A, Ctrl+C, Ctrl+Z, ...) are
// Ctrl-based even when sent from a Mac client — there is no separate "Cmd"
// concept on the device side.
const CTRL_META_BITS = AndroidKeyEventMeta.Ctrl | AndroidKeyEventMeta.CtrlLeft;
const SHIFT_META_BITS = AndroidKeyEventMeta.Shift | AndroidKeyEventMeta.ShiftLeft;

// AOSP KEYCODE_* for KeyboardEvent.key values with no printable character of
// their own — one table rather than a separate special-cased `if` per key.
// `shiftAware` entries additionally forward Shift's meta bit: arrow/Tab/
// Home/End/Delete selection gestures (e.g. Shift+ArrowLeft to extend a
// selection, alongside the new Ctrl+A) rely on it. Backspace/Enter
// deliberately do NOT forward Shift — a bare Enter and a Shift+Enter mean
// different things in many apps (send vs. newline), and this table must not
// change that pre-existing behavior.
const NAMED_KEYS: Record<string, { code: number; shiftAware: boolean }> = {
  Backspace: { code: 67, shiftAware: false }, // AOSP KEYCODE_DEL
  Enter: { code: 66, shiftAware: false }, // AOSP KEYCODE_ENTER
  ArrowLeft: { code: 21, shiftAware: true },
  ArrowRight: { code: 22, shiftAware: true },
  ArrowUp: { code: 19, shiftAware: true },
  ArrowDown: { code: 20, shiftAware: true },
  Tab: { code: 61, shiftAware: true },
  Delete: { code: 112, shiftAware: true },
  Escape: { code: 111, shiftAware: true },
  Home: { code: 122, shiftAware: true },
  End: { code: 123, shiftAware: true },
};

// Async Clipboard API image write needs a secure context (HTTPS/localhost),
// ClipboardItem and clipboard.write — hide the copy button rather than show
// one that can only fail.
function canCopyImage(): boolean {
  return (
    typeof window !== "undefined" &&
    window.isSecureContext &&
    typeof ClipboardItem !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.write === "function"
  );
}

function parseControlMessage(raw: string): DeviceControlMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const v = parsed as Record<string, unknown>;
  if (v.type === "exited") return { type: "exited" };
  if (v.type === "error" && typeof v.message === "string") {
    return { type: "error", message: v.message };
  }
  if (v.type === "clipboard" && typeof v.text === "string") {
    return { type: "clipboard", text: v.text };
  }
  if (v.type === "secure" && typeof v.secure === "boolean") {
    return { type: "secure", secure: v.secure };
  }
  return null;
}

// Streams a device's screen from /ws/device/:deviceId (routes/device.ts) to
// a <canvas> via WebCodecs H.264 decode, and proxies touch/key/scroll input
// back — the device analogue of BrowserPane.tsx (canvas, not iframe: video
// packets are frames, not DOM), but push- rather than poll-based (see that
// route's own header) and using @yume-chan/scrcpy-decoder-webcodecs rather
// than a hand-rolled VideoDecoder, so codec-string derivation, canvas
// resizing on a mid-stream size change, and frame pacing are the library's
// problem, not this component's.
//
// End-to-end decode against a real device was NOT verified visually in the
// environment this shipped from (no live device/KVM available there — see
// the PR description); the wire framing and coordinate math are believed
// correct from the protocol docs and library types, not confirmed against a
// running emulator.
// isSupported probes a throwaway canvas, so it can disagree with the pane's
// real one — the WebGL constructor still throws if that canvas yields no
// context or a shader fails to compile. An error thrown from a useEffect
// isn't caught by the root ErrorBoundary and would unmount the whole
// dashboard, so fall back to the bitmap renderer (which can't throw here).
// Ordering assumption: the fallback is only sound if the throw happens BEFORE
// the canvas has acquired a WebGL context (the "no context" case). A later
// failure (shader compile/link) would leave the canvas bound to `webgl`, and
// getContext("bitmaprenderer") would return null — failing per frame instead.
// Near-unreachable: isSupported probes with the same context attributes and
// the shaders are trivial.
function createRenderer(canvas: HTMLCanvasElement) {
  if (WebGLVideoFrameRenderer.isSupported) {
    try {
      return new WebGLVideoFrameRenderer(canvas);
    } catch {
      // fall through to the bitmap renderer
    }
  }
  return new BitmapVideoFrameRenderer(canvas);
}

export function DevicePane(props: {
  params: DevicePaneParams;
  onTitleChange?: (title: string) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // One renderer per <canvas> for the pane's whole life (see the effect below).
  const rendererRef = useRef<WebGLVideoFrameRenderer | BitmapVideoFrameRenderer | null>(null);
  // Lazy initializer, not a synchronous setState() inside the effect below
  // (which the react-hooks lint rule flags) — isSupported is a pure,
  // environment-only check with no dependency on props, so there's nothing
  // to "effect" here at all.
  const [status, setStatus] = useState<ConnectionStatus>(() =>
    WebCodecsVideoDecoder.isSupported ? "connecting" : "unsupported",
  );
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [lastError, setLastError] = useState<string | null>(null);
  const [secure, setSecure] = useState(false);
  // True once a keyframe has been decoded on the current connection. Until
  // then the canvas has nothing on it (and sits on --term, plain white in the
  // light theme), so an "open" socket alone must not read as "streaming".
  const [hasFrame, setHasFrame] = useState(false);
  // This panel's own row, by status only. Primitive on purpose: the devices
  // poll replaces the whole array with fresh objects every tick, so
  // selecting the row itself would re-render (and re-measure nothing but
  // this overlay) every DEVICES_POLL_MS for as long as the pane is open.
  const deviceStatus = useDashboardStore(
    (s) => s.devices.find((d) => d.id === props.params.deviceId)?.status,
  );
  const isPhysical = useDashboardStore(
    (s) => s.devices.find((d) => d.id === props.params.deviceId)?.kind === "physical",
  );
  // The platform, or null while it is unknown. A loaded row decides; before
  // the row is in the store the panel's own params do (a layout saved before
  // #3540 has none). Never a silent Android default for a row that simply
  // isn't loaded yet (#3540): an iOS panel would render the Android toolbar
  // and send it Android key events.
  const rowPlatform = useDashboardStore(
    (s) => s.devices.find((d) => d.id === props.params.deviceId)?.platform,
  );
  const devicePlatform: DevicePlatform | null = rowPlatform ?? props.params.platform ?? null;
  const platformRef = useRef(devicePlatform);
  useEffect(() => {
    platformRef.current = devicePlatform;
  }, [devicePlatform]);
  const devicesLoaded = useDashboardStore((s) => s.devicesLoaded);
  // The pane keeps its own row fresh. The devices list is otherwise polled
  // only by SidebarDevices and Settings → Devices, which are mounted only
  // while their view is open — with the right sidebar on another view the row
  // never loaded, so the platform, "stopped" and "removed" all went blind
  // (#3540). GET /api/devices fans out to every agent host, so a tick is
  // skipped while this pane's last request is still pending or while any
  // poller (the sidebar, another pane) has applied a list within the
  // interval: N panes then cost one fan-out per tick between them.
  const refreshDevices = useDashboardStore((s) => s.refreshDevices);
  const devicesPollInFlight = useRef(false);
  usePolling(
    () => {
      const fetchedAt = useDashboardStore.getState().devicesFetchedAt;
      // 0 = never fetched: explicit, not left to the clock being far from 0.
      const fresh = fetchedAt !== 0 && Date.now() - fetchedAt < (DEVICES_POLL_MS * 3) / 4;
      if (devicesPollInFlight.current || fresh) {
        return;
      }
      devicesPollInFlight.current = true;
      void refreshDevices()
        .catch(() => {})
        .finally(() => {
          devicesPollInFlight.current = false;
        });
    },
    DEVICES_POLL_MS,
    { pauseWhenHidden: true, deps: [refreshDevices] },
  );
  const [starting, setStarting] = useState(false);
  const [showFrame, setShowFrame] = useState(
    () => readString(STORAGE_KEYS.deviceFrame, "on") !== "off",
  );
  const [takingScreenshot, setTakingScreenshot] = useState(false);
  const [copyingScreenshot, setCopyingScreenshot] = useState(false);
  const [screenshotCopied, setScreenshotCopied] = useState(false);
  const copiedTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    },
    [],
  );
  // Two states the socket can never recover from on its own: the row is
  // STOPPED (status "killed" — routes/device.ts 404s every connect) or
  // GONE (hard-deleted, same 404 with no row left to restart). Without
  // these the pane would burn its six reconnect attempts and then sit on a
  // generic "Disconnected / Retry now" that no amount of retrying fixes.
  const stopped = deviceStatus === "killed";
  const removed = devicesLoaded && deviceStatus === undefined;
  const showSecureNotice = status === "open" && !stopped && !removed && secure;
  const showConnectionOverlay = status !== "open" || stopped || removed || !hasFrame;

  const handleStart = () => {
    if (starting) return;
    setStarting(true);
    useDashboardStore
      .getState()
      .startDevice(props.params.deviceId)
      // Start already re-read the row; reconnect once the process is back
      // rather than waiting out the failed state's backoff.
      .then(() => retryRef.current())
      .catch((err: unknown) => setLastError(err instanceof Error ? err.message : String(err)))
      .finally(() => setStarting(false));
  };
  const sendControlRef = useRef<(message: Record<string, unknown>) => void>(() => {});
  const retryRef = useRef<() => void>(() => {});
  const pressKey = (androidKeyCode: number) => {
    sendControlRef.current({ type: "keyEvent", androidKeyCode, action: "down" });
    sendControlRef.current({ type: "keyEvent", androidKeyCode, action: "up" });
  };
  const fetchScreenshotBlob = async (): Promise<Blob> => {
    const result = await devicesApi.takeScreenshot(props.params.deviceId);
    const bytes = Uint8Array.from(atob(result.screenshot), (char) => char.charCodeAt(0));
    return new Blob([bytes], { type: "image/png" });
  };
  const copyScreenshot = () => {
    if (copyingScreenshot) return;
    setCopyingScreenshot(true);
    setLastError(null);
    // The ClipboardItem is built SYNCHRONOUSLY from a promise, not from an
    // already-fetched blob: Safari only honors clipboard.write() inside the
    // click's user activation, and the screenshot round trip would outlive it.
    // The blob type must be exactly "image/png" — that is all browsers accept.
    navigator.clipboard
      .write([new ClipboardItem({ "image/png": fetchScreenshotBlob() })])
      .then(() => {
        setScreenshotCopied(true);
        if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
        copiedTimer.current = window.setTimeout(() => setScreenshotCopied(false), 1500);
      })
      .catch((err: unknown) => setLastError(err instanceof Error ? err.message : String(err)))
      .finally(() => setCopyingScreenshot(false));
  };
  const takeScreenshot = async () => {
    if (takingScreenshot) return;
    setTakingScreenshot(true);
    setLastError(null);
    try {
      const url = URL.createObjectURL(await fetchScreenshotBlob());
      const link = document.createElement("a");
      link.href = url;
      link.download = `device-${props.params.deviceId}-${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setLastError(err instanceof Error ? err.message : String(err));
    } finally {
      setTakingScreenshot(false);
    }
  };
  const toggleFrame = () =>
    setShowFrame((current) => {
      const next = !current;
      writeString(STORAGE_KEYS.deviceFrame, next ? "on" : "off");
      return next;
    });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!WebCodecsVideoDecoder.isSupported) return;

    let destroyed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempt = 0;
    let videoWidth = 0;
    let videoHeight = 0;
    let activePointer: number | null = null;
    let lastTouchPoint = { x: 0, y: 0 };
    let pendingTouchUp: Record<string, unknown> | null = null;

    // A WebCodecsVideoDecoder whose writable has errored (e.g. it was handed
    // a delta frame before its first keyframe) stays errored for good —
    // every later write rejects, keyframes included — so recovery means a
    // brand-new decoder, not waiting for the next keyframe. `decoderDead`
    // marks that state; connect() swaps in a fresh decoder before the next
    // socket opens. `decoderFailures` counts failures that never produced a
    // frame (reconnectAttempt can't: it resets on every "open").
    const MAX_DECODER_FAILURES = 3;
    let decoder: WebCodecsVideoDecoder;
    let writer: WritableStreamDefaultWriter<ScrcpyMediaStreamPacket>;
    let decoderDead = false;
    let decoderFailures = 0;
    // Failures only forgive after this many packets decode cleanly — a
    // decoder that eats one keyframe and then errors must still hit the cap.
    const HEALTHY_PACKETS_TO_FORGIVE = 120;
    let healthyPackets = 0;

    // Created ONCE per canvas (rendererRef survives effect re-runs, e.g. a
    // deviceId change) and shared by every rebuilt decoder: a canvas is
    // bound to one context type for life, decoder.dispose() doesn't dispose
    // its renderer, and a second WebGL renderer would recompile its
    // program/texture on the same context and leak the first. WebGL draws
    // the decoded VideoFrame directly on the GPU; the bitmap renderer does a
    // createImageBitmap copy per frame, so it is only the fallback.
    // enableCapture stays off (faster) — nothing reads canvas pixels back.
    rendererRef.current ??= createRenderer(canvas);
    const renderer = rendererRef.current;

    function createDecoder(): void {
      decoder = new WebCodecsVideoDecoder({ codec: ScrcpyVideoCodecId.H264, renderer });
      decoder.sizeChanged(({ width, height }) => {
        if (videoWidth !== width || videoHeight !== height) releaseActivePointer();
        videoWidth = width;
        videoHeight = height;
      });
      writer = decoder.writable.getWriter();
    }
    function disposeDecoder(): void {
      writer.close().catch(() => {});
      decoder.dispose();
    }
    createDecoder();

    function sendControl(message: Record<string, unknown>) {
      if (ws?.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify(message));
      return true;
    }
    function sendTouch(type: "touchDown" | "touchMove" | "touchUp", point = lastTouchPoint) {
      const message = {
        type,
        x: point.x,
        y: point.y,
        videoWidth: videoWidth || canvas!.width,
        videoHeight: videoHeight || canvas!.height,
        pointerId: 0,
      };
      if (type === "touchUp") {
        if (sendControl(message)) pendingTouchUp = null;
        else pendingTouchUp = message;
      } else {
        sendControl(message);
      }
    }
    function releaseActivePointer(point = lastTouchPoint) {
      if (activePointer === null) return;
      const pointerId = activePointer;
      activePointer = null;
      lastTouchPoint = point;
      sendTouch("touchUp", point);
      if (canvas!.hasPointerCapture(pointerId)) canvas!.releasePointerCapture(pointerId);
    }
    sendControlRef.current = sendControl;

    const RECONNECT_BASE_DELAY_MS = 500;
    const RECONNECT_MAX_DELAY_MS = 8000;
    const MAX_RECONNECT_ATTEMPTS = 6;

    function connect(): void {
      if (destroyed) return;
      // Defensive: never let a still-open previous socket keep running
      // once a new one is about to be created — see the "exited" handler's
      // own comment on why this matters (a stray socket stays registered
      // server-side as a live viewer until the OS times it out).
      if (ws && ws.readyState !== WebSocket.CLOSED) {
        releaseActivePointer();
        ws.close();
      }
      if (decoderDead) {
        disposeDecoder();
        createDecoder();
        decoderDead = false;
      }
      setHasFrame(false);
      setSecure(false);
      setStatus(reconnectAttempt === 0 ? "connecting" : "reconnecting");
      setReconnectAttempt(reconnectAttempt);

      const protocol = location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(
        `${protocol}//${location.host}/ws/device/${props.params.deviceId}`,
      );
      socket.binaryType = "arraybuffer";
      ws = socket;

      socket.addEventListener("open", () => {
        reconnectAttempt = 0;
        if (socket !== ws) return;
        if (pendingTouchUp) {
          socket.send(JSON.stringify(pendingTouchUp));
          pendingTouchUp = null;
        }
        setStatus("open");
        setLastError(null);
      });

      socket.addEventListener("message", (event) => {
        // A replaced socket must not feed the (possibly fresh) decoder.
        if (socket !== ws) return;
        if (typeof event.data === "string") {
          const message = parseControlMessage(event.data);
          if (message?.type === "exited") {
            setStatus("failed");
            // The server closes its own end right after sending this (see
            // routes/device.ts), but close() here too rather than relying
            // on that round trip — Retry/reconnect must never race a
            // still-open previous socket into existing alongside a new
            // one (connect() below would otherwise overwrite `ws` and
            // leave this one to linger as a phantom, still-subscribed
            // viewer until the OS eventually times it out).
            socket.close();
          } else if (message?.type === "secure") {
            setSecure(message.secure);
          } else if (message?.type === "clipboard") {
            // Device -> host clipboard. Every open panel for this device
            // gets the frame, so only the focused one writes; failures
            // (permission, insecure context) stay silent like the
            // terminal's copy-on-select — a background tab must not toast.
            if (document.hasFocus()) {
              void navigator.clipboard?.writeText(message.text).catch(() => {});
            }
          } else if (message?.type === "error") {
            // The server could not attach this socket and says why (routes/
            // device.ts): getOrCreate() failed, or — for a device on an agent
            // host — the relay timed out or the agent sent no video (#3526).
            // Shown, not silently dropped: it is actionable, unlike a
            // one-bad-packet decode error.
            setLastError(message.message);
            setStatus("failed");
            // A held finger is released on this socket while it is still
            // open (with `ws` detached, the touchUp would wait for the next
            // connection). Then detaching `ws` makes this socket's own
            // "close" a no-op: a reconnect would reset the error on its
            // "open" and put the panel back on "Waiting for video…" (#3526).
            // Retry starts over.
            releaseActivePointer();
            ws = null;
            socket.close();
          }
          return;
        }
        const packet = decodeVideoFrame(event.data as ArrayBuffer);
        if (!packet || decoderDead) return;
        const activeWriter = writer;
        activeWriter.write(packet).then(
          () => {
            if (destroyed || socket !== ws || activeWriter !== writer || decoderDead) return;
            if (++healthyPackets >= HEALTHY_PACKETS_TO_FORGIVE) {
              decoderFailures = 0;
              healthyPackets = 0;
            }
            if (packet.type === "data" && packet.keyframe) setHasFrame(true);
          },
          (err: unknown) => {
            if (destroyed || activeWriter !== writer || decoderDead) return;
            // The stream is permanently errored (see decoderDead above).
            decoderDead = true;
            healthyPackets = 0;
            decoderFailures += 1;
            setHasFrame(false);
            if (decoderFailures >= MAX_DECODER_FAILURES) {
              // Reconnecting hasn't helped — surface it rather than loop.
              // Detaching `ws` first makes this socket's own "close" a
              // no-op, so no reconnect is scheduled; Retry starts over.
              ws = null;
              socket.close();
              setLastError(
                `Video decoder failed: ${err instanceof Error ? err.message : String(err)}`,
              );
              setStatus("failed");
              return;
            }
            // Let the close handler's existing backoff do the reconnect;
            // connect() rebuilds the decoder. The server replays config and
            // sends a keyframe first (routes/device.ts).
            socket.close();
          },
        );
      });

      socket.addEventListener("close", () => {
        if (socket !== ws) return;
        releaseActivePointer();
        if (destroyed) return;
        setSecure(false);
        if (reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
          setStatus("failed");
          return;
        }
        const delay = Math.min(
          RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempt,
          RECONNECT_MAX_DELAY_MS,
        );
        reconnectAttempt += 1;
        reconnectTimer = setTimeout(connect, delay);
      });
    }

    retryRef.current = () => {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectAttempt = 0;
      decoderFailures = 0;
      connect();
    };

    connect();

    // Touch/scroll/key forwarding — coordinates are rescaled from CSS
    // pixels to the DECODED VIDEO's own pixel dimensions (videoWidth/
    // videoHeight, updated by decoder.sizeChanged above), not the canvas
    // element's backing-store size, since injectTouch/injectScroll
    // (routes/device.ts) need the video frame's own coordinate space.
    function canvasPoint(event: MouseEvent | Touch): { x: number; y: number } {
      const rect = canvas!.getBoundingClientRect();
      const width = videoWidth || canvas!.width;
      const height = videoHeight || canvas!.height;
      const scaleX = rect.width > 0 ? width / rect.width : 1;
      const scaleY = rect.height > 0 ? height / rect.height : 1;
      return {
        x: Math.max(0, Math.min(width - 1, (event.clientX - rect.left) * scaleX)),
        y: Math.max(0, Math.min(height - 1, (event.clientY - rect.top) * scaleY)),
      };
    }

    const onPointerDown = (event: PointerEvent) => {
      if (activePointer !== null || (event.pointerType === "mouse" && event.button !== 0)) return;
      event.preventDefault();
      activePointer = event.pointerId;
      canvas!.setPointerCapture(event.pointerId);
      canvas!.focus();
      lastTouchPoint = canvasPoint(event);
      sendTouch("touchDown");
    };
    const onPointerMove = (event: PointerEvent) => {
      if (activePointer !== event.pointerId) return;
      lastTouchPoint = canvasPoint(event);
      sendTouch("touchMove");
    };
    const onPointerUp = (event: PointerEvent) => {
      if (activePointer !== event.pointerId) return;
      releaseActivePointer(canvasPoint(event));
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (activePointer !== event.pointerId) return;
      releaseActivePointer(canvasPoint(event));
    };
    // Tracks hardware keys dispatched as `hidKey` down on iOS (keyed by
    // `KeyboardEvent.code` so aliased usages like top-row/numpad digits never
    // collide) along with whether LEFT_SHIFT (0xE1) was wrapped around a
    // shifted non-printable key.
    const activeIosHidKeys = new Map<string, { usage: number; shift: boolean }>();
    function releaseActiveIosHidKeys() {
      if (activeIosHidKeys.size === 0) return;
      let anyShifted = false;
      for (const { usage, shift } of activeIosHidKeys.values()) {
        sendControl({ type: "hidKey", usage, action: "up" });
        if (shift) anyShifted = true;
      }
      activeIosHidKeys.clear();
      if (anyShifted) {
        sendControl({ type: "hidKey", usage: 0xe1, action: "up" });
      }
    }

    const onWindowBlur = () => {
      releaseActivePointer();
      releaseActiveIosHidKeys();
    };
    const onCanvasBlur = () => {
      releaseActiveIosHidKeys();
    };
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const { x, y } = canvasPoint(event);
      sendControl({
        type: "scroll",
        x,
        y,
        videoWidth,
        videoHeight,
        // Normalized the same way scrcpy's own injectScroll expects
        // (float, not raw pixel deltas) — a fixed divisor is a reasonable
        // default absent a real device to tune it against.
        scrollX: -event.deltaX / 100,
        scrollY: -event.deltaY / 100,
      });
    };
    const onContextMenu = (event: MouseEvent) => event.preventDefault();
    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", onPointerCancel);
    canvas.addEventListener("lostpointercapture", onPointerCancel);
    window.addEventListener("blur", onWindowBlur);
    canvas.addEventListener("blur", onCanvasBlur);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("contextmenu", onContextMenu);

    // Sends a keyEvent down+up pair with the given AOSP KEYCODE_* and
    // AndroidKeyEventMeta bitmask (0 for "no modifiers").
    function sendKeyEvent(androidKeyCode: number, metaState: number) {
      sendControl({ type: "keyEvent", androidKeyCode, action: "down", metaState });
      sendControl({ type: "keyEvent", androidKeyCode, action: "up", metaState });
    }

    const onKeyDown = (event: KeyboardEvent) => {
      // Platform not known yet: route nothing rather than guess Android.
      if (platformRef.current === null) return;
      if (platformRef.current === "ios") {
        const chord =
          (event.ctrlKey || event.metaKey) && !event.altKey && !event.getModifierState("AltGraph");
        if (chord) {
          // Do NOT preventDefault on paste: cancelling the keydown would
          // cancel the browser's native `paste` event that onPaste reads.
          if (event.key.toLowerCase() === "v") return;
          event.preventDefault();
          return;
        }
        // Printable keys that need Shift, CapsLock, Alt/Option, AltGr
        // (ctrl+alt / AltGraph) or have no unshifted HID usage go through
        // `{ type: "text", text: event.key }` so the iOS driver's
        // `textToHidEvents` expands shifted characters (uppercase letters,
        // `! ? @ : ( ) # % $ & * +` and friends) with LEFT_SHIFT and unmapped
        // printable keys still type, while unshifted hardware keys and
        // non-printable keys (Enter, Escape, Backspace, Tab, arrows, ...) go
        // through `{ type: "hidKey", usage, action }`.
        const usage = keyboardEventToHidUsage(event.code);
        if (
          event.key.length === 1 &&
          (event.shiftKey ||
            event.altKey ||
            event.getModifierState("CapsLock") ||
            event.getModifierState("AltGraph") ||
            usage === null)
        ) {
          event.preventDefault();
          sendControl({ type: "text", text: event.key });
          return;
        }
        if (usage !== null) {
          event.preventDefault();
          if (!activeIosHidKeys.has(event.code)) {
            const shift = event.shiftKey;
            activeIosHidKeys.set(event.code, { usage, shift });
            if (shift) {
              sendControl({ type: "hidKey", usage: 0xe1, action: "down" });
            }
          }
          sendControl({ type: "hidKey", usage, action: "down" });
        }
        return;
      }
      // Ctrl/Cmd chords must never fall through to the printable-key branch
      // below (Ctrl+V used to type a literal "v"). AltGr reports as
      // ctrl+alt on Windows, so a chord excludes Alt/AltGraph — otherwise
      // "@ { [ \ €" on European layouts could not be typed.
      const chord =
        (event.ctrlKey || event.metaKey) && !event.altKey && !event.getModifierState("AltGraph");
      if (chord) {
        const key = event.key.toLowerCase();
        // Do NOT preventDefault on paste: cancelling the keydown would
        // cancel the browser's native `paste` event that onPaste reads.
        if (key === "v") return;
        event.preventDefault();
        if (key === "c" || key === "x") {
          // No metaState here — deliberately unchanged from before this
          // component sent metaState at all, since KEYCODE_COPY/CUT already
          // unambiguously encode the operation.
          const androidKeyCode = key === "c" ? KEYCODE_COPY : KEYCODE_CUT;
          sendControl({ type: "keyEvent", androidKeyCode, action: "down" });
          sendControl({ type: "keyEvent", androidKeyCode, action: "up" });
          return;
        }
        // Any other single alphanumeric chord (Ctrl+A select-all, Ctrl+Z
        // undo, Ctrl+Shift+Z redo, Ctrl+1..9, ...) — map to the AOSP
        // KEYCODE_* for that letter/digit and forward it with the Ctrl meta
        // bit (see CTRL_META_BITS above), folding in Shift's bit too. A
        // non-alphanumeric chord (e.g. Ctrl+/) has no mapping here and is
        // swallowed, same as every chord was before this change.
        let androidKeyCode: number | null = null;
        if (key.length === 1 && key >= "a" && key <= "z") {
          // KEYCODE_A(29)..KEYCODE_Z(54) map linearly from 'a'.
          androidKeyCode = 29 + (key.charCodeAt(0) - "a".charCodeAt(0));
        } else if (key.length === 1 && key >= "0" && key <= "9") {
          // KEYCODE_0(7)..KEYCODE_9(16) map linearly from '0'.
          androidKeyCode = 7 + (key.charCodeAt(0) - "0".charCodeAt(0));
        }
        if (androidKeyCode !== null) {
          const metaState = CTRL_META_BITS | (event.shiftKey ? SHIFT_META_BITS : 0);
          sendKeyEvent(androidKeyCode, metaState);
        }
        return;
      }
      const named = NAMED_KEYS[event.key];
      if (named) {
        event.preventDefault();
        const metaState = named.shiftAware && event.shiftKey ? SHIFT_META_BITS : 0;
        sendKeyEvent(named.code, metaState);
        return;
      }
      if (event.key.length === 1) {
        event.preventDefault();
        sendControl({ type: "text", text: event.key });
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (platformRef.current !== "ios") return;
      const active = activeIosHidKeys.get(event.code);
      if (active) {
        activeIosHidKeys.delete(event.code);
        event.preventDefault();
        sendControl({ type: "hidKey", usage: active.usage, action: "up" });
        if (active.shift) {
          sendControl({ type: "hidKey", usage: 0xe1, action: "up" });
        }
      }
    };
    canvas.addEventListener("keydown", onKeyDown);
    canvas.addEventListener("keyup", onKeyUp);

    // Host -> device clipboard. The native paste event is the single read
    // path (no readText: no permission prompt, works over plain HTTP, and
    // no double paste). scrcpy SET_CLIPBOARD+paste handles Unicode, unlike
    // the `text` inject path.
    const onPaste = (event: ClipboardEvent) => {
      event.preventDefault();
      const text = event.clipboardData?.getData("text/plain") ?? "";
      if (text) sendControl({ type: "clipboard", text });
    };
    canvas.addEventListener("paste", onPaste);

    return () => {
      destroyed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerCancel);
      canvas.removeEventListener("lostpointercapture", onPointerCancel);
      window.removeEventListener("blur", onWindowBlur);
      canvas.removeEventListener("blur", onCanvasBlur);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("contextmenu", onContextMenu);
      canvas.removeEventListener("keydown", onKeyDown);
      canvas.removeEventListener("keyup", onKeyUp);
      canvas.removeEventListener("paste", onPaste);
      if (activePointer !== null) {
        releaseActivePointer();
      }
      releaseActiveIosHidKeys();
      ws?.close();
      disposeDecoder();
      sendControlRef.current = () => {};
      retryRef.current = () => {};
    };
    // Bound to the device id, not this panel's own lifetime — same posture
    // as BrowserPane.tsx/TerminalPane.tsx.
  }, [props.params.deviceId]);

  const isIos = devicePlatform === "ios";
  const isAndroid = devicePlatform === "android";
  const controlsDisabled = status !== "open" || stopped || removed;
  return (
    <div className="browser-pane">
      <div
        className="device-toolbar"
        role="toolbar"
        aria-label={
          isIos ? "iOS device controls" : isAndroid ? "Android device controls" : "Device controls"
        }
      >
        {isIos && (
          <div className="device-toolbar-group" aria-label="Device buttons">
            <button
              onPointerDown={(event) => event.preventDefault()}
              title="Home"
              aria-label="Home"
              disabled={controlsDisabled}
              onClick={() => sendControlRef.current({ type: "button", button: "home" })}
            >
              <HomeIcon {...TOOLBAR_ICON} />
            </button>
            <button
              onPointerDown={(event) => event.preventDefault()}
              title="Lock"
              aria-label="Lock"
              disabled={controlsDisabled}
              onClick={() => sendControlRef.current({ type: "button", button: "lock" })}
            >
              <PowerIcon {...TOOLBAR_ICON} />
            </button>
          </div>
        )}
        {isAndroid && (
          <>
            <div className="device-toolbar-group" aria-label="Navigation">
              <button
                onPointerDown={(event) => event.preventDefault()}
                title="Back"
                aria-label="Back"
                disabled={controlsDisabled}
                onClick={() => sendControlRef.current({ type: "back" })}
              >
                <ChevronLeftIcon {...TOOLBAR_ICON} />
              </button>
              <button
                onPointerDown={(event) => event.preventDefault()}
                title="Home"
                aria-label="Home"
                disabled={controlsDisabled}
                onClick={() => pressKey(3)}
              >
                <HomeIcon {...TOOLBAR_ICON} />
              </button>
              <button
                onPointerDown={(event) => event.preventDefault()}
                title="Recent apps"
                aria-label="Recent apps"
                disabled={controlsDisabled}
                onClick={() => pressKey(187)}
              >
                <RecentsIcon {...TOOLBAR_ICON} />
              </button>
            </div>
            <div className="device-toolbar-group" aria-label="Device buttons">
              <button
                onPointerDown={(event) => event.preventDefault()}
                title="Power"
                aria-label="Power"
                disabled={controlsDisabled}
                onClick={() => pressKey(26)}
              >
                <PowerIcon {...TOOLBAR_ICON} />
              </button>
              <button
                onPointerDown={(event) => event.preventDefault()}
                title="Volume down"
                aria-label="Volume down"
                disabled={controlsDisabled}
                onClick={() => pressKey(25)}
              >
                <VolumeDownIcon {...TOOLBAR_ICON} />
              </button>
              <button
                onPointerDown={(event) => event.preventDefault()}
                title="Volume up"
                aria-label="Volume up"
                disabled={controlsDisabled}
                onClick={() => pressKey(24)}
              >
                <VolumeUpIcon {...TOOLBAR_ICON} />
              </button>
            </div>
          </>
        )}
        <div className="device-toolbar-group" aria-label="Display">
          {isAndroid && (
            <button
              onPointerDown={(event) => event.preventDefault()}
              title="Rotate device"
              aria-label="Rotate device"
              disabled={controlsDisabled}
              onClick={() => sendControlRef.current({ type: "rotate" })}
            >
              <RotateIcon {...TOOLBAR_ICON} />
            </button>
          )}
          <button
            onPointerDown={(event) => event.preventDefault()}
            title="Download screenshot"
            aria-label="Download screenshot"
            disabled={controlsDisabled || takingScreenshot}
            onClick={() => void takeScreenshot()}
          >
            {takingScreenshot ? (
              <SpinnerIcon {...TOOLBAR_ICON} className="device-toolbar-spin" />
            ) : (
              <DownloadIcon {...TOOLBAR_ICON} />
            )}
          </button>
          {canCopyImage() && (
            <button
              onPointerDown={(event) => event.preventDefault()}
              title="Copy screenshot to clipboard"
              aria-label="Copy screenshot to clipboard"
              disabled={controlsDisabled || copyingScreenshot}
              onClick={copyScreenshot}
            >
              {copyingScreenshot ? (
                <SpinnerIcon {...TOOLBAR_ICON} className="device-toolbar-spin" />
              ) : screenshotCopied ? (
                <CheckIcon {...TOOLBAR_ICON} />
              ) : (
                <CopyIcon {...TOOLBAR_ICON} />
              )}
            </button>
          )}
          <button
            onPointerDown={(event) => event.preventDefault()}
            title={showFrame ? "Hide device frame" : "Show device frame"}
            aria-label={showFrame ? "Hide device frame" : "Show device frame"}
            aria-pressed={showFrame}
            onClick={toggleFrame}
          >
            <DeviceIcon {...TOOLBAR_ICON} />
          </button>
        </div>
      </div>
      <div className="browser-pane-canvas-wrap">
        <div className={`device-frame${showFrame ? " visible" : ""}`}>
          <canvas ref={canvasRef} className="browser-pane-canvas device-pane-canvas" tabIndex={0} />
        </div>
        {lastError && <div className="browser-pane-error-toast">{lastError}</div>}
        {status !== "unsupported" && (showConnectionOverlay || showSecureNotice) && (
          <div
            role={showSecureNotice ? "status" : undefined}
            // While merely waiting for the first frame, let taps/keys through
            // to the canvas — poking the screen is how you wake an idle one.
            style={
              status === "open" && !stopped && !removed ? { pointerEvents: "none" } : undefined
            }
            className={`terminal-status-overlay ${
              stopped || removed ? "failed" : status === "open" ? "connecting" : status
            }`}
          >
            {showSecureNotice ? (
              <span className="terminal-status-text">
                This screen is protected from capture (FLAG_SECURE) — press Back or use{" "}
                {isPhysical ? "the device itself" : "the emulator's own window"}
              </span>
            ) : removed ? (
              <>
                <WifiOffIcon size={22} style={{ color: "var(--dim)" }} />
                <span className="terminal-status-text">
                  This device was deleted — its row is gone, so there is nothing to reconnect to.
                </span>
              </>
            ) : stopped ? (
              <>
                <StopIcon size={22} style={{ color: "var(--dim)" }} />
                <span className="terminal-status-text">Device stopped</span>
                <button className="terminal-status-retry" onClick={handleStart} disabled={starting}>
                  <PlayIcon size={13} />
                  {starting ? "Starting…" : "Start device"}
                </button>
              </>
            ) : (
              (status === "connecting" || status === "open") && (
                <>
                  <Spinner variant="connecting" />
                  <span className="terminal-status-text">
                    {status === "open" ? "Waiting for video…" : "Connecting…"}
                  </span>
                </>
              )
            )}
            {status === "reconnecting" && !stopped && !removed && (
              <>
                <Spinner variant="reconnecting" />
                <span className="terminal-status-text">
                  Reconnecting… <span style={{ color: "var(--muted)" }}>({reconnectAttempt})</span>
                </span>
              </>
            )}
            {status === "failed" && !stopped && !removed && (
              <>
                <WifiOffIcon size={22} style={{ color: "var(--r)" }} />
                <span className="terminal-status-text">Disconnected</span>
                <button className="terminal-status-retry" onClick={() => retryRef.current()}>
                  <RefreshIcon size={13} />
                  Retry now
                </button>
              </>
            )}
          </div>
        )}
        {status === "unsupported" && (
          <div className="terminal-status-overlay failed">
            <WifiOffIcon size={22} style={{ color: "var(--r)" }} />
            <span className="terminal-status-text">
              This browser doesn't support WebCodecs — the device panel needs a current
              Chromium-based browser.
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
