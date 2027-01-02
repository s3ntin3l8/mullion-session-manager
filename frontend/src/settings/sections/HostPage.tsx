// Settings → Hosts, one host: everything that differs per host (#5000).
import { useState } from "react";
import type { ReactNode } from "react";
import type { HostEditableRole, PlacementCapability } from "../../../../src/shared/constants.js";
import {
  backgroundCpuCores,
  borrowCeiling,
  DEFAULT_BACKGROUND_BORROW_PERCENT,
  DEFAULT_BACKGROUND_CPU_PERCENT,
  DEFAULT_BACKGROUND_MEMORY_PERCENT,
  isBackgroundPercent,
  MAX_BACKGROUND_PERCENT,
  MIN_BACKGROUND_PERCENT,
} from "../../../../src/shared/background-pool.js";
import type { HostValues } from "../../../../src/shared/types.js";
import { api, LOCAL_HOST_ID } from "../../api/index.js";
import type { Host, HostConfig } from "../../api/index.js";
import { useAsyncData } from "../../hooks/useAsyncData.js";
import { useDashboardStore } from "../../store/index.js";
import type { DashboardState } from "../../store/types.js";
import type { HostStatusDisplay } from "../../hostStatus.js";
import { ConfirmButton } from "../../ui/ConfirmButton.js";
import { ErrorText } from "../../ui/ErrorText.js";
import { CloseIcon, PlusIcon } from "../../ui/icons.js";
import { Dropdown, Row, SecondaryButton, TextInput, Toggle } from "../../ui/primitives.js";
import { SettingsForm, SettingsGroup, SettingsMore, SettingsText } from "../../ui/settingsForm.js";
import {
  agentSummary,
  connectionText,
  formatIdentityReplacementAge,
  hostSummary,
  hostWarnings,
} from "../hostFacts.js";
import { isHostUpdateRunFinished } from "../hostUpdateRunState.js";
import { showSlowInstallHint, SLOW_INSTALL_HINT, updatePhaseText } from "../updatePhaseText.js";
import { emulatorsOn, useServerInfo } from "../useServerInfo.js";
import { BridgesSection } from "./BridgesSection.js";
import { HostUpdateFailure } from "./HostUpdateFailure.js";
import { HostUpdateRunStatus } from "./HostUpdateRun.js";
import { HostUpdateUnavailable } from "./HostUpdateUnavailable.js";
import { parseMaxTaskWorkers } from "./maxTaskWorkers.js";
import { currentUpdateFailure } from "./updateFailureText.js";

export type HostPatch = Parameters<DashboardState["updateHost"]>[1];

const EMULATOR_GPU_MODES = ["swiftshader_indirect", "host", "auto", "swangle_indirect", "guest"];

const CAPABILITY_LABELS: Record<PlacementCapability, string> = {
  xcode: "Xcode",
  "android-emulator": "Android emulator",
};

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Empty is null (the default); a number input also reports text it cannot read as empty. */
function parsePercent(text: string): number | null | undefined {
  if (text === "") return null;
  return isBackgroundPercent(Number(text)) ? Number(text) : undefined;
}

