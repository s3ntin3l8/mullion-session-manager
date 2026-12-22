import { useEffect, useRef, useState } from "react";
import { api, ApiError, LOCAL_HOST_ID } from "./api/index.js";
import type { Session } from "./api/index.js";
import type { HandoffSessionOptions } from "./api/sessions.js";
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
  if (!commands) throw new Error("The source host hasn’t reported its installed agent CLIs.");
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
  const hostId = session.resolvedHostId ?? LOCAL_HOST_ID;
  const side = mode === "side";
  const command = side ? sourceCli : targetCli;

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
    if (!command || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    let created: Session;
    try {
      created = await handoffSession(session.id, {
        command,
        mode,
        note: note.trim() || undefined,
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
            disabled={!command}
            aria-disabled={submitting}
            onClick={() => void submit()}
          >
            {submitting ? "Starting…" : side ? "Start side session" : "Continue"}
          </button>
        </>
      }
    >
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
            <span className="create-modal-field-hint">
              No agent CLIs detected on the source host.
            </span>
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
      {submitError && (
        <span className="create-modal-field-hint error" role="alert">
          {submitError}
        </span>
      )}
    </Modal>
  );
}
