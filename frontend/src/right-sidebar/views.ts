// The right sidebar's shared TYPES.
//
// This file holds types and nothing else, on purpose: every view component
// imports its props type from here, so anything this file imported back
// would close an import cycle with the registry that lists those same
// components (issue #2414). The registry lives in views-registry.ts and the
// badge hooks in views-badges.ts.
import type { ComponentType, SVGProps } from "react";
import type { Device, Session } from "../api/index.js";
import type { CheckoutRef } from "../api/target.js";
import type { CheckoutChoice } from "../hooks/useCheckoutTarget.js";
import type { LayoutBand } from "../lib/layoutTierTypes.js";
import type { SettingsSection } from "../settings/settingsSections.js";

type ViewIconProps = SVGProps<SVGSVGElement> & { size?: number };

// A count badge (changed files) or an attention badge (conflicts, failing
// CI). `title` is the rail button's tooltip suffix / the badge's a11y label.
export type RailBadge =
  { kind: "count"; value: number; title: string } | { kind: "alert"; title: string };

// Openers a view's "open the full panel" affordance calls — passed down from
// App.tsx so the sidebar never imports panel-opening machinery itself.
export interface RightSidebarActions {
  onOpenGit: (projectId: number) => void;
  onOpenFileEditor: (projectId: number) => void;
  onOpenFile: (projectId: number, path: string, checkout?: CheckoutRef) => void;
  onOpenAgentRules: (projectId: number) => void;
  onOpenProjectBriefing: (projectId: number) => void;
  onOpenProjectSetup: (projectId: number) => void;
  onOpenDockConfig: (projectId: number) => void;
  onOpenSkills: (projectId: number) => void;
  onOpenTasks: () => void;
  /** Show a device's screen: in the Devices view, or as a grid pane (#3748,
   *  see deviceOpenTarget). */
  onOpenDevice: (device: Device) => void;
  /** Open a device's screen as a grid pane, leaving the Devices view. */
  onPopOutDevice: (device: Device) => void;
  /** The rail's Browser icon from 1100px (#3403): focus the open Browser pane,
   * else open `session`'s (null: no session, or the browser feature is off),
   * else the project's preview. */
  onOpenRailBrowser: (projectId: number, session: Session | null) => void;
  /** Open Settings at `section` (the Devices view's "Manage devices…"). */
  onOpenSettings: (section: SettingsSection) => void;
}

export interface RightSidebarViewProps {
  projectId: number;
  /** The session whose own checkout (a git worktree) the focused panel is in,
   * when that differs from the project's — null otherwise. Only views that
   * browse files care. */
  checkoutSessionId?: number | null;
  /** The followed session and the user's project-default override, for the
   * chip that lets them flip between the two. */
  checkoutChoice?: CheckoutChoice;
  actions: RightSidebarActions;
}

// What a host-global view (Devices) receives: no project, because it is not
// about one. Kept apart from RightSidebarViewProps so a project id of "none"
// can never reach a view as a fake 0.
export interface HostGlobalViewProps {
  actions: RightSidebarActions;
  /** Devices with a `device-<id>` grid pane open (#3748): their rows say so,
   *  and the view never streams one of them a second time. null until the
   *  first workspace layout has been restored, when a restored pane is not
   *  known yet. */
  paneDeviceIds?: ReadonlySet<number> | null;
}

interface RightSidebarViewBase {
  id: string;
  label: string;
  icon: ComponentType<ViewIconProps>;
  // A hook (called once per rail button, so each view's subscription lives
  // in its own component — looping hooks in the parent would break the rules
  // of hooks). Required (use `useNoBadge`) so the rail never has to call a
  // hook conditionally. `null` means no badge.
  useBadge: (projectId: number | null) => RailBadge | null;
  // Whether the rail shows this view at all (same hook-per-button rule as
  // useBadge). `useAlwaysEnabled` for the views that are always there. A view
  // with `bands` derives this from them (`useEnabledInBands`).
  useEnabled: () => boolean;
  // The layout bands the view exists in, when it does not exist in all of
  // them. Browser and Dock are views only where the screen is split in two
  // halves (700 to 1099px); from 1100px they are a grid pane and the bottom
  // Dock. Declarative so a surface other than the rail (the phone's "more"
  // sheet) can read it without calling a hook. Absent: every band.
  bands?: readonly LayoutBand[];
  // The view's rail icon stays in the bands outside `bands` (#3403), as a
  // button that opens the grid pane the view stands in for instead of a view.
  // Only Browser: the Dock icon stays in the companion bands.
  railButtonOutsideBands?: boolean;
}

export interface ProjectSidebarView extends RightSidebarViewBase {
  hostGlobal?: false;
  Component: ComponentType<RightSidebarViewProps>;
}

// A host-global view (Devices) is not about the followed project: the panel
// shows no project picker or "No projects yet" state for it, renders it even
// with no project at all, and passes it no project id.
export interface HostGlobalSidebarView extends RightSidebarViewBase {
  hostGlobal: true;
  Component: ComponentType<HostGlobalViewProps>;
}

export type RightSidebarView = ProjectSidebarView | HostGlobalSidebarView;
