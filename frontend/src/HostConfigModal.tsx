import { useRef, useState } from "react";
import type { ComponentProps, ReactNode } from "react";
import type { HostEditableRole, PlacementCapability } from "../../src/shared/constants.js";
import {
  backgroundCpuCores,
  borrowCeiling,
  DEFAULT_BACKGROUND_BORROW_PERCENT,
  DEFAULT_BACKGROUND_CPU_PERCENT,
  DEFAULT_BACKGROUND_MEMORY_PERCENT,
  isBackgroundPercent,
  MAX_BACKGROUND_PERCENT,
  MIN_BACKGROUND_PERCENT,
} from "../../src/shared/background-pool.js";
import { CloseIcon, HostsIcon, PlusIcon } from "./ui/icons.js";
import { api, LOCAL_HOST_ID } from "./api/index.js";
import type { Host, HostConfig } from "./api/index.js";
import type { HostStatusDisplay } from "./hostStatus.js";
import { useDashboardStore } from "./store/index.js";
import type { DashboardState } from "./store/types.js";
import { useAsyncData } from "./hooks/useAsyncData.js";
import { parseMaxTaskWorkers } from "./settings/sections/maxTaskWorkers.js";
import { ErrorText } from "./ui/ErrorText.js";
import { Modal } from "./ui/Modal.js";
import { Dropdown, GroupHeading, Row } from "./ui/primitives.js";

export type HostPatch = Parameters<DashboardState["updateHost"]>[1];

interface HostConfigModalProps {
  host: Host;
  /** The host's health, or the answer of the last Test. */
  status: HostStatusDisplay;
  onSave: (patch: HostPatch) => Promise<unknown>;
  onTest: () => void;
  onOpenAgents: () => void;
  onClose: () => void;
}

/** A field that saves on blur or Enter. `parse` answers undefined for an invalid entry. */
function DraftRow<T extends string | number | null>({
  label,
  desc,
  stored,
  parse,
  invalid,
  suffix,
  onSave,
  ...input
}: {
  label: string;
  desc?: ReactNode;
  stored: T;
  parse: (text: string) => T | undefined;
  invalid: string;
  suffix?: string;
  onSave: (value: T) => Promise<unknown>;
} & Pick<ComponentProps<"input">, "type" | "placeholder" | "min" | "max">) {
  // null = untouched, so the input follows what the server has stored.
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The value being saved: Enter and then Tab must not send it twice. A newer
  // value waits for it, so the last one typed is the one that stays.
  const saving = useRef<T | undefined>(undefined);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const commit = () => {
    if (text === null) return;
    const value = parse(text.trim());
    if (value === undefined) {
      setError(invalid);
      return;
    }
    setError(null);
    if (value === stored && saving.current === undefined) {
      setText(null);
      return;
    }
    if (value === saving.current) return;
    saving.current = value;
    queue.current = queue.current
      .then(() => onSave(value))
      .then(
        // Keeps what was typed while the save was running.
        () => setText((now) => (now === text ? null : now)),
        (err: unknown) =>
          saving.current === value && setError(err instanceof Error ? err.message : String(err)),
      )
      .finally(() => {
        if (saving.current === value) saving.current = undefined;
      });
  };

  return (
    <Row label={label} desc={error ? <ErrorText>{error}</ErrorText> : desc}>
      <div className="settings-numberfield">
        <input
          {...input}
          inputMode={input.type === "number" ? "numeric" : undefined}
          aria-label={label}
          aria-invalid={error !== null}
          style={{
            width: input.type === "number" ? 74 : 180,
            paddingRight: suffix ? undefined : 11,
          }}
          value={text ?? stored ?? ""}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            // The first Escape drops the draft; closing would blur, and so save, it.
            if (e.key === "Escape" && text !== null) {
              e.stopPropagation();
              setText(null);
              setError(null);
            }
          }}
        />
        {suffix && <span className="settings-numberfield-suffix">{suffix}</span>}
      </div>
    </Row>
  );
}

/** Empty is null (the default); a number input also reports text it cannot read as empty. */
function parsePercent(text: string): number | null | undefined {
  if (text === "") return null;
  return isBackgroundPercent(Number(text)) ? Number(text) : undefined;
}

/** Issue #4016, #4205 — what tasks and child sessions may use of this host. */
function TaskLimits({ host, onSave }: Pick<HostConfigModalProps, "host" | "onSave">) {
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
    <DraftRow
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
    <div>
      <GroupHeading title="Task limits" desc="Your own sessions are not limited." />
      <DraftRow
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
    </div>
  );
}

