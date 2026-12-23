import { LOCAL_HOST_ID } from "../../src/shared/constants.js";
import type { Host, Project } from "./api/index.js";
import {
  capabilityFlagViolation,
  hostFlagViolation,
  platformFlagViolation,
} from "./command-palette/hostTarget.js";

export interface HandoffHostOption {
  value: string;
  label: string;
  disabled: boolean;
}

export function handoffHostName(host: Host | undefined, hostId: string): string {
  return hostId === LOCAL_HOST_ID ? "this server" : (host?.name ?? hostId);
}

/**
 * Why `host` cannot receive a continued session, or null. Mirrors what the
 * server checks for an explicit handoff target (services/placement.ts, with a
 * required checkout); the server stays the authority.
 */
function handoffTargetBlocker(host: Host, project: Project | undefined): string | null {
  if (host.approvalPending) return "awaiting approval";
  // Unlike a launch, only "online" is eligible here: degraded is refused too.
  if (host.health !== "online") return host.health;
  if (host.drained) return "parked";
  if (host.capacity === null) return "no capacity reported";
  if (project?.hostId !== host.id && !Object.hasOwn(project?.hostCwds ?? {}, host.id)) {
    return "no checkout of this project";
  }
  const constraints = project?.placementConstraints;
  const notAllowed = hostFlagViolation(host.id, constraints);
  if (notAllowed) return notAllowed;
  if (constraints?.platform?.length && !host.platform) return "platform not reported";
  const flag =
    platformFlagViolation(host, constraints) ?? capabilityFlagViolation(host, constraints);
  if (flag) return flag;
  const protocol = host.protocol;
  if (
    protocol?.incompatible ||
    protocol?.missingOperations.some((op) => op === "sessions" || op === "git-worktrees")
  ) {
    return "needs a Mullion update";
  }
  // The dialog lists the target's own CLIs. The local list is read separately.
  if (host.id !== LOCAL_HOST_ID) {
    if (!host.agents) return "agent CLIs not reported";
    if (host.agents.length === 0) return "no agent CLIs";
  }
  return null;
}

/**
 * The session's own host first (the default, always selectable), then every
 * other configured host. Empty when there is no other host.
 */
export function handoffHostOptions(
  hosts: readonly Host[],
  project: Project | undefined,
  sourceHostId: string,
): HandoffHostOption[] {
  const others = hosts.filter((host) => host.id !== sourceHostId);
  if (others.length === 0) return [];
  const source = hosts.find((host) => host.id === sourceHostId);
  return [
    {
      value: sourceHostId,
      label: `${handoffHostName(source, sourceHostId)} (current host)`,
      disabled: false,
    },
    ...others.map((host) => {
      const blocker = handoffTargetBlocker(host, project);
      const name = handoffHostName(host, host.id);
      return {
        value: host.id,
        label: blocker ? `${name} (${blocker})` : name,
        disabled: blocker !== null,
      };
    }),
  ];
}
