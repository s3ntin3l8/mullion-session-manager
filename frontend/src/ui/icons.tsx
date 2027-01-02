// SVG path data ported 1:1 from the Claude Design "Cmux design integration"
// project (Cmux Redesign.dc.html / Cmux States.dc.html) — kept as one shared
// module since Toolbar/Sidebar/CommandPalette/Dock/PaneTab all reuse the
// same icon set rather than each inlining its own copy of the paths.
import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 15, children, ...rest }: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      {...rest}
    >
      {children}
    </svg>
  );
}

export function SidebarToggleIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <line x1="9" y1="4" x2="9" y2="20" />
    </Svg>
  );
}

// Mirror of SidebarToggleIcon with the divider on the right — the right
// sidebar's palette affordance.
export function RightSidebarIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <line x1="15" y1="4" x2="15" y2="20" />
    </Svg>
  );
}

export function PinIcon(props: IconProps) {
  return (
    <Svg strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M12 17v5" />
      <path d="M9 3h6l-1 6 3 3v2H7v-2l3-3-1-6Z" />
    </Svg>
  );
}

// "Following the active panel" — a crosshair, as opposed to PinIcon's pinned.
export function FollowIcon(props: IconProps) {
  return (
    <Svg strokeLinecap="round" strokeLinejoin="round" {...props}>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2v4M12 18v4M2 12h4M18 12h4" />
    </Svg>
  );
}

export function BellIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.7 21a2 2 0 0 1-3.4 0" />
    </Svg>
  );
}

// #719 — the per-session mute toggle's "muted" state, a bell with a
// diagonal slash (mirrors the common notification-off glyph). Same stroke
// defaults as BellIcon above so they pair visually in the same menu.
export function BellOffIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.7 21a2 2 0 0 1-3.4 0" />
      <line x1="3" y1="3" x2="21" y2="21" />
    </Svg>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <Svg strokeWidth={2} strokeLinecap="round" {...props}>
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </Svg>
  );
}

export function GridIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="7" height="7" rx="1.4" />
      <rect x="14" y="4" width="7" height="7" rx="1.4" />
      <rect x="3" y="15" width="7" height="5" rx="1.4" />
      <rect x="14" y="15" width="7" height="5" rx="1.4" />
    </Svg>
  );
}

// List-view glyph (issue #211's view switcher) — pairs with GridIcon above
// as the two states of the Toolbar's list/Kanban toggle (ViewModeToggle.tsx).
// A generic line icon, not ported from the reference design (the Kanban
// view postdates it).
export function ListIcon(props: IconProps) {
  return (
    <Svg strokeLinecap="round" {...props}>
      <line x1="8" y1="6" x2="21" y2="6" />
      <line x1="8" y1="12" x2="21" y2="12" />
      <line x1="8" y1="18" x2="21" y2="18" />
      <line x1="3" y1="6" x2="3.01" y2="6" />
      <line x1="3" y1="12" x2="3.01" y2="12" />
      <line x1="3" y1="18" x2="3.01" y2="18" />
    </Svg>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.9} {...props}>
      <circle cx="11" cy="11" r="7" />
      <line x1="21" y1="21" x2="16.5" y2="16.5" />
    </Svg>
  );
}

export function FilterIcon(props: IconProps) {
  return (
    <Svg strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M3 5h18l-7 8.5V19l-4 2v-7.5z" />
    </Svg>
  );
}

export function SortIcon(props: IconProps) {
  return (
    <Svg strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M8 4v16M4 16l4 4 4-4M16 20V4M12 8l4-4 4 4" />
    </Svg>
  );
}

export function SunIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.6} strokeLinecap="round" {...props}>
      <circle cx="12" cy="12" r="4.5" />
      <line x1="12" y1="1.5" x2="12" y2="4" />
      <line x1="12" y1="20" x2="12" y2="22.5" />
      <line x1="3.5" y1="3.5" x2="5.3" y2="5.3" />
      <line x1="18.7" y1="18.7" x2="20.5" y2="20.5" />
      <line x1="1.5" y1="12" x2="4" y2="12" />
      <line x1="20" y1="12" x2="22.5" y2="12" />
      <line x1="3.5" y1="20.5" x2="5.3" y2="18.7" />
      <line x1="18.7" y1="5.3" x2="20.5" y2="3.5" />
    </Svg>
  );
}

