import { FolderIcon } from "./ui/icons.js";
import { Modal } from "./ui/Modal.js";
import {
  useCreateProjectModalForm,
  type CreateProjectModalProps,
} from "./CreateProjectModal.form.js";
import { CreateProjectModalSections } from "./CreateProjectModal.sections.js";

export function CreateProjectModal({
  onClose,
  surface = "modal",
  lead,
  ...rest
}: CreateProjectModalProps) {
  const form = useCreateProjectModalForm({ onClose, ...rest });
  const { submitting, isEdit, coarseAtOpen, pathInputRef, gitInitFailed, gitInitSkipped, confirm } =
    form;

  return (
    <Modal
      surface={surface}
      // Embedded, Back and Escape wait for a create or save in flight, as its
      // Cancel does. (The dialog keeps its existing close behaviour.)
      closeDisabled={surface === "embedded" && submitting}
      onClose={onClose}
      icon={<FolderIcon size={16} />}
      title={isEdit ? "Edit project" : "Add project"}
      subtitle={
        isEdit ? "Update this project's name or path." : "Point Mullion at a local repository."
      }
      // The repository path is the field the dialog exists to fill in, so
      // it takes initial focus rather than the close button the focus trap
      // would otherwise pick (it comes first in DOM order). Not when adding
      // under a coarse pointer (#3287): the close (or Back) button takes it,
      // the keyboard stays down and the view opens at its top. The launcher
      // then hands focus to its discovered-repositories row when it shows.
      initialFocusRef={coarseAtOpen && !isEdit ? undefined : pathInputRef}
      footer={
        <>
          <span className="create-modal-footer-hint">
            {isEdit
              ? "Already-open sessions keep their current directory until restarted."
              : "Mullion will scan for launchers & tasks after adding."}
          </span>
          {gitInitFailed || gitInitSkipped ? (
            <button className="create-modal-submit" onClick={onClose}>
              Close
            </button>
          ) : (
            <>
              <button className="create-modal-cancel" disabled={submitting} onClick={onClose}>
                Cancel
              </button>
              <button
                className="create-modal-submit"
                disabled={submitting}
                onClick={() => void confirm()}
              >
                {submitting
                  ? isEdit
                    ? "Saving…"
                    : "Adding…"
                  : isEdit
                    ? "Save changes"
                    : "Add project"}
              </button>
            </>
          )}
        </>
      }
    >
      {lead}
      <CreateProjectModalSections {...form} />
    </Modal>
  );
}