/** Issue #4016, #4205 — what tasks and child sessions may use of this host. */
function TaskLimits({ host, onSave }: { host: Host; onSave: Props["onSave"] }) {
  // macOS cannot enforce the limit; a Windows host says whether it does, and
  // limits CPU only.
  const platform = host.platform ?? host.capacity?.platform;
  const enforced =
    platform !== "darwin" && (platform !== "win32" || host.capacity?.backgroundCpuLimit === true);
  const cores = host.capacity?.logicalCores;
  const low =
    cores && backgroundCpuCores(cores, host.backgroundCpuPercent ?? DEFAULT_BACKGROUND_CPU_PERCENT);
  const high =
    cores &&
    low &&
    borrowCeiling(cores, low, host.backgroundCpuBorrowPercent ?? DEFAULT_BACKGROUND_BORROW_PERCENT);
  const percentRow = (
    key: "backgroundCpuPercent" | "backgroundCpuBorrowPercent" | "backgroundMemoryPercent",
    label: string,
    fallback: number,
    desc: string,
  ) => (
    <SettingsText
      label={label}
      desc={desc}
      stored={host[key] ?? null}
      parse={parsePercent}
      invalid={`Enter a whole number from ${MIN_BACKGROUND_PERCENT} to ${MAX_BACKGROUND_PERCENT}, or leave it empty for ${fallback}%.`}
      onSave={(percent) => onSave({ [key]: percent })}
      type="number"
      min={MIN_BACKGROUND_PERCENT}
      max={MAX_BACKGROUND_PERCENT}
      placeholder={String(fallback)}
      suffix="%"
    />
  );
  return (
    <>
      <div className="settings-row-desc">Your own sessions are not limited.</div>
      <SettingsText
        label="Max task workers"
        desc="The global limit in Settings → Task Master still applies."
        stored={host.maxConcurrentTasks ?? null}
        parse={parseMaxTaskWorkers}
        invalid="Enter a whole number of 1 or more, or leave it empty for no limit."
        onSave={(limit) => onSave({ maxConcurrentTasks: limit })}
        type="number"
        min={1}
        placeholder="no limit"
      />
      {percentRow(
        "backgroundCpuPercent",
        "Guaranteed CPU",
        DEFAULT_BACKGROUND_CPU_PERCENT,
        !enforced
          ? "Here this value only sets the number of test workers."
          : low
            ? `${low} of ${cores} cores, for task workers and child sessions together.`
            : "For task workers and child sessions together.",
      )}
      {enforced &&
        percentRow(
          "backgroundCpuBorrowPercent",
          "CPU when idle",
          DEFAULT_BACKGROUND_BORROW_PERCENT,
          (low && high
            ? high > low
              ? `Up to ${high} cores while the rest is idle. `
              : "No borrowing. "
            : "") + "The same value in both turns borrowing off.",
        )}
      {enforced &&
        platform !== "win32" &&
        percentRow(
          "backgroundMemoryPercent",
          "Background memory",
          DEFAULT_BACKGROUND_MEMORY_PERCENT,
          "Past this share of the host's memory, task workers and child sessions slow down.",
        )}
    </>
  );
}

// `source` (#820) is absent on a host that predates it.
function sshAuthSockSource(source: NonNullable<HostConfig["sshAuthSock"]>["source"]): string {
  if (source === "configured") return " — configured via MULLION_SSH_AUTH_SOCK";
  if (source === "ambient") return " — ambient (inherited on that host, not managed by Mullion)";
  if (source === "bridge") return " — SSH agent bridge";
  return "";
}

function sshAuthSockText(sock: HostConfig["sshAuthSock"]): string {
  if (sock === undefined) return "unknown (agent predates this field)";
  if (sock === null) return "not configured";
  const presence = sock.present ? "present" : "not present — no tunnel up?";
  return `${sock.path} (${presence})${sshAuthSockSource(sock.source)}`;
}

function ReadOnly({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="create-modal-field">
      <span className="create-modal-field-label">{label}</span>
      <span className="settings-readonly-value">{children}</span>
    </div>
  );
}

/** What the host reported about itself. Null or absent is "unknown", never "none". */
function HostReport({ host }: { host: Host }) {
  const { protocol, sessionEnv: env } = host;
  // The wire value is runtime data: a newer agent may report an id this build
  // does not know yet, which renders as its raw id.
  const labels: Record<string, string | undefined> = CAPABILITY_LABELS;
  return (
    <>
      <ReadOnly label="Capabilities">
        {!host.capabilities
          ? "unknown"
          : host.capabilities.map((c) => labels[c] ?? c).join(", ") || "none"}
      </ReadOnly>
      {protocol && (
        <ReadOnly label="Protocol">
          {protocol.legacy ? "legacy" : `v${protocol.protocolVersion}`}
        </ReadOnly>
      )}
      {env !== undefined && (
        <ReadOnly label="Session environment">
          {env === null ? (
            "not reported"
          ) : (
            <>
              Interactive resolve:{" "}
              {env.interactiveResolve === "not-applicable"
                ? "not applicable (Windows)"
                : env.interactiveResolve}
              {env.reason && ` (${env.reason})`} · shell: {env.shell ?? "none"}
              <ul aria-label="PATH" style={{ margin: 0, paddingLeft: 18 }}>
                {env.path.map((entry, i) => (
                  <li key={`${i}:${entry}`}>{entry}</li>
                ))}
              </ul>
              {env.recoveredKeys.length > 0 && `Recovered: ${env.recoveredKeys.join(", ")}`}
            </>
          )}
        </ReadOnly>
      )}
    </>
  );
}

