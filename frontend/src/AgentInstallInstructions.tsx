import { CopyBlock } from "./ui/CopyBlock.js";
import { HostsIcon } from "./ui/icons.js";
import { Modal } from "./ui/Modal.js";
import { staticEnvUpdateSnippet } from "./lib/agentInstallCommand.js";

// The result of Rotate token: the token the primary just minted (shown once —
// the DB keeps it encrypted and no API returns it again) plus the .env change
// that applies it on a manual-token host (a row created before #3535).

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
        If this host's agent authenticates with a static token, put this line in its .env as
        MULLION_AGENT_TOKEN and restart it; the installer never rewrites an existing .env, so edit
        it directly. An agent that registered with a machine identity (installed with a generated
        token, or paired) is not fixed by a new token: use Re-pair in the host row menu instead.
      </span>
    </Modal>
  );
}
