// Settings → Agents, one agent: its state on every host, its model per tier
// and how its sessions start.
import { AGENT_CLIS } from "../../../../src/shared/agent-clis.js";
import {
  MODEL_TIERS,
  TIER_LABELS,
  usedTier,
  type ModelTier,
} from "../../../../src/shared/model-tiers.js";
import { CLAUDE_MODELS, CLAUDE_SMALL_MODELS, useModelOptions } from "../../models/modelCatalogs.js";
import { formatRelativeAge } from "../../relativeTime.js";
import { useDashboardStore } from "../../store/index.js";
import { ErrorText } from "../../ui/ErrorText.js";
import { Eyebrow, Row, SecondaryButton, Toggle } from "../../ui/primitives.js";
import { hostLabel } from "../cliStatus.js";
import type { HostLine } from "../cliStatus.js";
import { ModelSelect } from "../ModelPicker.js";

/** Per host: a check in flight, or why the last one failed. */
export type Checks = Record<string, { busy?: boolean; error?: string } | undefined>;

type ModelAgent = (typeof AGENT_CLIS)[number];

export function AgentPage({
  bin,
  lines,
  skipFlag,
  checks,
  onCheck,
}: {
  bin: string;
  lines: readonly HostLine[];
  skipFlag: string | undefined;
  checks: Checks;
  onCheck: (hostId: string) => void;
}) {
  const { settings, updateSettings, hostsLoaded } = useDashboardStore();
  const { hiddenAgents: hidden, skipPermissionsAgents: skipped = [] } = settings.launchers;
  const flip = (list: string[]) =>
    list.includes(bin) ? list.filter((x) => x !== bin) : [...list, bin];
  const cli = AGENT_CLIS.find((c) => c.bin === bin);
  return (
    <>
      <section aria-label="Hosts">
        <Eyebrow title="Hosts" />
        {lines.length === 0 && (hostsLoaded ? "No hosts yet." : "Loading…")}
        {lines.map((line) => (
          <AgentHostRow
            key={line.host.id}
            {...line}
            check={checks[line.host.id]}
            onCheck={() => onCheck(line.host.id)}
          />
        ))}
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
  host,
  status,
  check,
  onCheck,
}: HostLine & { check: Checks[string]; onCheck: () => void }) {
  const { entry, note } = status;
  const path = entry?.blocked?.path ?? entry?.path;
  return (
    <div className="agent-host" data-testid={`agent-host-${host.id}`}>
      <div className="agent-host-text">
        {hostLabel(host)}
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
          {path && <code>{path}</code>}
          {path && " · "}
          {host.agentsCheckedAt
            ? `checked ${formatRelativeAge(Date.parse(host.agentsCheckedAt))}`
            : "never checked"}
        </small>
        {check?.error && <ErrorText>Check failed: {check.error}</ErrorText>}
      </div>
      <SecondaryButton
        onClick={onCheck}
        disabled={check?.busy || host.approvalPending}
        ariaLabel={`Check ${hostLabel(host)}`}
      >
        {check?.busy ? "Checking…" : "Check"}
      </SecondaryButton>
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
