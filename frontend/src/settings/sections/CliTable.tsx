// Settings → Agents: one expandable row per CLI with its status on every host
// (#4884).
import { useId, useState } from "react";
import { api } from "../../api/index.js";
import type { Host } from "../../api/index.js";
import { resolveAgentLogo } from "../../cliLogos.js";
import { formatRelativeAge } from "../../relativeTime.js";
import { useDashboardStore } from "../../store/index.js";
import { ErrorText } from "../../ui/ErrorText.js";
import { ChevronRightIcon, RefreshIcon } from "../../ui/icons.js";
import { Eyebrow, Row, SecondaryButton, Toggle } from "../../ui/primitives.js";
import { cliNote, cliRank, cliStatus, cliSummary, hostLabel, listClis } from "../cliStatus.js";
import type { Cli, CliStatus } from "../cliStatus.js";

/** Past this many hosts, the "Not installed" lines fold into one. */
const FOLD_HOSTS_AFTER = 8;
/** Hosts "Check all hosts" asks at a time. */
const CHECKS_AT_ONCE = 3;

/** Per host: a check in flight, or why the last one failed. */
type Checks = Record<string, { busy?: boolean; error?: string } | undefined>;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function CliTable({ skipFlags }: { skipFlags: Record<string, string> }) {
  const hosts = useDashboardStore((s) => s.hosts);
  const loaded = useDashboardStore((s) => s.hostsLoaded);
  const refreshHosts = useDashboardStore((s) => s.refreshHosts);
  const [checks, setChecks] = useState<Checks>({});
  const [checkingAll, setCheckingAll] = useState(false);
  const [latestError, setLatestError] = useState<string | null>(null);

  const check = async (id: string) => {
    setChecks((now) => ({ ...now, [id]: { busy: true } }));
    try {
      await api.refreshHostAgents(id);
      await refreshHosts();
      setChecks((now) => ({ ...now, [id]: undefined }));
    } catch (err) {
      setChecks((now) => ({ ...now, [id]: { error: message(err) } }));
    }
  };

  const checkAll = async () => {
    setCheckingAll(true);
    setLatestError(null);
    const queue = hosts
      .filter((h) => h.health !== "offline" && !h.approvalPending && !h.machineIdentityRevoked)
      .map((h) => h.id);
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) await check(id);
    };
    await Promise.all([
      api
        .refreshLatestCliVersions()
        .then(() => refreshHosts())
        .catch((err: unknown) => setLatestError(message(err))),
      ...Array.from({ length: CHECKS_AT_ONCE }, worker),
    ]);
    setCheckingAll(false);
  };

  const clis = listClis(hosts);
  return (
    <>
      <Row
        label="Detected CLIs"
        desc="Shells and coding agents on your hosts. Toggles apply to every host."
      >
        <SecondaryButton
          onClick={() => void checkAll()}
          disabled={checkingAll}
          icon={<RefreshIcon size={12} />}
        >
          {checkingAll ? "Checking…" : "Check all hosts"}
        </SecondaryButton>
      </Row>
      {latestError && <ErrorText>Latest versions: {latestError}</ErrorText>}
      <div className="cli-table">
        {clis.length === 0 ? (
          <div className="cli-empty">
            {loaded ? "No host has reported its CLIs yet." : "Loading…"}
          </div>
        ) : (
          <div className="cli-head" aria-hidden="true">
            <span>CLI</span>
            <span>Hosts</span>
            <span>Skip perms</span>
            <span>Show</span>
          </div>
        )}
        {(["shell", "agent"] as const).map((kind) => {
          const rows = clis.filter((c) => c.kind === kind);
          if (rows.length === 0) return null;
          return (
            <div key={kind} className="cli-group">
              <Eyebrow title={kind === "shell" ? "Shells" : "AI agents"} />
              {rows.map((cli) => (
                <CliRow
                  key={cli.id}
                  cli={cli}
                  hosts={hosts}
                  skipFlag={skipFlags[cli.id]}
                  checks={checks}
                  onCheck={(id) => void check(id)}
                />
              ))}
            </div>
          );
        })}
      </div>
    </>
  );
}