export function MoonIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z" />
    </Svg>
  );
}

export function GearIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.6} {...props}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </Svg>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <Svg strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <polyline points="6 9 12 15 18 9" />
    </Svg>
  );
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <Svg strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <polyline points="9 18 15 12 9 6" />
    </Svg>
  );
}

export function ChevronLeftIcon(props: IconProps) {
  return (
    <Svg strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <polyline points="15 18 9 12 15 6" />
    </Svg>
  );
}

export function StatsIcon(props: IconProps) {
  return (
    <Svg strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M4 4v16h16" />
      <path d="M9 16v-4M14 16V8M19 16v-6" />
    </Svg>
  );
}

export function FolderIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.6} {...props}>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </Svg>
  );
}

// #3055 — the right rail's Project view. A briefcase, since the gear means
// Settings on the left rail and the folder is the Files view.
export function BriefcaseIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.6} {...props}>
      <rect x="3" y="7" width="18" height="13" rx="2" />
      <path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M3 13h18" />
    </Svg>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <Svg strokeWidth={2} strokeLinecap="round" {...props}>
      <path d="M18 6 6 18M6 6l12 12" />
    </Svg>
  );
}

export function OverflowIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 16}
      height={props.size ?? 16}
      viewBox="0 0 24 24"
      fill="currentColor"
      {...props}
    >
      <circle cx="12" cy="5" r="1.6" />
      <circle cx="12" cy="12" r="1.6" />
      <circle cx="12" cy="19" r="1.6" />
    </svg>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <Svg strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M4 12.5l5 5L20 6.5" />
    </Svg>
  );
}

export function KillIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.9} {...props}>
      <circle cx="12" cy="12" r="9" />
      <line x1="12" y1="7" x2="12" y2="13" />
      <line x1="12" y1="16.5" x2="12" y2="16.6" />
    </Svg>
  );
}

export function RenameIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} {...props}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
    </Svg>
  );
}

export function SaveIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" />
      <path d="M17 21v-8H7v8" />
      <path d="M7 3v5h8" />
    </Svg>
  );
}

export function UndoIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M3 7v6h6" />
      <path d="M21 17a9 9 0 0 0-15-6.7L3 13" />
    </Svg>
  );
}

export function MoveIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} {...props}>
      <polyline points="5 9 2 12 5 15" />
      <polyline points="9 5 12 2 15 5" />
      <polyline points="15 19 12 22 9 19" />
      <polyline points="19 9 22 12 19 15" />
      <line x1="2" y1="12" x2="22" y2="12" />
      <line x1="12" y1="2" x2="12" y2="22" />
    </Svg>
  );
}

// Ported verbatim from the design's connecting/reconnecting overlay — a
// partial arc, spun via the .terminal-status-spinner CSS classes (1s
// connecting / 1.4s reconnecting, colored --muted/--o respectively).
export function SpinnerIcon(props: IconProps) {
  return (
    <Svg strokeWidth={2} strokeLinecap="round" {...props}>
      <path d="M21 12a9 9 0 1 1-6.2-8.5" />
    </Svg>
  );
}

export function RefreshIcon(props: IconProps) {
  return (
    <Svg strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <polyline points="21 4 21 10 15 10" />
      <path d="M18.5 15a8 8 0 1 1-1.9-8.3L21 10" />
    </Svg>
  );
}

export function SplitRightIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <line x1="13" y1="4" x2="13" y2="20" />
    </Svg>
  );
}

export function SplitDownIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="4" y="3" width="16" height="18" rx="2" />
      <line x1="4" y1="13" x2="20" y2="13" />
    </Svg>
  );
}

// Fill-based "start a session" glyph. It takes its colour from the
// surrounding text (`currentColor`) so it stays readable on light and dark
// surfaces and when disabled; a surface that wants a white glyph (e.g. an
// accent badge) sets `color` on the wrapper.
export function PlayTriangleIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 15}
      height={props.size ?? 15}
      viewBox="0 0 24 24"
      fill="currentColor"
      {...props}
    >
      <polygon points="7 5 18 12 7 19" />
    </svg>
  );
}

