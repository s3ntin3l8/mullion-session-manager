import type { PointerEvent as ReactPointerEvent } from "react";
import { MicIcon } from "../ui/icons.js";
import type { HostMicrophoneState } from "../voice/useHostMicrophone.js";
import type { VoiceDictationController } from "../voice/useVoiceDictation.js";

// Push-to-talk mic button for TerminalPane, next to the "attach image"
// button (see that file's own overlay-collision comment: top-right is
// shared by both on a fine pointer; coarse pointers get a key in the key
// bar instead).
//
// This component owns only the gesture -> press()/release()/cancel() wiring
// and the dictation card's render; all dictation state and logic lives
// in useVoiceDictation.ts (TerminalPane owns that hook instance, since the
// actual insertion — pasteToTerminal — needs the mount effect's closures).
export interface VoiceMicButtonProps {
  voice: VoiceDictationController;
  /** "overlay": the fine-pointer top-right slot over the terminal.
   * "keyBar": a key in MobileKeyBar (coarse pointers) — the floating
   * bottom-right FAB it replaced covered the terminal's prompt. */
  variant: "overlay" | "keyBar";
}

const VOICE_CARD_HEAD = {
  listening: ["Listening", "Release to insert"],
  latched: ["Listening", "Tap again to insert"],
  stopping: ["Stopping…", ""],
} as const;

export function VoiceMicButton({ voice, variant }: VoiceMicButtonProps) {
  const { phase, finalText, interimText } = voice;
  const listening = phase !== "idle";
  // An insecure origin has the API, but calling it can only fail.
  const disabled = !voice.isSecureContext;

  // preventDefault on pointerdown (not just onClick) is what keeps the
  // terminal's own focus — and, on mobile, its on-screen keyboard — from
  // being stolen by this button's own default focus-on-mousedown behavior.
  // Same rationale, verbatim, as MobileKeyBar.tsx's own onPointerDown
  // handler; TerminalPane.tsx's caller is responsible for the OTHER half
  // (refocusing the terminal once dictation actually inserts text), since
  // only it has the live `term` reference.
  function handlePointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    event.preventDefault();
    if (disabled) return;
    // Lets a finger sliding off this button during a hold still deliver its
    // eventual pointerup HERE rather than wherever it happens to end up —
    // without this, a hold that drifts off a 44px touch target during
    // speech would silently leave the mic listening forever.
    event.currentTarget.setPointerCapture(event.pointerId);
    voice.press();
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLButtonElement>) {
    if (disabled) return;
    event.currentTarget.releasePointerCapture(event.pointerId);
    voice.release();
  }

  function handlePointerCancel(event: ReactPointerEvent<HTMLButtonElement>) {
    if (disabled) return;
    event.currentTarget.releasePointerCapture(event.pointerId);
    // A genuine pointercancel (not a plain lift) means the OS/browser
    // interrupted the gesture — a system dialog, a scroll takeover — not a
    // deliberate release. Discarding rather than inserting matches the
    // principle that a misheard/interrupted dictation should never
    // surprise-insert text into the CLI's prompt.
    voice.cancel();
  }

  return (
    <>
      <button
        type="button"
        className={[
          ...(variant === "keyBar"
            ? ["mobile-key-bar-btn", "mobile-key-bar-mic"]
            : ["pane-tab-btn", "terminal-voice-btn"]),
          listening ? "listening" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        title={
          disabled
            ? "Dictation needs an https:// origin"
            : phase === "idle"
              ? "Hold or tap to dictate"
              : VOICE_CARD_HEAD[phase][1] || VOICE_CARD_HEAD[phase][0]
        }
        aria-label={listening ? "Stop dictation" : "Start dictation"}
        aria-pressed={listening}
        disabled={disabled}
        style={{ touchAction: "none", userSelect: "none" }}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
      >
        <MicIcon size={variant === "keyBar" ? 16 : 14} />
      </button>
      {listening && (
        <div className="terminal-voice-card">
          <div className="terminal-voice-card-head">
            {VOICE_CARD_HEAD[phase][0]}
            <span>{VOICE_CARD_HEAD[phase][1]}</span>
          </div>
          <div className="terminal-voice-card-text">
            <div>
              {finalText}{" "}
              {/* Only this is live: the final text would be read out whole again on
                  every phrase. */}
              <em aria-live="polite">{interimText}</em>
              {!finalText && !interimText && phase !== "stopping" && <em>Say something…</em>}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

const SHARE_MIC_TITLES: Record<HostMicrophoneState, string> = {
  off: "Share microphone with the CLI",
  shared: "Microphone shared — click to stop",
  sending: "Sending audio to the CLI — click to stop",
};

/** Lends the browser's microphone to the CLI's own dictation
 * (voice/useHostMicrophone.ts), and says so when the CLI asks for it. */
export function ShareMicButton({
  state,
  wanted,
  right,
  onShare,
  onStop,
}: {
  state: HostMicrophoneState;
  wanted: boolean;
  right: number;
  onShare: () => void;
  onStop: () => void;
}) {
  return (
    <>
      <button
        type="button"
        className={`pane-tab-btn terminal-share-mic-btn ${state}`}
        style={{ right }}
        title={SHARE_MIC_TITLES[state]}
        aria-label={SHARE_MIC_TITLES[state]}
        aria-pressed={state !== "off"}
        onClick={state === "off" ? onShare : onStop}
      >
        <MicIcon size={14} />
      </button>
      {wanted && (
        <div className="terminal-mic-wanted" role="alert">
          The CLI wants to record. Share your microphone, then start its dictation again.
          <button type="button" onClick={onShare}>
            Share microphone
          </button>
        </div>
      )}
    </>
  );
}
