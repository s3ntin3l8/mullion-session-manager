// Settings → Agents, one agent: its state on every host, its model per tier
// and how its sessions start.
import { AGENT_CLIS, managedCli } from "../../../../src/shared/agent-clis.js";
import {
  MODEL_TIERS,
  TIER_LABELS,
  usedTier,
  type ModelTier,
} from "../../../../src/shared/model-tiers.js";
import type { CliAction, CliJobStatus } from "../../../../src/shared/types.js";
import { api } from "../../api/index.js";
import { CLAUDE_MODELS, CLAUDE_SMALL_MODELS, useModelOptions } from "../../models/modelCatalogs.js";
import { formatRelativeAge } from "../../relativeTime.js";
import { useDashboardStore } from "../../store/index.js";
import { ErrorText } from "../../ui/ErrorText.js";
import { KebabMenu } from "../../ui/KebabMenu.js";
import type { KebabMenuItem } from "../../ui/KebabMenu.js";
import { Eyebrow, Row, SecondaryButton, Toggle } from "../../ui/primitives.js";
import { hostLabel, mainAction, updateOffer } from "../cliStatus.js";
import type { HostLine } from "../cliStatus.js";
import { ModelSelect } from "../ModelPicker.js";
import { useCopy } from "../useCopy.js";
import type { useCliJobs } from "../useCliJobs.js";

/** Per host: a check in flight, or why the last one failed. */
export type Checks = Record<string, { busy?: boolean; error?: string } | undefined>;

type ModelAgent = (typeof AGENT_CLIS)[number];

export function AgentPage({
  bin,
  lines,
  skipFlag,
  checks,
  onCheck,
  cliJobs,
  onSignIn,
  phone,
}: {
  /** List and page show one at a time, so a row has no room for its path. */
  phone: boolean;
  bin: string;
  lines: readonly HostLine[];
  skipFlag: string | undefined;
  checks: Checks;
  onCheck: (hostId: string) => void;
  cliJobs: ReturnType<typeof useCliJobs>;
  onSignIn: (hostId: string) => void;
}) {
  const { settings, updateSettings, hostsLoaded } = useDashboardStore();
  const { hiddenAgents: hidden, skipPermissionsAgents: skipped = [] } = settings.launchers;
  const flip = (list: string[]) =>
    list.includes(bin) ? list.filter((x) => x !== bin) : [...list, bin];
  const cli = AGENT_CLIS.find((c) => c.bin === bin);
  const { jobs, errors, start, attempt } = cliJobs;
  const updatable = lines.filter((line) => {
    const status = jobs[line.host.id]?.[bin];
    const offer = updateOffer(line, status?.job);
    return offer && !offer.busy && !status?.blocked;
  });
  return (
    <>
      <section aria-label="Hosts">
        <div className="agent-hosts-head">
          <Eyebrow title="Hosts" />
          {updatable.length > 1 && (
            <SecondaryButton
              onClick={() => {
                for (const { host } of updatable) void start(host.id, bin, "update");
              }}
            >
              Update all
            </SecondaryButton>
          )}
        </div>
        {lines.length === 0 && (hostsLoaded ? "No hosts yet." : "Loading…")}
        {lines.map((line) => {
          const id = line.host.id;
          return (
            <AgentHostRow
              key={id}
              bin={bin}
              phone={phone}
              {...line}
              check={checks[id]}
              onCheck={() => onCheck(id)}
              jobStatus={jobs[id]?.[bin]}
              error={errors[`${id} ${bin}`]}
              onStart={(action) => void start(id, bin, action)}
              onSignIn={() => onSignIn(id)}
              onAutoUpdate={(on) => void attempt(id, bin, () => api.setCliAutoUpdate(id, bin, on))}
            />
          );
        })}
      </section>
      {cli && <AgentModels cli={cli} />}
      <section aria-label="Starting sessions">
        <Eyebrow title="Starting sessions" />
        <Row label="Show in the launcher">
          <Toggle
            on={!hidden.includes(bin)}
            onChange={() => updateSettings({ launchers: { hiddenAgents: flip(hidden) } })}
          />
        </Row>
        {skipFlag && (
          <Row label="Skip permission prompts" desc={<code>{skipFlag}</code>}>
            <Toggle
              on={skipped.includes(bin)}
              onChange={() =>
                updateSettings({ launchers: { skipPermissionsAgents: flip(skipped) } })
              }
            />
          </Row>
        )}
      </section>
    </>
  );
}

