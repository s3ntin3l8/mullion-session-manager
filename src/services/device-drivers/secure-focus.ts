/** Android's focused window and its flags appear in separate dumpsys sections. */
export function parseSecureFocus(dumpsysWindow: string): "secure" | "not-secure" | "no-focus" {
  const focus = /^\s*mCurrentFocus=Window\{([^\s}]+)/m.exec(dumpsysWindow)?.[1];
  if (!focus) return "no-focus";

  let focusedWindow = false;
  for (const line of dumpsysWindow.split("\n")) {
    const window = /^\s*Window #\d+ Window\{([^\s}]+)/.exec(line);
    if (window) {
      if (focusedWindow) break;
      focusedWindow = window[1] === focus;
    } else if (focusedWindow && /^\s*fl=/.test(line)) {
      return /\bSECURE\b/.test(line) ? "secure" : "not-secure";
    }
  }
  return "not-secure";
}