const CAPABILITY_LABELS: Record<PlacementCapability, string> = {
  xcode: "Xcode",
  "android-emulator": "Android emulator",
};

function ReadOnlyField({ label, children }: { label: string; children: ReactNode }) {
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
      <ReadOnlyField label="Capabilities">
        {!host.capabilities
          ? "unknown"
          : host.capabilities.map((c) => labels[c] ?? c).join(", ") || "none"}
      </ReadOnlyField>
      {protocol && (
        <ReadOnlyField label="Protocol">
          {protocol.legacy ? "legacy" : `v${protocol.protocolVersion}`}
        </ReadOnlyField>
      )}
      {env !== undefined && (
        <ReadOnlyField label="Session environment">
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
        </ReadOnlyField>
      )}
    </>
  );
}

// Issue #820 PR7a's `source` tag, rendered as a short trailing label — see
// HostConfig.sshAuthSock's own comment for why "none" never appears here
// (that tier is the `null` case renderSshAuthSock's own caller handles
// separately). Absent entirely for a `source`-predating build (see
// renderSshAuthSock below), which returns "" here so the base path/present
// string renders unchanged rather than growing a stray trailing space.
function renderSshAuthSockSource(source: NonNullable<HostConfig["sshAuthSock"]>["source"]): string {
  if (source === "configured") return " — configured via MULLION_SSH_AUTH_SOCK";
  if (source === "ambient") return " — ambient (inherited on that host, not managed by Mullion)";
  if (source === "bridge") return " — SSH agent bridge (Settings > Hosts)";
  return "";
}

// Hermes review, PR #828 — pulled out of the render body since it's three
// genuinely distinct states (see HostConfig.sshAuthSock's own comment),
// not two nested booleans; a helper reads better than the nested ternary
// as-inline. PR7a/PR7c added a fourth, `source`, layered onto the
// configured/present state rather than a fifth top-level branch — a build
// that predates PR7a reports `sshAuthSock` with no `source` key at all
// (still a normal, non-`undefined` object), which renderSshAuthSockSource
// above turns into "" so this renders exactly what it always did.
function renderSshAuthSock(sshAuthSock: HostConfig["sshAuthSock"]): string {
  if (sshAuthSock === undefined) return "unknown (agent predates this field)";
  if (sshAuthSock === null) return "not configured";
  const presence = sshAuthSock.present ? "present" : "not present — no tunnel up?";
  return `${sshAuthSock.path} (${presence})${renderSshAuthSockSource(sshAuthSock.source)}`;
}