function CliRow({
  cli,
  hosts,
  skipFlag,
  checks,
  onCheck,
}: {
  cli: Cli;
  hosts: Host[];
  skipFlag: string | undefined;
  checks: Checks;
  onCheck: (hostId: string) => void;
}) {
  const settings = useDashboardStore((s) => s.settings);
  const updateSettings = useDashboardStore((s) => s.updateSettings);
  const theme = useDashboardStore((s) => s.theme);
  const [open, setOpen] = useState(false);
  const [showMissing, setShowMissing] = useState(false);
  const id = useId();
  const lines = hosts
    .map((host) => ({ host, status: cliStatus(host, cli.id, hosts) }))
    .sort((a, b) => cliRank(a.status) - cliRank(b.status));
  const summary = cliSummary(lines.map((l) => l.status));
  const fold =
    hosts.length > FOLD_HOSTS_AFTER
      ? lines.filter((l) => l.status.kind === "not-installed" && !checks[l.host.id]?.error)
      : [];
  const shown = lines.filter((l) => showMissing || !fold.includes(l));
  const agent = cli.kind === "agent";
  const logo = agent ? resolveAgentLogo(cli.id, theme) : null;
  const skipped = settings.launchers.skipPermissionsAgents ?? [];
  const hidden = settings.launchers.hiddenAgents;
  const flip = (list: string[]) =>
    list.includes(cli.id) ? list.filter((x) => x !== cli.id) : [...list, cli.id];

  return (
    <div className="cli-row" data-testid={`cli-row-${cli.id}`}>
      <div className="cli-row-head">
        <button
          type="button"
          className="cli-disclosure"
          aria-expanded={open}
          aria-controls={open ? `${id}-hosts` : undefined}
          aria-describedby={`${id}-summary`}
          onClick={() => setOpen(!open)}
        >
          <ChevronRightIcon size={12} />
          {logo && <img src={logo} alt="" width={16} height={16} />}
          <span className="cli-name">{cli.title}</span>
        </button>
        <span className={`cli-summary ${summary.tone}`} id={`${id}-summary`}>
          {summary.problems}
          {summary.problems && summary.rest && " · "}
          {summary.rest && <span className={summary.problems ? "dim" : ""}>{summary.rest}</span>}
        </span>
        {agent && skipFlag && (
          <span className="cli-toggle cli-toggle-skip" title={skipFlag}>
            <span className="cli-toggle-caption">Skip perms</span>
            <Toggle
              on={skipped.includes(cli.id)}
              size="small"
              ariaLabel={`Skip permissions for ${cli.title}`}
              onChange={() =>
                updateSettings({ launchers: { skipPermissionsAgents: flip(skipped) } })
              }
            />
          </span>
        )}
        {agent && (
          <span className="cli-toggle cli-toggle-show">
            <span className="cli-toggle-caption">Show</span>
            <Toggle
              on={!hidden.includes(cli.id)}
              size="small"
              ariaLabel={`Show ${cli.title} in launcher`}
              onChange={() => updateSettings({ launchers: { hiddenAgents: flip(hidden) } })}
            />
          </span>
        )}
      </div>
      {open && (
        <ul className="cli-hosts" id={`${id}-hosts`} aria-label={`${cli.title} by host`}>
          {shown.map(({ host, status }) => (
            <HostLine
              key={host.id}
              host={host}
              status={status}
              cli={cli}
              check={checks[host.id]}
              onCheck={() => onCheck(host.id)}
            />
          ))}
          {fold.length > 0 && (
            <li className="cli-fold">
              <button
                type="button"
                aria-expanded={showMissing}
                onClick={() => setShowMissing(!showMissing)}
              >
                {showMissing ? "Hide" : "Show"} {fold.length} hosts without it
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

function HostLine({
  host,
  status,
  cli,
  check,
  onCheck,
}: {
  host: Host;
  status: CliStatus;
  cli: Cli;
  check: Checks[string];
  onCheck: () => void;
}) {
  const note = cliNote(status.entry);
  const path = status.entry?.blocked?.path ?? status.entry?.path;
  const age = host.agentsCheckedAt
    ? `checked ${formatRelativeAge(Date.parse(host.agentsCheckedAt))}`
    : "never checked";
  return (
    <li className="cli-host" data-testid={`cli-host-${cli.id}-${host.id}`}>
      <span className="cli-host-name">
        {hostLabel(host)}
        {host.health === "offline" && <span className="cli-host-down">unreachable</span>}
      </span>
      <span className="cli-host-version">
        {(cli.kind === "agent" && status.entry?.version) || "–"}
      </span>
      <div className="cli-host-status">
        <span className={status.tone}>{status.text}</span>
        {note && (
          <>
            {" "}
            <span className="hook-trust-badge">{note.badge}</span>
            <span className="cli-host-note">{note.text}</span>
          </>
        )}
        {path && <span className="cli-host-path">{path}</span>}
        {host.approvalPending && (
          <span className="cli-host-note">Approve this host in Settings → Hosts to check it.</span>
        )}
        {check?.error && <ErrorText>Check failed: {check.error}</ErrorText>}
      </div>
      <span className="cli-host-check">
        <span className="cli-host-age">{age}</span>
        <SecondaryButton
          onClick={onCheck}
          disabled={check?.busy || host.approvalPending}
          ariaLabel={`Check ${hostLabel(host)}`}
        >
          {check?.busy ? "Checking…" : "Check"}
        </SecondaryButton>
      </span>
    </li>
  );
}