// A terminal-window-with-prompt glyph for the "project open, no sessions"
// empty state. The extraction only partially captured this one's exact path
// data ("rect + polyline + line") — this is a close, standard reconstruction
// of that description rather than a byte-exact port.
export function TerminalPromptIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <polyline points="7 9 10 12 7 15" strokeLinecap="round" strokeLinejoin="round" />
      <line x1="12" y1="15" x2="16" y2="15" strokeLinecap="round" />
    </Svg>
  );
}

// A magnifier with an alert mark, for "discovery ran, nothing found."
export function SearchAlertIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} {...props}>
      <circle cx="10" cy="10" r="7" />
      <line x1="21" y1="21" x2="15.5" y2="15.5" />
      <line x1="10" y1="7" x2="10" y2="11" />
      <line x1="10" y1="13.5" x2="10" y2="13.6" />
    </Svg>
  );
}

// Ported verbatim from the design's "Disconnected" state.
export function WifiOffIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} strokeLinecap="round" {...props}>
      <path d="M8.5 16.5a5 5 0 0 1 7 0" />
      <path d="M2 8.8a15 15 0 0 1 20 0" />
      <line x1="1" y1="1" x2="23" y2="23" />
      <line x1="12" y1="20" x2="12.01" y2="20" />
    </Svg>
  );
}

// The extraction's description ("warning-triangle SVG") was truncated
// mid-path — this is the standard, widely-recognized alert-triangle glyph
// rather than a byte-exact port of the design's own path data.
export function WarningTriangleIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </Svg>
  );
}

// #1997 — a clock, for a queued task that is waiting to dispatch (TaskCard,
// TaskDetail): "not yet", deliberately not the warning triangle a terminal
// failure gets.
export function ClockIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <circle cx="12" cy="12" r="9" />
      <polyline points="12 7 12 12 15.5 14" />
    </Svg>
  );
}

// #667 — a "no entry" circle-with-slash, for a task blocked on an open
// GitHub issue dependency (UnifiedBoard.tsx's TaskCard, TaskDetail.tsx).
// Deliberately not a padlock: a lock reads as "permissions", not
// "ordering" — this needs to read as "can't proceed yet" at a glance, at
// the same 11px size WarningTriangleIcon is used at nearby.
export function BlockedIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} {...props}>
      <circle cx="12" cy="12" r="9" />
      <line x1="5.6" y1="5.6" x2="18.4" y2="18.4" />
    </Svg>
  );
}

// The extraction's description ("two stacked rects + status dots") — same
// caveat as WarningTriangleIcon, a close standard reconstruction.
export function ServerRackIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} {...props}>
      <rect x="2" y="3" width="20" height="7" rx="1.8" />
      <rect x="2" y="14" width="20" height="7" rx="1.8" />
      <line x1="6" y1="6.5" x2="6.01" y2="6.5" />
      <line x1="6" y1="17.5" x2="6.01" y2="17.5" />
    </Svg>
  );
}

export function PlugIcon(props: IconProps) {
  return (
    <Svg strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M9 3v5M15 3v5M7 8h10v3a5 5 0 0 1-5 5 5 5 0 0 1-5-5V8Z" />
      <path d="M12 16v5" />
    </Svg>
  );
}

export function DiskIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} {...props}>
      <line x1="22" y1="12" x2="2" y2="12" />
      <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
      <line x1="6" y1="16" x2="6.01" y2="16" />
      <line x1="10" y1="16" x2="10.01" y2="16" />
    </Svg>
  );
}

// A 6-dot drag handle, ported verbatim from the design's "reorder group" /
// "drag session into group" mockups (Cmux States.dc.html, section 07) — the
// only draggable element on a workspace/group row (see reorder.ts / the
// plan's Phase 4d design decision #1: the grip is the drag source, never
// the row itself).
export function GripIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.7} {...props}>
      <circle cx="9" cy="6" r="1" />
      <circle cx="15" cy="6" r="1" />
      <circle cx="9" cy="12" r="1" />
      <circle cx="15" cy="12" r="1" />
      <circle cx="9" cy="18" r="1" />
      <circle cx="15" cy="18" r="1" />
    </Svg>
  );
}

