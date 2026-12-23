import { useEffect, useRef, useState } from "react";
import { api, ApiError, LOCAL_HOST_ID } from "./api/index.js";
import type { Session } from "./api/index.js";
import type { HandoffSessionOptions } from "./api/sessions.js";
import { handoffHostName, handoffHostOptions } from "./handoffHosts.js";
import { describeError } from "./lib/describeError.js";
import { useDashboardStore } from "./store/index.js";
import { Modal } from "./ui/Modal.js";
import { Dropdown } from "./ui/primitives.js";

type CliOption = { value: string; label: string };

function cliLabel(command: string): string {
  if (command === "claude") return "Claude Code";
  if (command === "codex") return "Codex";
  return command;
}

async function installedClis(hostId: string): Promise<CliOption[]> {
  if (hostId === LOCAL_HOST_ID) {
    const agents = await api.listAgents();
    return agents
      .filter((agent) => agent.kind === "agent" && agent.available)
      .map((agent) => ({ value: agent.command, label: cliLabel(agent.title) }));
  }
  const hosts = await api.listHosts();
  const commands = hosts.find((host) => host.id === hostId)?.agents;
  if (!commands) throw new Error("The host hasn’t reported its installed agent CLIs.");
  return commands.map((command) => ({ value: command, label: cliLabel(command) }));
}

export function SessionHandoffDialog({
  session,
  sourceCli,
  mode,
  onClose,
  onCreated,
}: {
  session: Session;
  sourceCli: "claude" | "codex";
  mode: HandoffSessionOptions["mode"];
  onClose: () => void;
  onCreated: (session: Session) => void;
}) {
  const handoffSession = useDashboardStore((s) => s.handoffSession);
  const [choices, setChoices] = useState<CliOption[] | null>(null);
  const [targetCli, setTargetCli] = useState("");
  const [note, setNote] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const suppressRestore = useRef<(() => void) | null>(null);
  const hosts = useDashboardStore((s) => s.hosts);
  const refreshHosts = useDashboardStore((s) => s.refreshHosts);
  const project = useDashboardStore((s) => s.projects.find((p) => p.id === session.projectId));
  const sourceHostId = session.resolvedHostId ?? LOCAL_HOST_ID;
  const [hostId, setHostId] = useState(sourceHostId);
  const side = mode === "side";
  const command = side ? sourceCli : targetCli;
  const hostOptions = side ? [] : handoffHostOptions(hosts, project, sourceHostId);
  const elsewhere = hostId !== sourceHostId;
  // A refresh can disable the chosen host: hold the submit rather than
  // silently continuing somewhere else.
  const hostBlocked = elsewhere && !hostOptions.some((o) => o.value === hostId && !o.disabled);
  const canSubmit = Boolean(command) && !hostBlocked;
  const targetName = handoffHostName(
    hosts.find((host) => host.id === hostId),
    hostId,
  );

  // Health and capacity change while the dashboard is open. A failed refresh
  // keeps the last list; the server still refuses a host that cannot take it.
  useEffect(() => {
    if (!side) void refreshHosts().catch(() => {});
  }, [refreshHosts, side]);

  // A host that left the list has no option to show: go back to the current
  // one and drop its CLI, so the next submit is a fresh choice. An in-flight
  // transfer keeps its target, and a submit error stays visible.
  if (!submitting && elsewhere && !hostOptions.some((o) => o.value === hostId)) {
    setHostId(sourceHostId);
    setChoices(null);
    setTargetCli("");
    setLoadError(null);
  }

  const chooseHost = (next: string) => {
    if (submitting || next === hostId) return;
    setHostId(next);
    setChoices(null);
    setTargetCli("");
    setLoadError(null);
    setSubmitError(null);
  };

  useEffect(() => {
    if (side) return;
    let cancelled = false;
    void installedClis(hostId).then(
      (options) => {
        if (!cancelled) setChoices(options);
      },
      (error: unknown) => {
        if (!cancelled) setLoadError(describeError(error));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [hostId, side]);

  const close = () => {
    if (!submitting) onClose();
  };
  const submit = async () => {
    if (!canSubmit || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    let created: Session;
    try {
      created = await handoffSession(session.id, {
        command,
        mode,
        note: note.trim() || undefined,
        targetHostId: elsewhere ? hostId : undefined,
      });
    } catch (error) {
      // Transcript failures use an error-only body; launch failures use message.
      const body = error instanceof ApiError ? error.body : undefined;
      const detail = typeof body?.error === "string" && !body.message ? body.error : undefined;
      setSubmitError(detail ?? describeError(error));
      setSubmitting(false);
      return;
    }
    suppressRestore.current?.();
    onClose();
    onCreated(created);
  };

  return (
    <Modal
      modalClassName="create-modal session-handoff-dialog"
      title={side ? "Ask in side session" : "Continue in…"}
      subtitle={
        side
          ? `Start a separate ${cliLabel(sourceCli)} session with recent conversation context.`
          : elsewhere
            ? `Start a new session on ${targetName} with recent conversation context and your uncommitted work, in a new worktree.`
            : "Start a new session with recent conversation context on the same host."
      }
      onClose={close}
      closeDisabled={submitting}
      suppressRestoreRef={suppressRestore}
      footer={
        <>
          <button className="create-modal-cancel" aria-disabled={submitting} onClick={close}>
            Cancel
          </button>
          <button
            className="create-modal-submit"
            disabled={!canSubmit}
            aria-disabled={submitting}
            onClick={() => void submit()}
          >
            {submitting
              ? elsewhere
                ? "Transferring…"
                : "Starting…"
              : side
                ? "Start side session"
                : "Continue"}
          </button>
        </>
      }
    >
      {hostOptions.length > 0 && (
        <div className="create-modal-field">
          <span className="create-modal-field-label">Host</span>
          <Dropdown ariaLabel="Host" options={hostOptions} value={hostId} onChange={chooseHost} />
          {elsewhere && (
            <span className="create-modal-field-hint" role="note">
              Ignored files (such as <code>.env</code>) do not move, and the original session keeps
              running.
            </span>
          )}
        </div>
      )}
      {!side && (
        <div className="create-modal-field">
          <span className="create-modal-field-label">Agent CLI</span>
          {loadError ? (
            <span className="create-modal-field-hint error" role="alert">
              Could not load installed CLIs. {loadError}
            </span>
          ) : !choices ? (
            <span className="create-modal-field-hint" role="status">
              Loading installed CLIs…
            </span>
          ) : choices.length === 0 ? (
            <span className="create-modal-field-hint">No agent CLIs detected on this host.</span>
          ) : (
            <Dropdown
              ariaLabel="Agent CLI"
              options={[{ value: "", label: "Choose an agent CLI", disabled: true }, ...choices]}
              value={targetCli}
              onChange={(value) => {
                if (!submitting) setTargetCli(value);
              }}
            />
          )}
        </div>
      )}
      <label className="create-modal-field">
        <span className="create-modal-field-label">Note (optional)</span>
        <textarea
          className="create-modal-textarea"
          rows={4}
          value={note}
          readOnly={submitting}
          onChange={(event) => setNote(event.target.value)}
          placeholder={side ? "What would you like to ask?" : "What should the new agent focus on?"}
        />
      </label>
      {submitting && (
        <span className="create-modal-field-hint" role="status">
          {elsewhere
            ? `Transferring the conversation and uncommitted work to ${targetName}…`
            : "Starting the new session…"}
        </span>
      )}
      {submitError && (
        <span className="create-modal-field-hint error" role="alert">
          {submitError}
        </span>
      )}
    </Modal>
  );
}
