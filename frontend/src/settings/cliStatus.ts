// What one agent's state is on one host, and its worst state over every host
// (#4884, #4996): the one source of Settings → Agents' list and pages.
import { cliUpdates } from "../../../src/shared/agent-versions.js";
import { LOCAL_HOST_ID, normalizeAgentId } from "../api/index.js";
import type { CliJob, CliJobStatus } from "../../../src/shared/types.js";
import type { Agent, Host } from "../api/index.js";

export type CliStatusKind =
  | "cant-launch"
  | "couldnt-check"
  | "update"
  | "signed-out"
  | "up-to-date"
  | "latest-unknown"
  | "installed"
  | "not-reported"
  | "not-checked"
  | "not-installed";

export interface CliStatus {
  kind: CliStatusKind;
  text: string;
  tone: "warn" | "ok" | "dim";
  /** A newer release is known, also where another state is told first. */
  update?: boolean;
  /** Known to be at the latest release. */
  current?: boolean;
  /** The host's own entry; absent when it reported none. */
  entry?: Agent;
}

export const HOOK_TRUST_TEXT =
  "Hooks not trusted yet. Run /hooks in a Codex session to enable status updates.";

export const hostLabel = (host: Host): string =>
  host.id === LOCAL_HOST_ID ? "This machine" : host.name;

function blockedReason({ blocked, command }: Agent): string {
  // The only reason there is: "windows-script".
  const extension = /\.(cmd|bat|ps1)$/i.exec(blocked?.path ?? "")?.[0].toLowerCase() ?? ".cmd";
  return `sessions run in Git Bash, which can't start a ${extension} file by the name ${command}`;
}

export function cliStatus(host: Host, id: string, fleet: readonly Host[]): CliStatus {
  const entry = host.clis?.find((c) => normalizeAgentId(c.id) === id);
  if (!entry) {
    return host.clis
      ? { kind: "not-reported", text: "Not reported", tone: "dim" }
      : { kind: "not-checked", text: "Not checked yet", tone: "dim" };
  }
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
  const newer =
    update && `Update available (${update.latest}${update.published ? "" : ", on another host"})`;
  const current = !newer && !!entry.version && !!host.latestCliVersions?.[entry.command];
  if (entry.signIn === "signed-out") {
    const text = newer ? `Not signed in · ${newer}` : "Installed, not signed in";
    return { ...at("signed-out", text, "warn"), update: !!newer, current };
  }
  if (newer) return { ...at("update", newer, "warn"), update: true };
  return current
    ? { ...at("up-to-date", "Up to date", "ok"), current }
    : at("latest-unknown", "Latest version unknown", "dim");
}

/** The extra note a status carries: Codex's hook trust, opencode's minimum version. */
export function cliNote(entry: Agent | undefined): { badge: string; text: string } | null {
  if (entry?.hookTrust === "pending") return { badge: "trust pending", text: HOOK_TRUST_TEXT };
  return entry?.versionWarning ? { badge: "update needed", text: entry.versionWarning } : null;
}

type StateKey =
  | CliStatusKind
  | "install failed"
  | "update failed"
  | "update needed"
  | "trust pending"
  | "offline";

export interface HostLine {
  host: Host;
  status: Omit<CliStatus, "kind"> & { kind: StateKey; note?: ReturnType<typeof cliNote> };
  /** Its last install or update failed, and the CLI is not up to date by now. */
  failed?: "install failed" | "update failed";
}

// Worst first. Each says it for every host, then for some ("… on 2 hosts").
const STATES: ReadonlyArray<[StateKey, string, string?]> = [
  ["cant-launch", "Can't launch"],
  ["couldnt-check", "Couldn't check"],
  ["install failed", "Install failed"],
  ["update failed", "Update failed"],
  ["signed-out", "Not signed in"],
  ["update", "Update available", "Update"],
  ["update needed", "Update needed"],
  ["trust pending", "Trust pending"],
  ["not-checked", "Not checked yet", "Not checked"],
  ["not-reported", "Not reported"],
  ["not-installed", "Not installed", "Missing"],
  ["offline", "Offline"],
  ["latest-unknown", "Latest version unknown"],
  ["installed", "Installed"],
  ["up-to-date", "Up to date"],
];

