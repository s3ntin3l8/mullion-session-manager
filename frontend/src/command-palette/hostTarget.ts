import type { Host, PlacementConstraints, PlacementPreview } from "../api/types.js";
import { LOCAL_HOST_ID } from "../../../src/shared/constants.js";

// Issue #2237 — the launcher's host target. The choice is one of:
//   - null    the project's own host (the DEFAULT: nothing is sent, so a
//             launch with no interaction is exactly what it was before)
//   - "auto"  the Auto placement policy, for this launch only
//   - a host id the project has a path on (`hostCwds`)
export type HostChoice = string | null;

export interface HostTargetOption {
  value: string;
  label: string;
  disabled: boolean;
}

/** The sentinel option value for the project's own host (the default). */
export const OWN_HOST_VALUE = "__own__";
export const AUTO_VALUE = "auto";

/** A host that cannot take a new session right now, and why (null = usable). */
function unavailableState(host: Host | undefined): string | null {
  if (!host) return null;
  if (host.drained) return "parked";
  if (host.health === "offline") return "offline";
  // Never registered: the server refuses a target it has not seen online.
  if (host.health === "pending") return "pending";
  return null;
}

/**
 * Issues #2241/#2306/#4209 — " (outside placement flags)" for a host the
 * project's placement flags exclude. A note, never a block: the flags bound what
 * Mullion decides, not a host the user names. A platform or capability the host
 * has not reported is not held against it.
 */
export function placementFlagNote(
  hostId: string,
  host: Host | undefined,
  constraints: PlacementConstraints | undefined,
): string {
  const { hosts = [], platform = [], capabilities = [] } = constraints ?? {};
  const reported = host?.platform?.toLowerCase();
  const excluded =
    (hosts.length > 0 && !hosts.includes(hostId)) ||
    (platform.length > 0 && !!reported && !platform.some((p) => p === reported)) ||
    (!!host?.capabilities && capabilities.some((c) => !host.capabilities?.includes(c)));
  return excluded ? " (outside placement flags)" : "";
}

/**
 * The options for a project: its own host first (the default, "this server"
 * when it is local), each `hostCwds` host by name, then Auto. The project's
 * own host is disabled only when it is KNOWN to lack `cli`, the agent CLI
 * about to be launched (issue #4885).
 */
export function buildHostTargetOptions(
  project: {
    hostId: string;
    placement?: string;
    hostCwds?: Record<string, string> | null;
    placementConstraints?: PlacementConstraints;
  },
  hosts: readonly Host[],
  cli: string | null = null,
): HostTargetOption[] {
  const byId = new Map(hosts.map((h) => [h.id, h]));
  const nameOf = (id: string) => byId.get(id)?.name ?? id;
  const own = project.hostId;
  const lacks = (id: string) => {
    const agents = byId.get(id)?.agents;
    return cli !== null && !!agents && !agents.includes(cli);
  };
  const noteOf = (id: string) => placementFlagNote(id, byId.get(id), project.placementConstraints);
  const ownLabel = own === LOCAL_HOST_ID ? "this server" : nameOf(own);
  const options: HostTargetOption[] = [
    {
      value: OWN_HOST_VALUE,
      label: `${ownLabel}${lacks(own) ? ` (no ${cli})` : noteOf(own)}`,
      disabled: lacks(own),
    },
  ];
  for (const id of Object.keys(project.hostCwds ?? {})) {
    if (id === own) continue;
    // A host that was removed leaves its `hostCwds` key behind; once the host
    // list has loaded, an id with no host row is gone, not selectable. An empty
    // list means "not loaded yet": a loaded list is never empty because the
    // undeletable `local` host row is always in it (drizzle/0008). If that ever
    // changes, replace this length check with an explicit loaded flag.
    if (hosts.length > 0 && !byId.has(id)) continue;
    const state = unavailableState(byId.get(id));
    const why = state ?? (lacks(id) ? `no ${cli}` : null);
    options.push({
      value: id,
      label: `${nameOf(id)}${why ? ` (${why})` : noteOf(id)}`,
      disabled: why !== null,
    });
  }
  options.push({ value: AUTO_VALUE, label: "Auto", disabled: false });
  return options;
}

/**
 * The effective choice for a project. Nothing remembered means the project's
 * own host for a pinned project, but Auto for a project stored as `auto`: the
 * server applies the stored mode to a launch that names nothing, so the chip
 * must say so rather than claim "this server". Picking the own host of an auto
 * project is remembered as that host id and sent as an explicit target.
 *
 * A remembered "auto" is ignored for a pinned project (the configured host
 * stays the default; Auto is opt-in per launch).
 *
 * A remembered choice that no longer means anything falls back to that default:
 * a host the project has left, or one that is now offline/parked.
 */
export function resolveHostChoice(
  remembered: string | undefined,
  project: {
    hostId: string;
    placement?: string;
    hostCwds?: Record<string, string> | null;
  },
  hosts: readonly Host[] = [],
  inSession = false,
): HostChoice {
  const fallback: HostChoice = project.placement === "auto" ? AUTO_VALUE : null;
  if (remembered === undefined) return fallback;
  // Auto is honoured only for a project that is itself `auto` (where it is the
  // fallback). On a pinned project it is a per-launch opt-in: it lives in the
  // launcher's memory for this open session, so it is passed as `inSession`.
  if (remembered === AUTO_VALUE)
    return project.placement === "auto" || inSession ? AUTO_VALUE : fallback;
  if (remembered === project.hostId) return project.placement === "auto" ? remembered : null;
  if (!Object.hasOwn(project.hostCwds ?? {}, remembered)) return fallback;
  const host = hosts.find((h) => h.id === remembered);
  // A removed host is as gone as an offline one. Empty `hosts` = not loaded yet
  // (a loaded list always holds the undeletable `local` host); same proxy as
  // `buildHostTargetOptions`.
  if (hosts.length > 0 && !host) return fallback;
  return unavailableState(host) === null ? remembered : fallback;
}

/** The remembered map after picking `value` for `project`: the pinned project's own host is the default, so it is forgotten. */
export function rememberHostChoice(
  map: Record<string, string>,
  project: { id: number; hostId: string; placement?: string },
  value: string,
): Record<string, string> {
  const next = { ...map };
  const own = value === OWN_HOST_VALUE;
  if (own && project.placement !== "auto") delete next[String(project.id)];
  else next[String(project.id)] = own ? project.hostId : value;
  return next;
}

/** Drop Auto from a persisted map: Auto is never replayed across launcher sessions. */
export function withoutAutoChoices(map: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(map).filter(([, v]) => v !== AUTO_VALUE));
}

/** The "chosen host, reason, excluded" lines under the chip for Auto. */
export function describeAutoPreview(preview: PlacementPreview, hosts: readonly Host[]): string {
  const nameOf = (id: string) => hosts.find((h) => h.id === id)?.name ?? id;
  // A refused Auto has no host to name: `hostId` is only the pinned fallback.
  const lines = [
    preview.refusal
      ? `Auto cannot place this: ${preview.reason}`
      : `${nameOf(preview.hostId)}: ${preview.reason}`,
  ];
  if (preview.excluded.length > 0) {
    lines.push(
      `not considered: ${preview.excluded.map((e) => `${nameOf(e.hostId)} (${e.reason})`).join(", ")}`,
    );
  }
  return lines.join(" · ");
}