export function DockIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.7} {...props}>
      <rect x="3" y="14" width="18" height="6" rx="1.6" />
      <rect x="3" y="4" width="18" height="6" rx="1.6" />
    </Svg>
  );
}

// Settings nav icons ported verbatim from the reference design's 1a nav
// rail (Settings.dc.html) — Appearance's half-filled circle, Launchers'
// bolt, and Sessions' stacked-layers glyph don't exist elsewhere in this
// icon set. Terminal/Projects/Notifications/Server reuse
// TerminalPromptIcon/FolderIcon/BellIcon/ServerRackIcon above (same paths
// the reference uses for those four).
export function AppearanceIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.7} {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function AccountIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.7} {...props}>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21a8 8 0 0 1 16 0" />
    </Svg>
  );
}

export function BoltIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.6} strokeLinejoin="round" {...props}>
      <path d="M13 2 4 14h6l-1 8 9-12h-6z" />
    </Svg>
  );
}

export function LayersIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.7} strokeLinejoin="round" {...props}>
      <path d="M12 3 2 8l10 5 10-5z" />
      <path d="M2 13l10 5 10-5" />
    </Svg>
  );
}

// Not part of the reference design (multi-host support, issue #26, postdates
// the original Settings nav port above) — a plain three-node network glyph
// for the Hosts settings tab, in the same simple-line-icon style as its
// neighbors rather than a byte-exact design port.
export function HostsIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.7} {...props}>
      <circle cx="12" cy="5" r="2.4" />
      <circle cx="5" cy="18" r="2.4" />
      <circle cx="19" cy="18" r="2.4" />
      <line x1="10.4" y1="6.9" x2="6.6" y2="16.1" />
      <line x1="13.6" y1="6.9" x2="17.4" y2="16.1" />
    </Svg>
  );
}

// The one brand mark in this set (issue #27) — every other icon here is a
// generic line glyph, but a GitHub connection control needs to actually
// read as GitHub. Path is Primer/Octicons' "mark-github" (16x16 viewBox,
// filled) rather than this file's usual 24x24 stroke convention — both are
// overridable per-icon since Svg spreads its props last.
export function GitHubIcon(props: IconProps) {
  return (
    <Svg viewBox="0 0 16 16" fill="currentColor" stroke="none" {...props}>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.22.48-2.69-1.07-2.69-1.07-.36-.92-.88-1.17-.88-1.17-.72-.49.05-.48.05-.48.79.06 1.21.82 1.21.82.71 1.21 1.86.86 2.31.66.07-.52.28-.86.51-1.06-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
    </Svg>
  );
}

// Git status/branch trigger (issue #76/#96) — the standard three-circle
// branch glyph, a generic line icon (unlike GitHubIcon's brand mark above)
// so it reads distinctly from the GitHub integration's own icon.
export function GitBranchIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <line x1="6" y1="3" x2="6" y2="15" />
      <circle cx="18" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="M18 9a9 9 0 0 1-9 9" />
    </Svg>
  );
}

export function HistoryIcon(props: IconProps) {
  return (
    <Svg strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <polyline points="3 3 3 8 8 8" />
      <polyline points="12 7 12 12 15 14" />
    </Svg>
  );
}

export function FilePlusIcon(props: IconProps) {
  return (
    <Svg strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <polyline points="14 3 14 8 19 8" />
      <line x1="12" y1="12" x2="12" y2="18" />
      <line x1="9" y1="15" x2="15" y2="15" />
    </Svg>
  );
}

export function ExternalLinkIcon(props: IconProps) {
  return (
    <Svg strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
      <polyline points="15 3 21 3 21 9" />
      <line x1="10" y1="14" x2="21" y2="3" />
    </Svg>
  );
}

/** A link broken in two: a child detached from its parent. */
export function UnlinkIcon(props: IconProps) {
  return (
    <Svg strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M9 7H7a5 5 0 0 0 0 10h2" />
      <path d="M15 7h2a5 5 0 0 1 0 10h-2" />
      <line x1="12" y1="3" x2="12" y2="6" />
      <line x1="12" y1="18" x2="12" y2="21" />
    </Svg>
  );
}