/** An offline host's last answer may be old, so it is told as that, not as its state now. */
function hostLine(
  host: Host,
  id: string,
  fleet: readonly Host[],
  job: CliJob | null | undefined,
): HostLine {
  const status = cliStatus(host, id, fleet);
  if (host.health === "offline") {
    const last = host.clis ? `Last check: ${status.text}` : status.text;
    return {
      host,
      status: { ...status, kind: "offline", text: `Offline. ${last}`, tone: "dim" },
    };
  }
  const failed =
    job?.state === "failed" && !status.current ? (`${job.action} failed` as const) : undefined;
  return { host, status: { ...status, note: cliNote(status.entry) }, failed };
}

/**
 * An agent's state on each host, in the hosts' own order, and the worst of them.
 * An offline host counts only when all are.
 */
export function agentState(
  hosts: readonly Host[],
  id: string,
  jobs: Record<string, Record<string, CliJobStatus> | undefined> = {},
): { text: string; tone: CliStatus["tone"]; lines: HostLine[] } {
  const lines = hosts.map((host) => hostLine(host, id, hosts, jobs[host.id]?.[id]?.job));
  // The worst of a host's state, its note and its failed job.
  const stateOf = ({ status: { kind, note }, failed }: HostLine) =>
    Math.min(
      ...[kind, note?.badge, failed]
        .map((key) => STATES.findIndex(([k]) => k === key))
        .filter((i) => i >= 0),
    );
  const online = lines.filter((line) => line.status.kind !== "offline");
  const counted = online.length ? online : lines;
  const worst = Math.min(...counted.map(stateOf));
  const at = counted.filter((line) => stateOf(line) === worst);
  if (!at[0]) return { text: "Not checked yet", tone: "dim", lines };
  const [, everywhere, some = everywhere] = STATES[worst]!;
  const text =
    at.length === counted.length
      ? everywhere
      : `${some} on ${at.length} host${at.length === 1 ? "" : "s"}`;
  const warn = at[0].status.note || at[0].failed;
  return { text, tone: warn ? "warn" : at[0].status.tone, lines };
}

const isOpen = (job: CliJob | null | undefined) =>
  job?.state === "queued" || job?.state === "running";

export const reachable = (host: Host) =>
  host.health !== "offline" && !host.approvalPending && !host.machineIdentityRevoked;

export interface HostMainAction {
  kind: "install" | "update" | "sign-in" | "check";
  label: string;
  /** A job is queued or running. */
  busy?: boolean;
}

/** The update a host's row offers, as its button or, under Sign in, in its menu. */
export function updateOffer({ host, status }: HostLine, job: CliJob | null | undefined) {
  return status.update && reachable(host) ? { busy: isOpen(job) } : null;
}

/** The one button of a host's row. */
export function mainAction(line: HostLine, job: CliJob | null | undefined): HostMainAction {
  const { kind } = line.status;
  const check: HostMainAction = { kind: "check", label: "Check" };
  if (!reachable(line.host)) return check;
  // Signing in comes before anything else, also before an update.
  if (kind === "signed-out") return { kind: "sign-in", label: "Sign in" };
  if (isOpen(job)) {
    const label = job!.action === "install" ? "Installing…" : "Updating…";
    return { kind: job!.action, label, busy: true };
  }
  const needed = kind === "not-installed" ? "install" : kind === "update" ? "update" : null;
  if (!needed) return check;
  const failed = job?.state === "failed" && job.action === needed;
  const label = needed === "install" ? "Install" : "Update";
  return { kind: needed, label: failed ? "Try again" : label };
}