/** The host's project folders. It has a list of them; new clones go to the first. */
function ProjectFolders({
  host,
  config,
  save,
}: {
  host: Host;
  config: HostConfig | null;
  save: (projectsRoots: string[]) => Promise<boolean>;
}) {
  const state = host.hostSettings;
  const roots = state?.projectsRoots ?? config?.projectsRoots ?? null;
  // The list being edited, null when not editing.
  const [draft, setDraft] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = !!(state?.projectsRootsLocked || config?.projectsRootsLocked);
  const tooOld =
    !!state?.needsUpdate || (config !== null && config.projectsRootsLocked === undefined);

  const apply = async (next: string[]) => {
    setSaving(true);
    setError(null);
    if (await save(next)) setDraft(null);
    setSaving(false);
  };
  const submit = () => {
    const cleaned = (draft ?? []).map((r) => r.trim()).filter((r) => r !== "");
    if (cleaned.length === 0) {
      setError('Add at least one directory, or use "Reset to default".');
      return;
    }
    void apply(cleaned);
  };
  const more = roots && roots.length > 1 ? ` +${roots.length - 1}` : "";

  return (
    <SettingsMore
      label="Project folder"
      desc={
        roots === null
          ? "Not known yet"
          : roots.length === 0
            ? "None configured"
            : `${roots[0]}${more} · new clones go ${more ? "to the first" : "here"}`
      }
    >
      <div role="group" aria-label="Projects roots">
        {draft === null ? (
          <>
            {roots && roots.length > 0 && (
              <ul className="settings-folder-list">
                {roots.map((root) => (
                  <li key={root}>{root}</li>
                ))}
              </ul>
            )}
            {tooOld && (
              <div className="settings-row-desc">
                This host's Mullion is too old to change its folders from here — upgrade it.
              </div>
            )}
            {!tooOld && locked && (
              <div className="settings-row-desc">
                Locked by that host's operator (PROJECTS_ROOTS_LOCKED) — it cannot be changed from
                here.
                {config?.projectsRootsOverrideIgnored &&
                  " A list saved from here earlier is ignored while it is locked; it would apply again if the lock were lifted."}
              </div>
            )}
            {!tooOld && !locked && config && (
              <div className="settings-row-desc">
                {config.projectsRootsSource === "override"
                  ? `Set from here. Reset goes back to the host's own setting${
                      config.projectsRootsEnv
                        ? ` (${config.projectsRootsEnv.join(", ") || "none"})`
                        : ""
                    }.`
                  : host.id !== LOCAL_HOST_ID && "From the host's own PROJECTS_ROOTS."}
              </div>
            )}
            {!tooOld && (
              <div className="settings-actions">
                {!locked && (
                  <SecondaryButton
                    onClick={() => {
                      setError(null);
                      setDraft(roots?.length ? [...roots] : [""]);
                    }}
                  >
                    Edit folders
                  </SecondaryButton>
                )}
                {(locked
                  ? config?.projectsRootsOverrideIgnored
                  : config?.projectsRootsSource === "override") && (
                  <SecondaryButton
                    disabled={saving}
                    onClick={() => void apply(config?.projectsRootsEnv ?? [])}
                  >
                    Reset to default
                  </SecondaryButton>
                )}
              </div>
            )}
          </>
        ) : (
          <>
            {draft.map((root, i) => (
              <span key={i} className="create-modal-input-row">
                <TextInput
                  className="ui-input-fill"
                  aria-label={`Root ${i + 1}`}
                  value={root}
                  placeholder="~/work"
                  onChange={(e) =>
                    setDraft((prev) => (prev ?? []).map((r, j) => (j === i ? e.target.value : r)))
                  }
                />
                <SecondaryButton
                  ariaLabel={`Remove root ${i + 1}`}
                  onClick={() => setDraft((prev) => (prev ?? []).filter((_, j) => j !== i))}
                >
                  <CloseIcon size={12} />
                </SecondaryButton>
              </span>
            ))}
            <button
              type="button"
              className="settings-add-btn"
              onClick={() => setDraft((prev) => [...(prev ?? []), ""])}
            >
              <PlusIcon size={13} />
              Add a root directory
            </button>
            <div className="settings-row-desc">
              Directories on that host. They must already exist; the host refuses anything too broad
              (its home directory, or a folder containing it). Projects outside these folders stop
              being reachable on that host. Applies immediately, no restart.
            </div>
            <div className="settings-actions">
              <SecondaryButton disabled={saving} onClick={submit}>
                {saving ? "Saving…" : "Save folders"}
              </SecondaryButton>
              <SecondaryButton
                disabled={saving}
                onClick={() => {
                  setDraft(null);
                  setError(null);
                }}
              >
                Cancel
              </SecondaryButton>
            </div>
          </>
        )}
        {error && <ErrorText>{error}</ErrorText>}
        {state?.refused?.projectsRoots && (
          <ErrorText>Refused: {state.refused.projectsRoots}</ErrorText>
        )}
      </div>
    </SettingsMore>
  );
}