// Git pull (issue #431-adjacent sidebar shortcut) — a down-arrow-into-tray
// glyph: a vertical line with a downward arrowhead and a baseline at the
// bottom, generic line icon matching the rest of this module. Pairs visually
// with GitBranchIcon above.
export function PullIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M12 3 v12" />
      <path d="M7 10 l5 5 5-5" />
      <path d="M5 21 h14" />
    </Svg>
  );
}

// Git rebase (issue #3068) — a trunk whose tip (top dot) receives a commit
// carried over from a side branch (bottom-right dot), along an arrow.
// Deliberately unlike PullIcon above: the current branch's Rebase replays
// local commits, it is not a fast-forward Pull.
export function RebaseIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M6 21 V9" />
      <circle cx="6" cy="6" r="2.5" />
      <circle cx="18" cy="18" r="2.5" />
      <path d="M18 15.5 V11 a4 4 0 0 0 -4 -4 H9.5" />
      <path d="M12 4.5 L9.5 7 L12 9.5" />
    </Svg>
  );
}

// Browser preview pane trigger (issue #28) — a generic line glyph, matching
// this file's usual convention (unlike GitHubIcon's brand mark above).
export function GlobeIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="9" />
      <line x1="3" y1="12" x2="21" y2="12" />
      <path d="M12 3c2.5 2.5 3.8 5.7 3.8 9s-1.3 6.5-3.8 9c-2.5-2.5-3.8-5.7-3.8-9s1.3-6.5 3.8-9z" />
    </Svg>
  );
}

// "Attach files" control (issue #68) — the classic picture-frame glyph, a
// generic line glyph matching this file's usual convention (no design-file
// source for this one — it's a new, small utility affordance, not a ported
// element).
export function ImageIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="8.5" cy="9.5" r="1.6" />
      <path d="M21 16l-5.5-5.5a1.5 1.5 0 0 0-2.1 0L5 19" />
    </Svg>
  );
}

// Voice dictation mic button (terminal-pane/VoiceMicButton.tsx) — the
// classic capsule-mic-on-a-stand glyph, same generic-line-glyph convention
// as ImageIcon above (no design-file source; a new small utility affordance).
export function MicIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 10a7 7 0 0 0 14 0" />
      <line x1="12" y1="17" x2="12" y2="21" />
      <line x1="8" y1="21" x2="16" y2="21" />
    </Svg>
  );
}

export function KeyboardIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="2" y="5" width="20" height="14" rx="2" />
      <path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M18 13h.01M10 13h4M7 16h10" />
    </Svg>
  );
}

export function StarIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
    </Svg>
  );
}

export function BotIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="11" width="18" height="10" rx="2" />
      <circle cx="8" cy="16" r="1.5" />
      <circle cx="16" cy="16" r="1.5" />
      <path d="M9 2h6" />
      <path d="M12 2v3" />
      <rect x="8" y="5" width="8" height="6" rx="1" />
    </Svg>
  );
}

// Issue #431 — Agent Rules Editor (CLAUDE.md/AGENTS.md/GEMINI.md).
export function FileTextIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.6} {...props}>
      <path d="M6 2h9l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z" />
      <path d="M14 2v5h5" />
      <path d="M8 13h8M8 17h8M8 9h3" strokeLinecap="round" />
    </Svg>
  );
}

// Issue #432 — Visual Skills Manager. A simple bolt-in-a-box stands in for a
// composable "skill" module — a new addition to this file, not ported from
// the Claude Design source like the icon set's original set.
export function SkillIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.6} {...props}>
      <rect x="3" y="3" width="18" height="18" rx="3" />
      <path d="M13 7l-4 6h3l-1 4 4-6h-3l1-4Z" strokeLinejoin="round" />
    </Svg>
  );
}

// Issue #73 — Docker Compose service discovery in the Dock. A shipping
// container stands in for "a Compose service" — a new addition to this
// file, not ported from the Claude Design source like the icon set's
// original set.
export function ContainerIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.6} {...props}>
      <rect x="3" y="7" width="18" height="12" rx="1.5" />
      <path d="M3 12h18M9 7v12M15 7v12" />
    </Svg>
  );
}