// Everything about one host that is set or looked up: its name, role and task
// limits, and its own effective configuration (GET /api/hosts/:id/config,
// issue #247), read live on open.
export function HostConfigModal({
  host,
  status,
  onSave,
  onTest,
  onOpenAgents,
  onClose: close,
}: HostConfigModalProps) {
  const hostId = host.id;
  const isLocal = hostId === LOCAL_HOST_ID;
  const hostName = isLocal ? "This machine" : host.name;
  const fieldsRef = useRef<HTMLDivElement>(null);
  const testing = status.label === "testing…";
  // A refused entry keeps the dialog open: closing would hide that it was not saved.
  const leave = (then: () => void) => {
    const refused = fieldsRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    if (refused) refused.focus();
    else then();
  };
  const onClose = () => leave(close);
  const [roleError, setRoleError] = useState<string | null>(null);
  const [config, setConfig] = useState<HostConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Bumped by the Retry button below to re-run the fetch effect (Hermes
  // review, PR #527: originally no way to retry a failed fetch short of
  // closing and reopening the modal).
  const [attempt, setAttempt] = useState(0);

  // Issue #1951 follow-up — editing this (remote) host's project roots.
  // `rootsDraft` is the list being edited, null when not editing.
  const [rootsDraft, setRootsDraft] = useState<string[] | null>(null);
  const [rootsSaving, setRootsSaving] = useState(false);
  const [rootsError, setRootsError] = useState<string | null>(null);

  const updateHostSettings = useDashboardStore((s) => s.updateHostSettings);
  const saveRoots = async (projectsRoots: string[]) => {
    setRootsSaving(true);
    setRootsError(null);
    try {
      const { refused, pending } = await updateHostSettings(hostId, { projectsRoots });
      if (refused?.projectsRoots) throw new Error(refused.projectsRoots);
      setRootsDraft(null);
      // An offline host cannot be asked; the "pending" note stands in for it.
      if (!pending) setConfig(await api.getHostConfig(hostId));
    } catch (err) {
      setRootsError(err instanceof Error ? err.message : String(err));
    } finally {
      setRootsSaving(false);
    }
  };

  const tooOld = config?.projectsRootsLocked === undefined || !!host.hostSettings?.needsUpdate;

  const submitRootsDraft = () => {
    const cleaned = (rootsDraft ?? []).map((r) => r.trim()).filter((r) => r !== "");
    if (cleaned.length === 0) {
      setRootsError('Add at least one directory, or use "Reset to default".');
      return;
    }
    void saveRoots(cleaned);
  };

  useAsyncData(
    () => api.getHostConfig(hostId),
    (result) => setConfig(result),
    (err: unknown) => setError(err instanceof Error ? err.message : String(err)),
    [hostId, attempt],
  );

  return (
    <Modal
      onClose={onClose}
      icon={<HostsIcon size={16} />}
      title={`${hostName} settings`}
      subtitle="Changes save as you make them."
      footer={
        <>
          <span className="create-modal-footer-hint" role="status" title={status.title}>
            {!isLocal && status.label}
          </span>
          {!isLocal && (
            <button
              className="create-modal-cancel"
              onClick={() => !testing && onTest()}
              // Not disabled: that would drop focus out of the dialog.
              aria-disabled={testing}
              disabled={host.machineIdentityRevoked === true}
            >
              Test connection
            </button>
          )}
          <button className="create-modal-cancel" onClick={onClose}>
            Close
          </button>
        </>
      }
    >
      <div ref={fieldsRef}>
        {!isLocal && (
          <div>
            <DraftRow
              label="Name"
              stored={host.name}
              parse={(text) => text || undefined}
              invalid="A name is required."
              onSave={(name) => onSave({ name })}
            />
            {/* Issue #2239 — a burst host (a laptop that sleeps) stays out of
              automatic placement; an explicit target still reaches it. */}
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
                  onSave({ role }).catch((err: unknown) =>
                    setRoleError(err instanceof Error ? err.message : String(err)),
                  );
                }}
                options={[
                  { value: "worker", label: "Worker" },
                  { value: "burst", label: "Burst" },
                ]}
              />
            </Row>
          </div>
        )}
        <TaskLimits host={host} onSave={onSave} />
      </div>
      {error && (
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <ErrorText style={{ flex: 1 }}>{error}</ErrorText>
          <button
            className="create-modal-cancel"
            onClick={() => {
              setError(null);
              setAttempt((n) => n + 1);
            }}
          >
            Retry
          </button>
        </div>
      )}
      <details className="storage-details">
        <summary>Details: folders, versions, agent CLIs, session environment</summary>
        <div className="create-modal-body" style={{ padding: "14px 0 0" }}>
          {!config && !error && (
            <div style={{ fontSize: "0.75rem", color: "var(--dim)" }}>Loading…</div>
          )}
          {config && (
            <>
              <ReadOnlyField label="Runs as">{config.role}</ReadOnlyField>
              <div className="create-modal-field" role="group" aria-label="Projects roots">
                <span className="create-modal-field-label">Projects roots</span>
                {rootsDraft === null ? (
                  <>
                    <span className="settings-readonly-value">
                      {config.projectsRoots.length > 0
                        ? config.projectsRoots.join(", ")
                        : "(none configured)"}
                    </span>
                    {/* Only a remote host that takes its settings from here can be
                    edited: an older Mullion keeps its own, and this machine's roots live in Settings → Projects
                    & discovery. */}
                    {!isLocal && tooOld && (
                      <span className="create-modal-field-hint">
                        This host's Mullion is too old to change its roots from here — upgrade it.
                      </span>
                    )}
                    {!isLocal && host.hostSettings?.pending && (
                      <span className="create-modal-field-hint">
                        Some settings are saved here and not on the host yet; it gets them when it
                        connects.
                      </span>
                    )}
                    {!isLocal && !tooOld && config.projectsRootsLocked === true && (
                      <>
                        <span className="create-modal-field-hint">
                          Pinned by that host's operator (PROJECTS_ROOTS_LOCKED) — it cannot be
                          changed from here.
                        </span>
                        {config.projectsRootsOverrideIgnored && (
                          <>
                            <span className="create-modal-field-hint">
                              A roots list saved from here earlier is being ignored while the host
                              is pinned; it would apply again if the pin were lifted.
                            </span>
                            <span className="create-modal-input-row">
                              <button
                                className="create-modal-cancel"
                                disabled={rootsSaving}
                                onClick={() => void saveRoots(config.projectsRootsEnv ?? [])}
                              >
                                Reset to default
                              </button>
                            </span>
                          </>
                        )}
                      </>
                    )}
                    {!isLocal && !tooOld && config.projectsRootsLocked === false && (
                      <>
                        <span className="create-modal-field-hint">
                          {config.projectsRootsSource === "override"
                            ? "Set from this dialog. Reset goes back to the host's own setting"
                            : "From the host's own PROJECTS_ROOTS"}
                          {config.projectsRootsSource === "override" && config.projectsRootsEnv
                            ? ` (${config.projectsRootsEnv.length > 0 ? config.projectsRootsEnv.join(", ") : "none"}).`
                            : "."}
                        </span>
                        <span className="create-modal-input-row">
                          <button
                            className="create-modal-cancel"
                            onClick={() => {
                              setRootsError(null);
                              setRootsDraft(
                                config.projectsRoots.length > 0 ? [...config.projectsRoots] : [""],
                              );
                            }}
                          >
                            Edit roots
                          </button>
                          {config.projectsRootsSource === "override" && (
                            <button
                              className="create-modal-cancel"
                              disabled={rootsSaving}
                              onClick={() => void saveRoots(config.projectsRootsEnv ?? [])}
                            >
                              Reset to default
                            </button>
                          )}
                        </span>
                      </>
                    )}
                    {rootsError && <ErrorText>{rootsError}</ErrorText>}
                  </>
                ) : (
                  <>
                    {rootsDraft.map((root, i) => (
                      <span key={i} className="create-modal-input-row">
                        <input
                          className="mono"
                          aria-label={`Root ${i + 1}`}
                          value={root}
                          placeholder="/Users/you/projects"
                          onChange={(e) =>
                            setRootsDraft((prev) =>
                              (prev ?? []).map((r, j) => (j === i ? e.target.value : r)),
                            )
                          }
                        />
                        <button
                          className="create-modal-cancel"
                          aria-label={`Remove root ${i + 1}`}
                          onClick={() =>
                            setRootsDraft((prev) => (prev ?? []).filter((_, j) => j !== i))
                          }
                        >
                          <CloseIcon size={12} />
                        </button>
                      </span>
                    ))}
                    <button
                      className="settings-add-btn"
                      onClick={() => setRootsDraft((prev) => [...(prev ?? []), ""])}
                    >
                      <PlusIcon size={13} />
                      Add a root directory
                    </button>
                    <span className="create-modal-field-hint">
                      Directories on that host. They must already exist; the host refuses anything
                      too broad (its home directory, or a folder containing it). Projects outside
                      these roots stop being reachable on that host. Applies immediately, no
                      restart.
                    </span>
                    {rootsError && <ErrorText>{rootsError}</ErrorText>}
                    <span className="create-modal-input-row">
                      <button
                        className="create-modal-submit"
                        disabled={rootsSaving}
                        onClick={submitRootsDraft}
                      >
                        {rootsSaving ? "Saving…" : "Save roots"}
                      </button>
                      <button
                        className="create-modal-cancel"
                        disabled={rootsSaving}
                        onClick={() => {
                          setRootsDraft(null);
                          setRootsError(null);
                        }}
                      >
                        Cancel
                      </button>
                    </span>
                  </>
                )}
              </div>
              <ReadOnlyField label="Sessions directory">{config.sessionsDir}</ReadOnlyField>
              <ReadOnlyField label="Global config directory">{config.crsConfigDir}</ReadOnlyField>
              <ReadOnlyField label="Browser automation">
                {config.browserEnabled ? "enabled" : "disabled"}
              </ReadOnlyField>
              <ReadOnlyField label="SSH agent socket">
                {renderSshAuthSock(config.sshAuthSock)}
              </ReadOnlyField>
            </>
          )}
          <ReadOnlyField label="Version">
            {config?.version ?? host.mullionVersion ?? "unknown"}
          </ReadOnlyField>
          <ReadOnlyField label="Agent CLIs">
            <button
              type="button"
              className="settings-inline-link"
              onClick={() => leave(onOpenAgents)}
            >
              Settings → Agents
            </button>
          </ReadOnlyField>
          <HostReport host={host} />
        </div>
      </details>
    </Modal>
  );
}