function AgentHostRow({
  bin,
  phone,
  host,
  status,
  check,
  onCheck,
  jobStatus,
  error,
  onStart,
  onSignIn,
  onAutoUpdate,
}: HostLine & {
  bin: string;
  phone: boolean;
  check: Checks[string];
  onCheck: () => void;
  jobStatus: CliJobStatus | undefined;
  error: string | undefined;
  onStart: (action: CliAction) => void;
  onSignIn: () => void;
  onAutoUpdate: (on: boolean) => void;
}) {
  const { entry, note } = status;
  const path = entry?.blocked?.path ?? entry?.path;
  const label = managedCli(bin)!.label;
  const name = hostLabel(host);
  const job = jobStatus?.job;
  const action = mainAction({ host, status }, job);
  const offer = updateOffer({ host, status }, job);
  const changes = action.kind === "install" || action.kind === "update";
  const blocked = (changes && !action.busy) || (offer && !offer.busy) ? jobStatus?.blocked : null;
  const { copied, copy } = useCopy();
  const reachable =
    host.health !== "offline" && !host.approvalPending && !host.machineIdentityRevoked;
  const checkOff = check?.busy || host.approvalPending;
  const menu: KebabMenuItem[] = [
    ...(offer && action.kind === "sign-in"
      ? [
          {
            key: "update",
            label: offer.busy ? "Updating…" : "Update",
            onClick: () => onStart("update"),
            disabled: offer.busy || !!blocked,
            desc: blocked ?? undefined,
          },
        ]
      : []),
    {
      key: "auto",
      label: "Update automatically",
      desc: `Installs a new release when no ${label} session is working on this host`,
      role: "menuitemcheckbox",
      checked: !!jobStatus?.autoUpdate,
      onClick: () => onAutoUpdate(!jobStatus?.autoUpdate),
    },
    ...(action.kind === "check"
      ? []
      : [{ key: "check", label: "Check again", onClick: onCheck, disabled: checkOff }]),
    ...(action.kind !== "sign-in" && reachable && entry?.available
      ? [
          {
            key: "sign-in",
            label: entry.signIn === "signed-in" ? "Sign in again" : "Sign in",
            onClick: onSignIn,
            opensOverlay: true,
          },
        ]
      : []),
    ...(phone && path
      ? [{ key: "path", label: "Copy path", desc: path, onClick: () => copy(path) }]
      : []),
  ];
  return (
    <div className="agent-host" data-testid={`agent-host-${host.id}`}>
      <div className="agent-host-text">
        {name}
        <small className={status.tone}>
          {entry?.version && `${entry.version} · `}
          {status.text}
        </small>
        {note && (
          <small>
            <span className="hook-trust-badge">{note.badge}</span> {note.text}
          </small>
        )}
        {host.approvalPending && <small>Approve this host in Settings → Hosts to check it.</small>}
        <small>
          {!phone && path && (
            <>
              <code>{path}</code>
              {" · "}
            </>
          )}
          {host.agentsCheckedAt
            ? `checked ${formatRelativeAge(Date.parse(host.agentsCheckedAt))}`
            : "never checked"}
          {jobStatus?.autoUpdate && " · updates automatically"}
          {copied && " · path copied"}
        </small>
        {job?.state === "queued" && <small>Waiting for another change on this host</small>}
        {/* The button says Sign in, so the running update is said here. */}
        {job?.state === "running" && action.kind === "sign-in" && <small>Updating…</small>}
        {job?.state === "failed" && !status.current && (
          <ErrorText>
            {job.action === "install" ? "Install" : "Update"} failed: {job.reason}
          </ErrorText>
        )}
        {jobStatus?.gaveUp && <small>Tried twice automatically. Update it here.</small>}
        {blocked && <small className="warn">{blocked}</small>}
        {jobStatus?.keepsSessions && (action.kind === "update" || offer) && (
          <small>Open sessions keep their version until you restart them.</small>
        )}
        {error && <ErrorText>{error}</ErrorText>}
        {check?.error && <ErrorText>Check failed: {check.error}</ErrorText>}
      </div>
      {action.kind === "check" ? (
        <SecondaryButton onClick={onCheck} disabled={checkOff} ariaLabel={`Check ${name}`}>
          {check?.busy ? "Checking…" : "Check"}
        </SecondaryButton>
      ) : (
        <SecondaryButton
          className={action.kind === "sign-in" ? undefined : "agent-host-primary"}
          onClick={() =>
            action.kind === "sign-in" ? onSignIn() : onStart(action.kind as CliAction)
          }
          disabled={action.busy || (changes && !!blocked)}
          ariaLabel={`${action.label} ${label} on ${name}`}
        >
          {action.label}
        </SecondaryButton>
      )}
      <KebabMenu
        items={menu}
        title={`More for ${name}`}
        triggerClassName="settings-secondary-btn agent-host-more"
        sheet={{ title: name, closeLabel: "Close host actions" }}
      />
    </div>
  );
}

