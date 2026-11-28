import { CopyBlock } from "./ui/CopyBlock.js";
import { HostsIcon } from "./ui/icons.js";
import { Modal } from "./ui/Modal.js";
import { staticEnvUpdateSnippet } from "./lib/agentInstallCommand.js";

// The result of Rotate token: the token the primary just minted (shown once —
// the DB keeps it encrypted and no API returns it again) plus the .env change
// that applies it on a host added with "Use my own token".

interface AgentInstallInstructionsProps {
  onClose: () => void;
  token: string;
  hostName: string;
}

export function AgentInstallInstructions({
  onClose,
  token,
  hostName,
}: AgentInstallInstructionsProps) {
  return (
    <Modal
      onClose={onClose}
      icon={<HostsIcon size={16} />}
      title={`New token for ${hostName}`}
      subtitle="This token is shown once. Copy it before closing."
      footer={
        <button className="create-modal-submit" onClick={onClose}>
          Done
        </button>
      }
    >
      <CopyBlock label="Token" text={token} />
      <CopyBlock label="Agent's .env" text={staticEnvUpdateSnippet(token)} />
      <span className="create-modal-field-hint">
        Put the token in the agent's .env as MULLION_AGENT_TOKEN, then restart the agent. Until you
        do, it can no longer reach this primary. Re-running the installer would not apply it: the
        installer never rewrites an existing .env.
      </span>
      <span className="create-modal-field-hint">
        An agent installed with a generated token registered with a machine identity, and a new
        token does not fix it: use Re-pair in the host row menu instead.
      </span>
    </Modal>
  );
}
