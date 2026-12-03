import type { ReactNode } from "react";
import {
  CheckIcon,
  ChevronLeftIcon,
  CopyIcon,
  DeviceIcon,
  DownloadIcon,
  HomeIcon,
  KeyboardIcon,
  PowerIcon,
  RecentsIcon,
  RotateIcon,
  SpinnerIcon,
  VolumeDownIcon,
  VolumeUpIcon,
} from "./ui/icons.js";
import type { DevicePlatform } from "./api/index.js";

// One size/weight for every toolbar glyph — see ui/icons.tsx's note on why
// the old Unicode glyphs never lined up.
const TOOLBAR_ICON = { size: 18, strokeWidth: 1.8 } as const;

export interface DeviceToolbarProps {
  /** "pane": the full toolbar a grid pane shows. "compact": the right
   *  sidebar's one row (#3748): rotate, home, back, keyboard, screenshot. */
  variant: "pane" | "compact";
  platform: DevicePlatform | null;
  /** Every device control is off: no open stream, or the device is stopped
   *  or gone. The frame toggle stays usable. */
  disabled: boolean;
  send: (message: Record<string, unknown>) => void;
  pressKey: (androidKeyCode: number) => void;
  screenshot: { busy: boolean; take: () => void };
  /** Copy-to-clipboard; omitted where the browser cannot write an image. */
  copy?: { busy: boolean; done: boolean; run: () => void };
  frame: { shown: boolean; toggle: () => void };
  /** Puts keyboard focus on the screen, so typing reaches the device. */
  focusScreen: () => void;
}

function ToolbarButton(props: {
  title: string;
  disabled?: boolean;
  pressed?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      // Keeps focus on the screen: a toolbar click must not take the
      // keyboard away from the device.
      onPointerDown={(event) => event.preventDefault()}
      title={props.title}
      aria-label={props.title}
      aria-pressed={props.pressed}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

// The device pane's controls. One component for both the grid pane and the
// right sidebar's Devices view, so the two cannot drift: each button sends
// exactly what it sends in the other.
export function DeviceToolbar({
  variant,
  platform,
  disabled,
  send,
  pressKey,
  screenshot,
  copy,
  frame,
  focusScreen,
}: DeviceToolbarProps) {
  const isIos = platform === "ios";
  const isAndroid = platform === "android";
  const label = isIos
    ? "iOS device controls"
    : isAndroid
      ? "Android device controls"
      : "Device controls";
  const rotate = isAndroid && (
    <ToolbarButton
      title="Rotate device"
      disabled={disabled}
      onClick={() => send({ type: "rotate" })}
    >
      <RotateIcon {...TOOLBAR_ICON} />
    </ToolbarButton>
  );
  const home = (isIos || isAndroid) && (
    <ToolbarButton
      title="Home"
      disabled={disabled}
      onClick={() => (isIos ? send({ type: "button", button: "home" }) : pressKey(3))}
    >
      <HomeIcon {...TOOLBAR_ICON} />
    </ToolbarButton>
  );
  const back = isAndroid && (
    <ToolbarButton title="Back" disabled={disabled} onClick={() => send({ type: "back" })}>
      <ChevronLeftIcon {...TOOLBAR_ICON} />
    </ToolbarButton>
  );
  const download = (
    <ToolbarButton
      title="Download screenshot"
      disabled={disabled || screenshot.busy}
      onClick={screenshot.take}
    >
      {screenshot.busy ? (
        <SpinnerIcon {...TOOLBAR_ICON} className="device-toolbar-spin" />
      ) : (
        <DownloadIcon {...TOOLBAR_ICON} />
      )}
    </ToolbarButton>
  );

  if (variant === "compact") {
    return (
      <div className="device-toolbar compact" role="toolbar" aria-label={label}>
        {rotate}
        {home}
        {back}
        <ToolbarButton title="Type on the device" disabled={disabled} onClick={focusScreen}>
          <KeyboardIcon {...TOOLBAR_ICON} />
        </ToolbarButton>
        {download}
      </div>
    );
  }

  return (
    <div className="device-toolbar" role="toolbar" aria-label={label}>
      {isIos && (
        <div className="device-toolbar-group" aria-label="Device buttons">
          {home}
          <ToolbarButton
            title="Lock"
            disabled={disabled}
            onClick={() => send({ type: "button", button: "lock" })}
          >
            <PowerIcon {...TOOLBAR_ICON} />
          </ToolbarButton>
        </div>
      )}
      {isAndroid && (
        <>
          <div className="device-toolbar-group" aria-label="Navigation">
            {back}
            {home}
            <ToolbarButton title="Recent apps" disabled={disabled} onClick={() => pressKey(187)}>
              <RecentsIcon {...TOOLBAR_ICON} />
            </ToolbarButton>
          </div>
          <div className="device-toolbar-group" aria-label="Device buttons">
            <ToolbarButton title="Power" disabled={disabled} onClick={() => pressKey(26)}>
              <PowerIcon {...TOOLBAR_ICON} />
            </ToolbarButton>
            <ToolbarButton title="Volume down" disabled={disabled} onClick={() => pressKey(25)}>
              <VolumeDownIcon {...TOOLBAR_ICON} />
            </ToolbarButton>
            <ToolbarButton title="Volume up" disabled={disabled} onClick={() => pressKey(24)}>
              <VolumeUpIcon {...TOOLBAR_ICON} />
            </ToolbarButton>
          </div>
        </>
      )}
      <div className="device-toolbar-group" aria-label="Display">
        {rotate}
        {download}
        {copy && (
          <ToolbarButton
            title="Copy screenshot to clipboard"
            disabled={disabled || copy.busy}
            onClick={copy.run}
          >
            {copy.busy ? (
              <SpinnerIcon {...TOOLBAR_ICON} className="device-toolbar-spin" />
            ) : copy.done ? (
              <CheckIcon {...TOOLBAR_ICON} />
            ) : (
              <CopyIcon {...TOOLBAR_ICON} />
            )}
          </ToolbarButton>
        )}
        <ToolbarButton
          title={frame.shown ? "Hide device frame" : "Show device frame"}
          pressed={frame.shown}
          onClick={frame.toggle}
        >
          <DeviceIcon {...TOOLBAR_ICON} />
        </ToolbarButton>
      </div>
    </div>
  );
}