function catalogNote(cli: ModelAgent, status: string, empty: boolean): string | null {
  if (cli.id === "claude-code") {
    return "A full id such as claude-haiku-5-5 in Low also sets the small model; an alias does not.";
  }
  // An empty Codex list has a fallback.
  if (cli.id === "codex") return null;
  const custom = cli.id === "opencode" ? "" : ", or use Custom…";
  // An error is a genuine HTTP failure: a missing CLI answers an empty list.
  if (status === "error") return `Couldn't load the model list. Try reopening Settings${custom}.`;
  if (status === "ready" && empty) {
    const needs = cli.id === "opencode" ? "has a provider configured" : "signed in";
    return `No models found. Check that ${cli.bin} is installed and ${needs}${custom}.`;
  }
  return cli.id === "opencode" ? "Pick from opencode's list — no custom id." : null;
}

function AgentModels({ cli }: { cli: ModelAgent }) {
  const { settings, updateSettings } = useDashboardStore();
  const { options, status, allowCustom } = useModelOptions(cli.id);
  const { tiers } = settings.models;
  const cells = tiers[cli.bin];
  const note = catalogNote(cli, status, options.length === 0);

  const emptyLabel = (tier: ModelTier) =>
    tier === "medium"
      ? "Default"
      : `As ${TIER_LABELS[usedTier({ ...cells, [tier]: undefined }, tier) ?? "medium"]}`;

  // The whole map is sent; a missing cell is how one is emptied.
  const setCell = (tier: ModelTier, model: string | null) => {
    const next = { ...cells };
    if (model) next[tier] = model;
    else delete next[tier];
    updateSettings({ models: { tiers: { ...tiers, [cli.bin]: next } } });
  };

  return (
    <section aria-label="Models">
      <Eyebrow
        title="Models"
        desc={`A new session uses Medium. An empty tier uses the next one towards Medium.${note ? ` ${note}` : ""}`}
      />
      <div className="agent-tiers">
        {MODEL_TIERS.map((tier) => (
          <div key={tier}>
            <small aria-hidden="true">{TIER_LABELS[tier]}</small>
            <ModelSelect
              ariaLabel={`${cli.label} ${TIER_LABELS[tier]} model`}
              value={cells?.[tier] ?? null}
              // Claude's Low is also the small model, which takes only a full id.
              options={
                cli.id === "claude-code" && tier === "low"
                  ? [...CLAUDE_MODELS, ...CLAUDE_SMALL_MODELS]
                  : options
              }
              defaultLabel={emptyLabel(tier)}
              allowCustom={allowCustom}
              onChange={(model) => setCell(tier, model)}
              stretch
            />
          </div>
        ))}
      </div>
    </section>
  );
}
