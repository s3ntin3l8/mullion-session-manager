// What one agent's state is on one host, and its worst state over every host
// (#4884, #4996): the one source of Settings → Agents' list and pages.
import { cliUpdates } from "../../../src/shared/agent-versions.js";
import { LOCAL_HOST_ID, normalizeAgentId } from "../api/index.js";
import type { CliJob } from "../../../src/shared/types.js";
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
  if (update) {
    const where = update.published ? "" : ", on another host";
    return at("update", `Update available (${update.latest}${where})`, "warn");
  }
  if (entry.signIn === "signed-out") return at("signed-out", "Installed, not signed in", "warn");
  return entry.version && host.latestCliVersions?.[entry.command]
    ? at("up-to-date", "Up to date", "ok")
    : at("latest-unknown", "Latest version unknown", "dim");
}

/** The extra note a status carries: Codex's hook trust, opencode's minimum version. */
export function cliNote(entry: Agent | undefined): { badge: string; text: string } | null {
  if (entry?.hookTrust === "pending") return { badge: "trust pending", text: HOOK_TRUST_TEXT };
  return entry?.versionWarning ? { badge: "update needed", text: entry.versionWarning } : null;
}

type StateKey = CliStatusKind | "update needed" | "trust pending" | "offline";

export interface HostLine {
  host: Host;
  status: Omit<CliStatus, "kind"> & { kind: StateKey; note?: ReturnType<typeof cliNote> };
}

// Worst first. Each says it for every host, then for some ("… on 2 hosts").
const STATES: ReadonlyArray<[StateKey, string, string?]> = [
  ["cant-launch", "Can't launch"],
  ["couldnt-check", "Couldn't check"],
  ["update", "Update available", "Update"],
  ["update needed", "Update needed"],
  ["signed-out", "Not signed in"],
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
function hostLine(host: Host, id: string, fleet: readonly Host[]): HostLine {
  const status = cliStatus(host, id, fleet);
  if (host.health === "offline") {
    const last = host.clis ? `Last check: ${status.text}` : status.text;
    return {
      host,
      status: { ...status, kind: "offline", text: `Offline. ${last}`, tone: "dim" },
    };
  }
  return { host, status: { ...status, note: cliNote(status.entry) } };
}

/** An agent's state on each host, in the hosts' own order, and the worst of them. */
export function agentState(
  hosts: readonly Host[],
  id: string,
): { text: string; tone: CliStatus["tone"]; lines: HostLine[] } {
  const lines = hosts.map((host) => hostLine(host, id, hosts));
  // An update outranks a note; a note outranks an otherwise healthy state.
  const stateOf = ({ status: { kind, note } }: HostLine) =>
    Math.min(
      ...[kind, note?.badge]
        .map((key) => STATES.findIndex(([k]) => k === key))
        .filter((i) => i >= 0),
    );
  const worst = Math.min(...lines.map(stateOf));
  const at = lines.filter((line) => stateOf(line) === worst);
  if (!at[0]) return { text: "Not checked yet", tone: "dim", lines };
  const [, everywhere, some = everywhere] = STATES[worst]!;
  const text =
    at.length === lines.length
      ? everywhere
      : `${some} on ${at.length} host${at.length === 1 ? "" : "s"}`;
  return { text, tone: at[0].status.note ? "warn" : at[0].status.tone, lines };
}

const isOpen = (job: CliJob | null | undefined) =>
  job?.state === "queued" || job?.state === "running";

export interface HostMainAction {
  kind: "install" | "update" | "sign-in" | "check";
  label: string;
  /** A job is queued or running. */
  busy?: boolean;
}

/** The one button of a host's row. */
export function mainAction(line: HostLine, job: CliJob | null | undefined): HostMainAction {
  const { kind } = line.status;
  const { host } = line;
  const check: HostMainAction = { kind: "check", label: "Check" };
  if (host.health === "offline" || host.approvalPending || host.machineIdentityRevoked)
    return check;
  if (isOpen(job)) {
    const label = job!.action === "install" ? "Installing…" : "Updating…";
    return { kind: job!.action, label, busy: true };
  }
  const needed = kind === "not-installed" ? "install" : kind === "update" ? "update" : null;
  if (needed) {
    const failed = job?.state === "failed" && job.action === needed;
    const label = needed === "install" ? "Install" : "Update";
    return { kind: needed, label: failed ? "Try again" : label };
  }
  return kind === "signed-out" ? { kind: "sign-in", label: "Sign in" } : check;
}