// Issue #1326 — Android device panel's sidebar/Settings entry point. No
// existing icon in this file fits a phone/device (checked all of the
// above); a plain phone outline mirrors ContainerIcon's own bare-shape
// style rather than trying to evoke Android specifically.
export function DeviceIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.6} {...props}>
      <rect x="6" y="2.5" width="12" height="19" rx="2" />
      <line x1="10" y1="18.5" x2="14" y2="18.5" />
    </Svg>
  );
}

// Device lifecycle controls (Settings -> Devices rows + the sidebar's
// Devices section). Deliberately stroke-based to sit next to KillIcon/
// RefreshIcon in a 22x22 action box, and deliberately NOT reusing
// PlayTriangleIcon above (a solid fill-based triangle — a different glyph
// style from this stroke set) nor
// KillIcon for stop (a circle-slash reads as "prohibited", not "stop", and
// it's already load-bearing as the terminal/session kill affordance).
export function PlayIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} {...props}>
      <path d="M8 5.5v13l10.5-6.5z" strokeLinejoin="round" strokeLinecap="round" />
    </Svg>
  );
}

export function StopIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} {...props}>
      <rect x="6.5" y="6.5" width="11" height="11" rx="1.8" />
    </Svg>
  );
}

export function TrashIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} {...props}>
      <path d="M4 7h16" strokeLinecap="round" />
      <path d="M9.5 7V5.6A1.6 1.6 0 0 1 11.1 4h1.8a1.6 1.6 0 0 1 1.6 1.6V7" />
      <path d="M6.2 7l.9 12.5A1.6 1.6 0 0 0 8.7 21h6.6a1.6 1.6 0 0 0 1.6-1.5L17.8 7" />
      <path d="M10.2 11v6M13.8 11v6" strokeLinecap="round" />
    </Svg>
  );
}

// Android device toolbar (DevicePane.tsx). The toolbar used to use Unicode
// glyphs (‹ ⌂ ▢ ⏻ − + ↻ ⇩ ▯) whose size and baseline each depend on whichever
// fallback font supplies them, so the row never lined up. Same 24-unit
// stroke vocabulary as the icons above; DevicePane renders them all at one
// size and stroke width.
export function HomeIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M3.5 11.2L12 4l8.5 7.2" />
      <path d="M5.8 9.7V20h12.4V9.7" />
    </Svg>
  );
}

export function RecentsIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} {...props}>
      <rect x="5.5" y="5.5" width="13" height="13" rx="2.5" />
    </Svg>
  );
}

export function PowerIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M12 3.5v8" />
      <path d="M7 6.6a7.5 7.5 0 1 0 10 0" />
    </Svg>
  );
}

const SPEAKER = "M4 9.5v5h3.5l4.5 4v-13l-4.5 4z";

export function VolumeDownIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d={SPEAKER} />
      <path d="M15.5 12h5" />
    </Svg>
  );
}

export function VolumeUpIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d={SPEAKER} />
      <path d="M15.5 12h5M18 9.5v5" />
    </Svg>
  );
}

export function RotateIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <rect x="9.5" y="8.5" width="5" height="8" rx="1" />
      <path d="M20 12a8 8 0 0 0-14-5.3L4 9" />
      <path d="M4 4v5h5" />
    </Svg>
  );
}

export function DownloadIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M12 4v11" />
      <path d="M7.5 11l4.5 4.5 4.5-4.5" />
      <path d="M5 19.5h14" />
    </Svg>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
      <path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" />
    </Svg>
  );
}

export function PasteIcon(props: IconProps) {
  return (
    <Svg strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <rect x="5" y="5" width="14" height="16" rx="2" />
      <rect x="9" y="3" width="6" height="4" rx="1" />
    </Svg>
  );
}

// Review-thread glyph (a speech panel with lines): distinct from the plain
// comment bubble so "unresolved threads" never reads as a comment count.
export function ThreadIcon(props: IconProps) {
  return (
    <Svg strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M4 5h16v10H9l-5 4z" />
      <path d="M8 9h8M8 12h5" />
    </Svg>
  );
}

export function MessageIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />
    </Svg>
  );
}

export function EyeIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" />
      <circle cx="12" cy="12" r="3" />
    </Svg>
  );
}
