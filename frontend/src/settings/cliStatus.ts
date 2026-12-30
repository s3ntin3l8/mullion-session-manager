// What one CLI's state is on one host, and the summary of a CLI over every
// host (#4884). Used by the Agents page and the host dialog.
import { cliUpdates } from "../../../src/shared/agent-versions.js";
import { LOCAL_HOST_ID, normalizeAgentId } from "../api/index.js";
import type { Agent, Host } from "../api/index.js";

export type CliStatusKind =
  | "cant-launch"
  | "couldnt-check"
  | "update"
  | "up-to-date"
  | "latest-unknown"
  | "installed"
  | "not-reported"
  | "not-installed";

export interface CliStatus {
  kind: CliStatusKind;
  text: string;
  tone: "warn" | "ok" | "dim";
  /** The host's own entry; absent for "not-reported". */
  entry?: Agent;
}

export interface Cli {
  id: string;
  title: string;
  kind: Agent["kind"];
}

export const HOOK_TRUST_TEXT =
  "Hooks not trusted yet. Run /hooks in a Codex session to enable status updates.";

export const hostLabel = (host: Host): string =>
  host.id === LOCAL_HOST_ID ? "This machine" : host.name;

/** Every CLI any host reports, in the order first seen. */
export function listClis(hosts: readonly Host[]): Cli[] {
  const found = new Map<string, Cli>();
  for (const entry of hosts.flatMap((host) => host.clis ?? [])) {
    const id = normalizeAgentId(entry.id);
    if (!found.has(id)) found.set(id, { id, title: entry.title, kind: entry.kind });
  }
  return [...found.values()];
}

function blockedReason({ blocked, command }: Agent): string {
  // The only reason there is: "windows-script".
  const extension = /\.(cmd|bat|ps1)$/i.exec(blocked?.path ?? "")?.[0].toLowerCase() ?? ".cmd";
  return `sessions run in Git Bash, which can't start a ${extension} file by the name ${command}`;
}

export function cliStatus(host: Host, id: string, fleet: readonly Host[]): CliStatus {
  const entry = host.clis?.find((c) => normalizeAgentId(c.id) === id);
  if (!entry) return { kind: "not-reported", text: "Not reported", tone: "dim" };
  const at = (kind: CliStatusKind, text: string, tone: CliStatus["tone"]) => ({
    kind,
    text,
    tone,
    entry,
  });
  if (entry.blocked) return at("cant-launch", `Can't launch: ${blockedReason(entry)}`, "warn");
  if (!entry.available) {
    return entry.probeError
      ? at("couldnt-check", "Couldn't check", "warn")
      : at("not-installed", "Not installed", "dim");
  }
  if (entry.kind === "shell") return at("installed", "Installed", "ok");
  const [update] = entry.version
    ? cliUpdates(
        { [entry.command]: entry.version },
        host.latestCliVersions,
        fleet.map((other) => other.agentVersions),
      )
    : [];
  if (update) {
    const where = update.published ? "" : ", on another host";
    return at("update", `Update available (${update.latest}${where})`, "warn");
  }
  return entry.version && host.latestCliVersions?.[entry.command]
    ? at("up-to-date", "Up to date", "ok")
    : at("latest-unknown", "Latest version unknown", "dim");
}

/** The extra note a status carries: Codex's hook trust, opencode's minimum version. */
export function cliNote(entry: Agent | undefined): { badge: string; text: string } | null {
  if (entry?.hookTrust === "pending") return { badge: "trust pending", text: HOOK_TRUST_TEXT };
  return entry?.versionWarning ? { badge: "update needed", text: entry.versionWarning } : null;
}

/** Sort key: problems first (the worst on top), then installed, unknown, and "Not installed" last. */
export function cliRank(status: CliStatus): number {
  if (status.kind === "cant-launch") return -2;
  if (status.kind === "couldnt-check") return -1;
  if (status.tone === "warn" || cliNote(status.entry)) return 0;
  if (status.kind === "not-installed") return 3;
  return status.kind === "not-reported" ? 2 : 1;
}

export interface CliSummary {
  problems: string;
  rest: string;
  tone: CliStatus["tone"];
}

export function cliSummary(statuses: readonly CliStatus[]): CliSummary {
  const count = (...kinds: CliStatusKind[]) =>
    statuses.filter((s) => kinds.includes(s.kind)).length;
  const badged = (badge: string) =>
    statuses.filter((s) => cliNote(s.entry)?.badge === badge).length;
  const problems = [
    ["can't launch", count("cant-launch")],
    ["couldn't check", count("couldnt-check")],
    ["update available", count("update")],
    ["update needed", badged("update needed")],
    ["trust pending", badged("trust pending")],
  ]
    .filter(([, n]) => n)
    .map(([text, n]) => (statuses.length === 1 ? `${text}` : `${text} on ${n}`))
    .join(" · ");

  const total = statuses.length;
  const installed = count("installed", "up-to-date", "latest-unknown", "update", "cant-launch");
  // Hosts that answered for this CLI: an unknown one is never counted as missing it.
  const answered = installed + count("not-installed");
  const unreported = count("not-reported");
  const latestUnknown = count("latest-unknown") > 0 && count("update") === 0;

  let rest: string;
  if (answered === 0) {
    rest = unreported === 0 ? "" : total === 1 ? "not reported" : "not reported by any host";
  } else if (count("up-to-date") === total && !problems) {
    rest = total === 1 ? "up to date" : `up to date on all ${total} hosts`;
  } else {
    rest =
      total === 1
        ? installed
          ? "installed"
          : "not installed"
        : installed === 0 && answered === total
          ? "not installed on any host"
          : `installed on ${installed} of ${answered}`;
    if (latestUnknown) rest += " · latest version unknown";
    if (unreported > 0 && total > 1) rest += ` · not reported by ${unreported}`;
  }

  const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  return {
    problems: capitalise(problems),
    rest: problems ? rest : capitalise(rest),
    tone: problems ? "warn" : count("up-to-date", "installed") === total ? "ok" : "dim",
  };
}
