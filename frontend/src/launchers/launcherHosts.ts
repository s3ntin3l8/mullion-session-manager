import { AGENT_CLIS, commandHasPath } from "../../../src/shared/agent-clis.js";
import { LOCAL_HOST_ID } from "../../../src/shared/constants.js";
import type { Host, Launcher, Project } from "../api/index.js";
import { commandToBinary } from "../cliLogos.js";
import { placementFlagNote } from "../command-palette/hostTarget.js";

// Issue #4885 — what the launcher knows about which host has which agent CLI.

/** The agent CLI a launcher needs on the host's PATH: null for a shell, anything
 * else, or a command that names its program by path. */
export function launcherCli(launcher: Launcher): string | null {
  if (commandHasPath(launcher.command)) return null;
  const bin = commandToBinary(launcher.command);
  return bin === "pi" || AGENT_CLIS.some((cli) => cli.bin === bin) ? bin : null;
}

/** KNOWN to lack it: an unknown list (`agents` null) is never "not installed". */
export function hostLacksCli(host: Host | undefined, cli: string): boolean {
  return !!host?.agents && !host.agents.includes(cli);
}

export function hostLabel(hostId: string, hosts: readonly Host[]): string {
  if (hostId === LOCAL_HOST_ID) return "this server";
  return hosts.find((h) => h.id === hostId)?.name ?? hostId;
}

/** Would Auto put this project on a host it has no path on (it clones it there)? */
function autoMayUse(host: Host, project: Project): boolean {
  const constraints = project.placementConstraints;
  return (
    host.health === "online" &&
    // Auto passes over a host that has reported no capacity reading.
    !!host.capacity &&
    !host.drained &&
    !host.approvalPending &&
    (host.role !== "burst" ||
      !!constraints?.allowBurst ||
      !!constraints?.hosts?.includes(host.id)) &&
    placementFlagNote(host.id, host, constraints) === ""
  );
}

/**
 * The project's launchers plus the agent CLIs only ANOTHER host it can run on
 * has, and where each of those was found (launcher id -> host names). A
 * launcher built here is the bare command: another host's own project
 * launchers are not offered.
 */
export function withOtherHostLaunchers(
  launchers: Launcher[],
  project: Project | null,
  hosts: readonly Host[],
  isRepo: boolean,
): { launchers: Launcher[]; foundOn: Map<string, string> } {
  const extra = new Map<string, Launcher>();
  const names = new Map<string, string[]>();
  for (const host of project ? hosts : []) {
    if (!project || host.id === project.hostId) continue;
    const mapped = Object.hasOwn(project.hostCwds ?? {}, host.id);
    if (!mapped && !(project.placement === "auto" && isRepo && autoMayUse(host, project))) continue;
    for (const cli of host.clis ?? []) {
      if (cli.kind !== "agent" || !cli.available) continue;
      if (launchers.some((l) => l.id === cli.id || commandToBinary(l.command) === cli.command)) {
        continue;
      }
      extra.set(cli.id, { id: cli.id, title: cli.title, command: cli.command, kind: "agent" });
      names.set(cli.id, [...(names.get(cli.id) ?? []), hostLabel(host.id, hosts)]);
    }
  }
  return {
    launchers: extra.size === 0 ? launchers : [...launchers, ...extra.values()],
    foundOn: new Map([...names].map(([id, list]) => [id, list.join(", ")])),
  };
}