interface Props {
  host: Host;
  hosts: Host[];
  now: number;
  /** The host's health, or the answer of the last Test. */
  status: HostStatusDisplay;
  busy: boolean;
  updating: boolean;
  /** Runs an action on this host: `busy` meanwhile, a failure shown on its page. */
  run: (action: Promise<unknown>) => void;
  onUpdate: (force?: boolean) => void;
  onTest: () => void;
  onRepair: () => void;
  onDelete: () => void;
  onSave: (patch: HostPatch) => Promise<unknown>;
  onOpenAgents: () => void;
}

export function HostPage({
  host,
  hosts,
  now,
  status,
  busy,
  updating,
  run,
  onUpdate,
  onTest,
  onRepair,
  onDelete,
  onSave,
  onOpenAgents,
}: Props) {
  const {
    refreshHosts,
    updateHost,
    updateHostSettings,
    deleteHost,
    revokeHost,
    unbindHost,
    acknowledgeHostIdentityReplacement,
  } = useDashboardStore();
  const isLocal = host.id === LOCAL_HOST_ID;
  const name = isLocal ? "This machine" : host.name;
  const info = useServerInfo();
  const [config, setConfig] = useState<HostConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  // Bumped by Retry to fetch again.
  const [attempt, setAttempt] = useState(0);
  const [roleError, setRoleError] = useState<string | null>(null);
  const [valueError, setValueError] = useState<string | null>(null);

  useAsyncData(
    () => api.getHostConfig(host.id),
    (result) => {
      setConfig(result);
      setConfigError(null);
    },
    (err: unknown) => setConfigError(message(err)),
    [host.id, attempt],
  );

  const state = host.hostSettings;
  const tooOld = !!state?.needsUpdate;
  const saveValues = async (change: HostValues): Promise<boolean> => {
    setValueError(null);
    try {
      const { refused, pending } = await updateHostSettings(host.id, change);
      const why = Object.keys(change)
        .map((key) => refused?.[key as keyof HostValues])
        .find(Boolean);
      if (why) throw new Error(why);
      // An offline host cannot be asked; the "pending" note stands in for it.
      if (change.projectsRoots && !pending) setConfig(await api.getHostConfig(host.id));
      return true;
    } catch (err) {
      setValueError(`${name}: ${message(err)}`);
      return false;
    }
  };

  const { update } = host;
  const updateFailure = currentUpdateFailure(update, updating);
  // While an update runs, or with an agent that did not come back (no version),
  // the run's own lines say all there is.
  const updateRunning = update?.run && !isHostUpdateRunFinished(update.run);
  const outdated = update && !updateRunning && update.hostVersion && !update.upToDate;
  const version = update?.hostVersion ?? config?.version ?? host.mullionVersion ?? "unknown";
  const warnings = hostWarnings(host, now, hosts);
  const connection = connectionText(host);
  // Issue #2582 — the server flags a newer row as a probable duplicate of older
  // offline ones. The older rows are offered for removal, never removed by themselves.
  const duplicates = host.possibleDuplicateOf ?? [];
  const isOldDuplicate = hosts.some((h) => h.possibleDuplicateOf?.includes(host.id));
  const nameOf = (id: string) => hosts.find((h) => h.id === id)?.name ?? id;
  const reasonAt = (i: number) =>
    (host.duplicateReasons?.[i] ?? host.duplicateReason) === "machine"
      ? "same machine"
      : "same hostname";
  const agents = agentSummary(host, hosts);
  const gpu = state?.emulatorGpu ?? EMULATOR_GPU_MODES[0];
  const limit = host.maxConcurrentTasks;
  const testing = status.label === "testing…";

  return (
    <SettingsForm testId={`host-page-${host.id}`}>
      {(connection || warnings.length > 0 || duplicates.length > 0) && (
        <div className="host-notes">
          {connection && <div>{connection}</div>}
          {warnings.map(({ text, title }) => (
            <div key={text} className="warn" title={title}>
              {text}
            </div>
          ))}
          {duplicates.length > 0 && (
            <div>
              <span
                className="warn"
                title="Older offline hosts with no sessions match this one on the same machine fingerprint or the same hostname — likely previous registrations of this agent."
              >
                Possible duplicate of{" "}
                {duplicates.map((id, i) => `${nameOf(id)} (${reasonAt(i)})`).join(", ")}
              </span>
              <div className="settings-actions">
                {duplicates.map((oldId) => (
                  <ConfirmButton
                    key={oldId}
                    variant="neutral"
                    title={`Replace ${nameOf(oldId)} with ${host.name}: its project folders and settings move here and the old host is deleted`}
                    armedLabel="Confirm replace"
                    onConfirm={() => run(api.adoptHost(host.id, oldId).then(refreshHosts))}
                    disabled={busy}
                  >
                    Replace old host{duplicates.length > 1 && ` ${nameOf(oldId)}`}
                  </ConfirmButton>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
      {host.approvalPending && (
        <div className="host-notes" data-testid={`host-approval-pending-${host.id}`}>
          <span
            className="warn"
            title="This host was enrolled without an operator present and receives no work until approved."
          >
            Awaiting approval
          </span>{" "}
          Enrolled from peer <code>{host.enrollmentPeer ?? "unknown"}</code>
          <div className="settings-actions">
            <SecondaryButton
              onClick={() => run(api.approveHost(host.id).then(refreshHosts))}
              disabled={busy}
            >
              Approve
            </SecondaryButton>
            <ConfirmButton
              className="settings-secondary-btn"
              title={`Reject ${host.name} and remove it`}
              armedLabel="Confirm reject"
              onConfirm={() => run(deleteHost(host.id))}
              disabled={busy}
            >
              Reject
            </ConfirmButton>
          </div>
        </div>
      )}
      {host.recentIdentityReplacement && (
        <div className="host-notes" data-testid={`host-identity-replaced-${host.id}`}>
          <span
            className="warn"
            title="This host's machine identity was replaced in place. Re-pairing is the operator's way to replace an agent; if unexpected, revoke the identity."
          >
            Identity replaced {formatIdentityReplacementAge(host.recentIdentityReplacement.at, now)}
          </span>{" "}
          from peer <code>{host.recentIdentityReplacement.peer ?? "unknown"}</code>
          <div className="settings-actions">
            <SecondaryButton
              onClick={() => run(acknowledgeHostIdentityReplacement(host.id))}
              disabled={busy}
            >
              Acknowledge
            </SecondaryButton>
          </div>
        </div>
      )}
      {valueError && <ErrorText>{valueError}</ErrorText>}

      <SettingsGroup title="Mullion">
        <Row
          label="Version"
          desc={
            <span className={outdated ? "warn" : undefined}>
              {outdated ? `v${version}, v${update.primaryVersion} available` : version}
            </span>
          }
        >
          {outdated &&
            (update.updatable ? (
              <SecondaryButton onClick={() => onUpdate()} disabled={updating}>
                {updating
                  ? // Until the agent answers, the status is still the last failure.
                    update.status.phase === "failed"
                    ? "starting…"
                    : updatePhaseText(update.status)
                  : updateFailure
                    ? "Try again"
                    : "Update"}
              </SecondaryButton>
            ) : (
              <HostUpdateUnavailable info={update} />
            ))}
        </Row>
        {updateFailure && <HostUpdateFailure failure={updateFailure} />}
        {update?.run && (
          <HostUpdateRunStatus
            run={update.run}
            status={update.status}
            errorShownAbove={!!updateFailure && update.run.error === update.status.error}
            onForce={() => onUpdate(true)}
            onDismiss={() => run(api.dismissHostUpdateRun(host.id).then(refreshHosts))}
          />
        )}
        {/* A run shows the hint itself while updating, and no other of its lines
            is about installing. */}
        {update && !update.run && showSlowInstallHint(update.status) && (
          <div className="settings-row-desc">{SLOW_INSTALL_HINT}</div>
        )}
      </SettingsGroup>

      <SettingsGroup title="Tasks">
        <Row label="Park host" desc="Take no new work. Nothing on it is stopped.">
          <Toggle
            on={!!host.drained}
            disabled={busy}
            onChange={(drained) => run(updateHost(host.id, { drained }))}
          />
        </Row>
        {!isLocal && (
          // Issue #2239 — a burst host (a laptop that sleeps) stays out of
          // automatic placement; an explicit target still reaches it.
          <Row
            label="Role"
            desc={
              roleError ? (
                <ErrorText>{roleError}</ErrorText>
              ) : (
                "A worker takes tasks automatically. A burst host only when a session or task names it."
              )
            }
          >
            <Dropdown<HostEditableRole>
              value={host.role as HostEditableRole}
              onChange={(role) => {
                setRoleError(null);
                onSave({ role }).catch((err: unknown) => setRoleError(message(err)));
              }}
              options={[
                { value: "worker", label: "Worker" },
                { value: "burst", label: "Burst" },
              ]}
            />
          </Row>
        )}
        <SettingsMore
          label="Task limits"
          desc={limit != null ? `max ${limit} task workers` : "No limit on task workers"}
        >
          <TaskLimits host={host} onSave={onSave} />
        </SettingsMore>
      </SettingsGroup>

      <SettingsGroup title="Projects">
        <ProjectFolders
          host={host}
          config={config}
          save={(projectsRoots) => saveValues({ projectsRoots })}
        />
      </SettingsGroup>

      <SettingsGroup title="Agents">
        <Row label={agents.title} desc={agents.note || undefined}>
          <SecondaryButton onClick={onOpenAgents}>Settings → Agents</SecondaryButton>
        </Row>
      </SettingsGroup>

      <SettingsGroup title="Features on this host">
        {tooOld && (
          <div className="settings-row-desc">
            This host needs a Mullion update before these can be set from here.
          </div>
        )}
        <Row
          label="Browser panes"
          desc={
            state?.refused?.browserEnabled ? (
              <ErrorText>Refused: {state.refused.browserEnabled}</ErrorText>
            ) : (
              <>
                {state?.browserEnabled == null && "Not known yet. "}A controllable Chromium per
                project; each one uses memory. Takes effect after a restart.
              </>
            )
          }
        >
          <Toggle
            on={!!state?.browserEnabled}
            disabled={!state || tooOld}
            onChange={(browserEnabled) => void saveValues({ browserEnabled })}
          />
        </Row>
        {(!isLocal || emulatorsOn(info)) && (
          <Row
            label="Android emulator graphics"
            desc={
              state?.refused?.emulatorGpu ? (
                <ErrorText>Refused: {state.refused.emulatorGpu}</ErrorText>
              ) : (
                <>
                  {state?.emulatorGpu == null && "Not known yet. "}How the emulator draws. Software
                  rendering works everywhere; “host” uses the GPU and needs a display. Applies the
                  next time an emulator starts.
                </>
              )
            }
          >
            <Dropdown<string>
              ariaLabel="Android emulator graphics"
              value={gpu}
              disabled={!state || tooOld}
              onChange={(emulatorGpu) => void saveValues({ emulatorGpu })}
              options={[...new Set([...EMULATOR_GPU_MODES, gpu])].map((mode) => ({
                value: mode,
                label: mode,
              }))}
            />
          </Row>
        )}
        {state?.restartNeeded && (
          <div className="settings-footer-note">
            Restart required: the change takes effect the next time Mullion restarts on this host.
          </div>
        )}
        {state?.pending && (
          <div className="settings-footer-note">
            Saved here and not on the host yet; it gets the change when it connects.
          </div>
        )}
      </SettingsGroup>

      <SettingsGroup title="Connection">
        <Row label="Status" desc={hostSummary(host)}>
          {!isLocal && (
            <>
              <span
                className="host-status"
                style={{ color: status.color }}
                title={status.title}
                role="status"
              >
                {status.label}
              </span>
              <SecondaryButton
                onClick={() => !testing && onTest()}
                disabled={host.machineIdentityRevoked === true}
              >
                Test connection
              </SecondaryButton>
            </>
          )}
        </Row>
        <SettingsMore
          lazy
          label="SSH agent bridges (all hosts)"
          desc={config ? sshAuthSockText(config.sshAuthSock) : undefined}
        >
          <BridgesSection />
        </SettingsMore>
        {!isLocal && (
          <SettingsMore label="Rename or remove">
            <SettingsText
              label="Name"
              stored={host.name}
              parse={(text) => text || undefined}
              invalid="A name is required."
              onSave={(next) => onSave({ name: next })}
            />
            <div className="settings-actions">
              <SecondaryButton onClick={onRepair}>Re-pair</SecondaryButton>
              {host.channel?.bound && !host.channel.ready && (
                <SecondaryButton onClick={() => run(unbindHost(host.id))} disabled={busy}>
                  Unbind channel
                </SecondaryButton>
              )}
              {!host.machineIdentityRevoked && (
                <ConfirmButton
                  className="settings-secondary-btn"
                  title={`Revoke the identity of ${host.name}`}
                  armedLabel="Click again to revoke"
                  onConfirm={() => run(revokeHost(host.id))}
                  disabled={busy}
                >
                  Revoke identity
                </ConfirmButton>
              )}
              <ConfirmButton
                className="settings-secondary-btn"
                title={`Delete ${host.name}`}
                armedLabel="Click again to delete"
                onConfirm={onDelete}
                disabled={busy}
              >
                {host.stale || isOldDuplicate ? "Remove stale host" : "Delete host"}
              </ConfirmButton>
            </div>
          </SettingsMore>
        )}
        <SettingsMore label="Details" desc="Folders, versions, session environment">
          {configError && (
            <div className="settings-actions">
              <ErrorText style={{ flex: 1 }}>{configError}</ErrorText>
              <SecondaryButton onClick={() => setAttempt((n) => n + 1)}>Retry</SecondaryButton>
            </div>
          )}
          {!config && !configError && <div className="settings-row-desc">Loading…</div>}
          {config && (
            <>
              <ReadOnly label="Runs as">{config.role}</ReadOnly>
              <ReadOnly label="Sessions directory">{config.sessionsDir}</ReadOnly>
              <ReadOnly label="Global config directory">{config.crsConfigDir}</ReadOnly>
              <ReadOnly label="Browser automation">
                {config.browserEnabled ? "enabled" : "disabled"}
              </ReadOnly>
              <ReadOnly label="SSH agent socket">{sshAuthSockText(config.sshAuthSock)}</ReadOnly>
            </>
          )}
          <ReadOnly label="Version">{version}</ReadOnly>
          <HostReport host={host} />
        </SettingsMore>
      </SettingsGroup>
    </SettingsForm>
  );
}
