import { useRef, useState } from "react";
import { HostsIcon } from "./ui/icons.js";
import { ErrorText } from "./ui/ErrorText.js";
import { Modal } from "./ui/Modal.js";

interface CreateHostModalProps {
  onClose: () => void;
  onSave: (name: string) => Promise<unknown>;
  initialName?: string;
}

// Sibling to CreateProjectModal, same create-modal-* shell/CSS (issue #26's
// Settings -> Hosts panel) — renames a remote Mullion "agent" host. Issue
// #3619: a host stores no address (it is reached over its outbound channel),
// so the name is the only thing to edit.
export function CreateHostModal({ onClose, onSave, initialName = "" }: CreateHostModalProps) {
  const [name, setName] = useState(initialName);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const confirm = () => {
    // Re-entry guard. `saving` is state, so it is still `false` inside
    // this closure until React re-renders — but a second Enter press is a
    // separate event, and React flushes between two events, so the second
    // one does see `saving === true`. Without this, a double Enter
    // submitted twice (audit finding 18).
    if (saving) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("A name is required.");
      nameInputRef.current?.focus();
      return;
    }
    setSaving(true);
    setError(null);
    void onSave(trimmedName)
      .then(() => {
        onClose();
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : String(err));
        setSaving(false);
      });
  };

  return (
    <Modal
      onClose={onClose}
      icon={<HostsIcon size={16} />}
      title="Edit host"
      subtitle="Update this host's name."
      initialFocusRef={nameInputRef}
      footer={
        <>
          <span className="create-modal-footer-hint">
            Existing sessions on this host keep working.
          </span>
          <button className="create-modal-cancel" onClick={onClose}>
            Cancel
          </button>
          <button className="create-modal-submit" onClick={confirm} disabled={saving}>
            Save changes
          </button>
        </>
      }
    >
      <label className="create-modal-field">
        <span className="create-modal-field-label">Name</span>
        <span className="create-modal-input-row">
          <input
            ref={nameInputRef}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="home-server"
            onKeyDown={(e) => {
              if (e.key === "Enter") confirm();
            }}
          />
        </span>
      </label>

      {error && <ErrorText>{error}</ErrorText>}
    </Modal>
  );
}
